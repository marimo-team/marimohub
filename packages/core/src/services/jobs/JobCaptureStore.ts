import { BUCKET_SCAN_CONCURRENCY } from '../../constants';
import { mapWithConcurrency } from '../../concurrency';
import { Millis } from '../../duration';
import { JobId, NotebookId, ProjectId, RunId } from '../../ids';
import { logOperationalError } from '../../operationalLog';
import { paths } from '../../paths';
import type { JobRunPaths } from '../../paths';
import type { Bucket } from '../../ports/bucket';
import { JOB_CAPTURE_KINDS, JobCaptureUploadSchema, readStored } from '../../schema';
import type { JobCaptureUpload, JobRun } from '../../schema';
import { putIfAbsent } from '../catalog/cas';
import { readRetentionCursor, writeRetentionCursor } from '../catalog/retentionCursor';
import { sameBytes } from '../content/supportingFiles';
import { inspectCapture } from './jobCapture';
import type { CaptureKind } from './jobCapture';
import { isTerminalRunStatus } from './runState';
import { assertRunKey, cleanupMoveId, loadRun, runPaths } from './runStorage';

const CAPTURE_UPLOAD_GRACE_MS = Millis.days(7);

function captureKind(key: string) {
	return JOB_CAPTURE_KINDS.find((name) => key.endsWith(`/${name}.ndjson`));
}

export class JobCaptureStore {
	constructor(private readonly bucket: Bucket) {}

	async includeForMove(prefix: string, key: string) {
		const kind = captureKind(key);
		if (!kind) return true;
		const record = `${prefix}${key.slice(0, key.lastIndexOf('/'))}/run.json`;
		return (await this.publicationState(record, kind)) === 'published';
	}

	async deleteUnpublished(files: JobRunPaths, published?: JobRun['capture']) {
		const keys = JOB_CAPTURE_KINDS.filter((kind) => !published?.[kind]).map((kind) => files[kind]);
		if (keys.length > 0) await this.bucket.delete(keys);
	}

	async put(run: JobRun, kind: CaptureKind, bytes: Uint8Array, signal?: AbortSignal) {
		try {
			const descriptor = inspectCapture(run, kind, bytes);
			if (!descriptor) return;
			const files = runPaths(run);
			const current = await loadRun(this.bucket, files.record);
			if (
				!current?.live ||
				current.status !== 'running' ||
				signal?.aborted ||
				current.attempt !== run.attempt ||
				current.source_version_id !== run.source_version_id
			)
				return;

			const upload = JobCaptureUploadSchema.parse({ ...current, id: crypto.randomUUID(), kind });
			const marker = paths.jobCaptureUpload(upload.id);
			try {
				if (!(await putIfAbsent(this.bucket, marker, JSON.stringify(upload)))) return;
			} catch {
				// The fresh UUID makes cleanup safe after a lost marker acknowledgement.
				await this.bucket.delete(marker);
				return;
			}
			if (signal?.aborted) {
				await this.bucket.delete(marker);
				return;
			}
			const key = files[kind];
			const created = await putIfAbsent(this.bucket, key, bytes, {
				httpMetadata: { contentType: 'application/x-ndjson' },
			}).catch(() => false);
			if ((await this.publicationState(files.record, kind)) !== 'pending') {
				await this.reconcileUpload(upload, created ? 'confirmed' : 'unknown');
				return;
			}
			// A failed PUT can mean a lost acknowledgement or a different winning write.
			if (!created) {
				const object = await this.bucket.get(key);
				if (!object) return;
				if (object.size !== bytes.length || !sameBytes(await object.bytes(), bytes)) {
					await this.bucket.delete(marker);
					return;
				}
			}
			await this.bucket.delete(marker).catch(() => {});
			return descriptor;
		} catch {
			// Parsing and adapter errors can contain private event text.
			return;
		}
	}

	private async publicationState(record: string, kind: CaptureKind) {
		const run = await loadRun(this.bucket, record);
		if (run && !isTerminalRunStatus(run.status)) return 'pending';
		return run?.capture?.[kind] ? 'published' : 'unpublished';
	}

	private async cleanupState(nid: NotebookId, record: string, kind: CaptureKind) {
		const before = await cleanupMoveId(this.bucket, nid);
		if (before === undefined) return 'pending';
		const state = await this.publicationState(record, kind);
		// A run can disappear and return at the same key while the read is in flight.
		if (state === 'unpublished' && before !== (await cleanupMoveId(this.bucket, nid)))
			return 'pending';
		return state;
	}

	// A PUT can outlive the run, its finalization marker, and even its project.
	private async reconcileUpload(
		upload: JobCaptureUpload,
		state: 'confirmed' | 'unknown' | 'expired',
	): Promise<void> {
		const files = runPaths(upload);
		const key = files[upload.kind];
		// Check bytes first. A move could copy them after a missing run read.
		const exists = await this.bucket.head(key);
		const capture = await this.cleanupState(upload.notebook_id, files.record, upload.kind);
		if (capture === 'pending') return;
		if (capture === 'unpublished') {
			if (exists) await this.bucket.delete(key);
			else if (state === 'unknown') return;
			else if (state === 'expired') {
				// A late PUT still needs to be discoverable after marker expiry.
				await putIfAbsent(this.bucket, paths.jobCaptureOrphanCursor, JSON.stringify({ after: '' }));
			}
		}
		await this.bucket.delete(paths.jobCaptureUpload(upload.id));
	}

	private async sweepPage(
		prefix: string,
		cursorKey: string,
		visit: (key: string) => Promise<void>,
	) {
		const cursor = await readRetentionCursor(this.bucket, cursorKey);
		if (cursorKey === paths.jobCaptureOrphanCursor && cursor.etag === undefined) return;
		const page = await this.bucket.list({
			prefix,
			limit: 100,
			startAfter: cursor.after.startsWith(prefix) ? cursor.after : undefined,
		});
		await mapWithConcurrency(page.objects, BUCKET_SCAN_CONCURRENCY, async ({ key }) => {
			try {
				await visit(key);
			} catch (error) {
				logOperationalError(
					'job_capture_cleanup_failed',
					{ operation: 'job.capture.cleanup', object: key },
					error,
				);
			}
		});
		const after = page.truncated ? (page.objects.at(-1)?.key ?? '') : '';
		if (after || cursor.after || cursor.reset)
			await writeRetentionCursor(this.bucket, cursorKey, after, cursor);
	}

	async sweep(now: number) {
		await this.sweepPage(
			paths.jobCaptureUploadsPrefix,
			paths.jobCaptureCleanupCursor,
			async (key) => {
				const object = await this.bucket.get(key);
				if (!object) return;
				const upload = await readStored(JobCaptureUploadSchema, object, key);
				assertRunKey(key, paths.jobCaptureUpload(upload.id));
				const expired = now - object.uploaded.getTime() >= CAPTURE_UPLOAD_GRACE_MS;
				await this.reconcileUpload(upload, expired ? 'expired' : 'unknown');
			},
		);
		await this.sweepPage('projects/', paths.jobCaptureOrphanCursor, async (key) => {
			const kind = captureKind(key);
			if (!kind) return;
			const [, pid, , nid, , jid, , rid] = key.split('/');
			if (!ProjectId.is(pid) || !NotebookId.is(nid) || !JobId.is(jid) || !RunId.is(rid)) return;
			const files = paths.project(pid).notebook(nid).job(jid).run(rid);
			if (key !== files[kind]) return;
			if ((await this.cleanupState(nid, files.record, kind)) === 'unpublished')
				await this.bucket.delete(key);
		});
	}
}
