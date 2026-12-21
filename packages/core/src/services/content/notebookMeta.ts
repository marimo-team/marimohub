import { sha256Hex } from '../../internal/sha256';
import { validateLocalEntryNotebook } from '../../integrations/remoteWorkspace';
import type { NotebookId, ProjectId, UserId, VersionId } from '../../ids';
import type {
	NotebookCreateFields,
	NotebookMeta,
	SnapshotNotebookEntry,
	Source,
	Version,
} from '../../schema';
import type { SecurityLabelProjectionOptions } from './catalogProjection';

interface BuildNotebookMetaArgs {
	notebookId: NotebookId;
	projectId: ProjectId;
	actor: UserId;
	now: string;
	status: NotebookMeta['status'];
	input: NotebookCreateFields;
	securityLabels?: NotebookMeta['security_labels'];
}

export async function buildNotebookMetadata(args: BuildNotebookMetaArgs) {
	const { input } = args;
	const readme = input.readme ?? `# ${input.title}\n\n${input.description}\n`;
	const meta: NotebookMeta = {
		schema_version: 1,
		id: args.notebookId,
		project_id: args.projectId,
		title: input.title,
		description: input.description,
		readme_sha256: await sha256Hex(readme),
		status: args.status,
		author: args.actor,
		created_at: args.now,
		updated_at: args.now,
		last_run_at: null,
		tags: input.tags ?? [],
		runtime: input.runtime,
		base_image: input.base_image,
		app_base_image: input.app_base_image,
		compute_profile: input.compute_profile,
		app_compute_profile: input.app_compute_profile,
		...(args.securityLabels ? { security_labels: args.securityLabels } : {}),
	};
	return { meta, readme };
}

interface BuildVersionArgs {
	versionId: VersionId;
	notebookId: NotebookId;
	now: string;
	author: UserId;
	message: string;
	parentId: VersionId | null;
	/** The synced git commit, on versions cut by a push. */
	commit?: string;
}

/**
 * Build the immutable `version.json` meta shared by every save path (create,
 * update, session commit, git sync). Optional teardown descriptors
 * (`html_snapshot` / `session_snapshot`) are spread on by the caller that has them.
 */
export function buildVersion(args: BuildVersionArgs): Version {
	return {
		schema_version: 1,
		version_id: args.versionId,
		notebook_id: args.notebookId,
		saved_at: args.now,
		author: args.author,
		message: args.message,
		parent_id: args.parentId,
		...(args.commit ? { commit: args.commit } : {}),
	};
}

/** The `source.json` for a local notebook pointing at its current version. */
export function localSource(versionId: VersionId, entryNotebook?: string): Source {
	return {
		schema_version: 1,
		type: 'local',
		current_version_id: versionId,
		...(entryNotebook !== undefined
			? { entry_notebook: validateLocalEntryNotebook(entryNotebook) }
			: {}),
	};
}

/**
 * Project the freshly-built meta into its catalog summary entry. `author` is
 * passed separately because the entry brands it as a `UserId` (the meta stores
 * it as an opaque string).
 */
export function buildNotebookEntry(
	meta: NotebookMeta,
	sourceType: SnapshotNotebookEntry['source_type'],
	keyPrefix: string,
	author: UserId,
): SnapshotNotebookEntry {
	return {
		id: meta.id,
		title: meta.title,
		description: meta.description,
		status: meta.status,
		source_type: sourceType,
		author,
		created_at: meta.created_at,
		updated_at: meta.updated_at,
		tags: meta.tags,
		is_template: meta.is_template,
		last_run_at: null,
		compute_profile: meta.compute_profile,
		app_compute_profile: meta.app_compute_profile,
		security_labels: meta.security_labels ?? null,
		key_prefix: keyPrefix,
	};
}

export function notebookCatalogPatch(
	meta: NotebookMeta,
	entry: Pick<SnapshotNotebookEntry, 'security_labels_pending'>,
	options?: SecurityLabelProjectionOptions,
): Partial<SnapshotNotebookEntry> {
	return {
		title: meta.title,
		description: meta.description,
		status: meta.status,
		updated_at: meta.updated_at,
		tags: meta.tags,
		is_template: meta.is_template,
		last_run_at: meta.last_run_at,
		compute_profile: meta.compute_profile,
		app_compute_profile: meta.app_compute_profile,
		// While a label mutation is pending, the override projection stays
		// indeterminate — see SecurityLabelProjectionOptions.
		...(options?.finalizeSecurityLabels
			? { security_labels: meta.security_labels ?? null, security_labels_pending: undefined }
			: entry.security_labels_pending
				? { security_labels: undefined }
				: { security_labels: meta.security_labels ?? null }),
	};
}
