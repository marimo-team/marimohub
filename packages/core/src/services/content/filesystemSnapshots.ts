import { deferOrAwait } from '../../ports/backgroundWork';
import type { BackgroundWork } from '../../ports/backgroundWork';
import type { Metrics } from '../../ports/metrics';
import type { Bucket } from '../../ports/bucket';
import { parseBucketJson } from '../../ports/bucket';
import type { NotebookId, ProjectId, SandboxId, UserId } from '../../ids';
import { asFilesystemSnapshots } from '../../ports/sandbox';
import type {
	ComputeResources,
	CreateSandboxOptions,
	SandboxInstance,
	SandboxProvider,
	SandboxUserHome,
} from '../../ports/sandbox';
import type { FsSnapshot } from '../../schema';
import { FsSnapshotSchema, parseStored, StoredObjectError } from '../../schema';
import { logOperationalError } from '../../operationalLog';
import type { NotebookService } from './NotebookService';

export async function readFsSnapshot(bucket: Bucket, key: string): Promise<FsSnapshot | null> {
	const object = await bucket.get(key);
	if (!object) return null;
	const text = await object.text();
	try {
		return parseStored(FsSnapshotSchema, parseBucketJson(text), key);
	} catch (error) {
		if (!(error instanceof SyntaxError || error instanceof StoredObjectError)) throw error;
		logOperationalError(
			'stored_object_skipped',
			{ operation: 'notebook.fs_snapshot.read', object: key },
			error,
		);
		return null;
	}
}

type CreateOrRestoreSandboxOptions = Pick<
	CreateSandboxOptions,
	| 'image'
	| 'resources'
	| 'computeProfile'
	| 'userHome'
	| 'sessionIdleTimeoutMs'
	| 'owner'
	| 'schedulingMetadata'
	| 'annotations'
	| 'notebook'
	| 'onProgress'
>;

/**
 * Orchestration for the optional `FilesystemSnapshots` capability — free functions
 * composed into the sandbox lifecycle, mirroring `sandboxFiles.ts`
 * (`captureWorkspace` / `restoreWorkspace`). Each is capability-gated via
 * `asFilesystemSnapshots` and a clean no-op on backends that lack it, so the
 * provisioner, the session route, and the maintenance cron stay snapshot-agnostic
 * and just call these by name.
 *
 * The per-notebook pointer is persisted by `NotebookService` (`get/setFsSnapshot`,
 * the `fs_snapshot.json` sidecar); these functions only orchestrate.
 */

/**
 * Create the session sandbox, booting it FROM a snapshot when the provider supports
 * snapshots and a restore id is given; otherwise a plain create. The restore id is
 * resolved earlier by {@link resolveRestoreSnapshot}.
 */
export function createOrRestoreSandbox(
	provider: SandboxProvider,
	id: SandboxId,
	restoreSnapshotId?: string,
	image?: string,
	resources?: ComputeResources,
	userHome?: SandboxUserHome,
): SandboxInstance;
export function createOrRestoreSandbox(
	provider: SandboxProvider,
	id: SandboxId,
	restoreSnapshotId?: string,
	options?: CreateOrRestoreSandboxOptions,
): SandboxInstance;
export function createOrRestoreSandbox(
	provider: SandboxProvider,
	id: SandboxId,
	restoreSnapshotId?: string,
	optionsOrImage: CreateOrRestoreSandboxOptions | string = {},
	legacyResources?: ComputeResources,
	legacyUserHome?: SandboxUserHome,
): SandboxInstance {
	const options: CreateOrRestoreSandboxOptions =
		typeof optionsOrImage === 'string' ||
		legacyResources !== undefined ||
		legacyUserHome !== undefined
			? {
					...(typeof optionsOrImage === 'string' ? { image: optionsOrImage } : {}),
					...(legacyResources ? { resources: legacyResources } : {}),
					...(legacyUserHome ? { userHome: legacyUserHome } : {}),
				}
			: optionsOrImage;
	const fs = asFilesystemSnapshots(provider);
	const common: CreateSandboxOptions = {
		...(options.onProgress ? { onProgress: options.onProgress } : {}),
		reuse: false,
		...(options.resources ? { resources: options.resources } : {}),
		...(options.computeProfile ? { computeProfile: options.computeProfile } : {}),
		...(options.userHome ? { userHome: options.userHome } : {}),
		...(options.sessionIdleTimeoutMs !== undefined
			? { sessionIdleTimeoutMs: options.sessionIdleTimeoutMs }
			: {}),
		...(options.owner ? { owner: options.owner } : {}),
		...(options.schedulingMetadata ? { schedulingMetadata: options.schedulingMetadata } : {}),
		...(options.annotations ? { annotations: options.annotations } : {}),
		...(options.notebook ? { notebook: options.notebook } : {}),
	};
	// reuse: false — this id is brand new, so the adapter's reconnect lookup can
	// never match and would just cost a round-trip on the critical path.
	// The snapshot branch ignores `image`: a snapshot boots from the image it was
	// captured on, so a base-image change only applies once no restore pointer exists.
	return fs && restoreSnapshotId
		? fs.createFromSnapshot(id, restoreSnapshotId, common)
		: provider.create(id, { ...common, ...(options.image ? { image: options.image } : {}) });
}

/**
 * Resolve the snapshot id to restore a notebook from, or `undefined`. The pointer is
 * only read when the backend supports snapshots, so a non-snapshot backend never pays
 * a bucket round-trip and a pointer left by a prior backend is simply ignored.
 */
export async function resolveRestoreSnapshot(
	provider: SandboxProvider,
	notebooks: NotebookService,
	projectId: ProjectId,
	notebookId: NotebookId,
	owner?: { sharing: 'shared' | 'exclusive'; userId: UserId },
): Promise<FsSnapshot | undefined> {
	if (!asFilesystemSnapshots(provider)) return undefined;
	const snapshot = await notebooks.getFsSnapshot(projectId, notebookId);
	if (!snapshot) return undefined;
	if (snapshot.private_editor && owner?.sharing !== 'exclusive') return undefined;
	if (owner?.sharing === 'exclusive' && snapshot.owner_user_id !== owner.userId) return undefined;
	return snapshot;
}

/**
 * Capture the sandbox filesystem, persist the new pointer (latest-wins), and GC the
 * previous snapshot. Best-effort and capability-gated: any failure is logged but never
 * thrown, so teardown's `destroy()` is never blocked (a lingering sandbox is the more
 * expensive failure). Call after the session's state is final, before `destroy()`.
 */
export async function captureFilesystemSnapshot(
	provider: SandboxProvider,
	notebooks: NotebookService,
	sandbox: SandboxInstance,
	projectId: ProjectId,
	notebookId: NotebookId,
	compute?: Pick<
		FsSnapshot,
		'compute_profile' | 'compute_resources' | 'owner_user_id' | 'private_editor'
	>,
	backgroundWork?: BackgroundWork,
	metrics?: Metrics,
): Promise<void> {
	const fs = asFilesystemSnapshots(provider);
	if (!fs) return;
	let captured = false;
	try {
		const { snapshotId, sizeBytes } = await fs.captureSnapshot(sandbox);
		captured = true;
		const { previous } = await notebooks.setFsSnapshot(projectId, notebookId, {
			snapshot_id: snapshotId,
			captured_at: new Date().toISOString(),
			...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {}),
			...compute,
		});
		if (previous && previous.snapshot_id !== snapshotId) {
			await deferOrAwait(
				backgroundWork,
				'filesystem_snapshot.delete',
				() => fs.deleteSnapshot(previous.snapshot_id),
				metrics,
				{ project_id: projectId, notebook_id: notebookId, snapshot_id: previous.snapshot_id },
			);
		}
	} catch (err) {
		// Once publication starts, a failed write may already have installed the new pointer.
		if (!captured) {
			const { previous } = await notebooks
				.setFsSnapshot(projectId, notebookId, null)
				.catch(() => ({ previous: null }));
			if (previous)
				await deferOrAwait(
					backgroundWork,
					'filesystem_snapshot.delete',
					() => fs.deleteSnapshot(previous.snapshot_id),
					metrics,
					{ project_id: projectId, notebook_id: notebookId },
				).catch(() => {});
		}
		logOperationalError(
			'filesystem_snapshot_capture_failed',
			{ operation: 'filesystem_snapshot.capture', project_id: projectId, notebook_id: notebookId },
			err,
		);
	}
}

/**
 * Reclaim provider-native snapshots orphaned by notebook deletion (their ids are not
 * in the bucket, so a subtree wipe can't free them). No-op without the capability.
 * Best-effort per snapshot; returns the number actually reaped.
 */
export async function reapFilesystemSnapshots(
	provider: SandboxProvider,
	snapshots: readonly FsSnapshot[],
): Promise<number> {
	const fs = asFilesystemSnapshots(provider);
	if (!fs) return 0;
	let reaped = 0;
	for (const snap of snapshots) {
		try {
			await fs.deleteSnapshot(snap.snapshot_id);
			reaped++;
		} catch (err) {
			logOperationalError(
				'filesystem_snapshot_delete_failed',
				{
					operation: 'filesystem_snapshot.delete',
					snapshot_id: snap.snapshot_id,
				},
				err,
			);
			// Best-effort: a later sweep retries if the snapshot survives.
		}
	}
	return reaped;
}
