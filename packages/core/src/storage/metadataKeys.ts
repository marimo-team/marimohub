import { MetadataTransferError } from '../errors';
import { NotebookId, ProjectId } from '../ids';

export const METADATA_MANIFEST_VERSION = 1;
export const METADATA_BACKEND_KEY = '_system/metadata-backend.json';
export type StoragePlacement = 'metadata' | 'artifact' | 'control';

export const MAINTENANCE_LOCK_KEY_PATTERN =
	/^_system\/(?:_(?:maintenance|session_lifecycle|jobs|warm_pool)\.lock|search\/lock\.json|(?:app-pool-maintenance|retention-(?:notebook_gc|snapshot_expiry|jobs))-lock\.json)$/;

const systemRecords = [
	/^_system\/(catalog|host-retry-cleanup|idempotency-prune-cursor|preview-work|preview-cleanup-cursor|source-control-account-cleanup|snapshot-expiry-cursor|job-prune-cursor|job-capture-(?:cleanup|orphan)-cursor|notebook-gc-cursor|notebook-purge-cursor|project-purge-cursor)\.json$/,
	MAINTENANCE_LOCK_KEY_PATTERN,
	/^_system\/(migrations|job-capture-uploads|notebook-moves|deep-links|snapshots|warm-pools|identities|tokens|cli-authorizations|cli-device-user-codes|oauth-clients|oauth-authorizations|oauth-rate-limits|host-retries|host-retry-expiry|idempotency|sandbox-diagnostics|preview-projects|preview-receipts)\/[^/]+\.json$/,
	/^_system\/(sessions|version-prune-cutoffs|apps|app-pools|editors|job-runs|preview-automations|preview-active-projects|source-control-accounts)\/[^/]+\/[^/]+\.json$/,
	/^_system\/session-index\/users\/[^/]+\.json$/,
	/^_system\/reconcile\/orphans\/[^/]+\.json$/,
	/^_system\/dev\/[^/]+\.json$/,
	/^_system\/(proposal-payloads|job-operations|job-deletions|previews)\/[^/]+\/[^/]+\/[^/]+\.json$/,
	/^_system\/events\/[^/]+\/(?:_idempotency\/)?[^/]+\.json$/,
	/^_system\/search\/cursor\.json$/,
	/^_system\/search\/projects\/[^/]+\/[^/]+\/(head|crawl)\.json$/,
	/^_system\/search\/projects\/[^/]+\/[^/]+\/(pages|snapshots)\/[^/]+\.json$/,
	/^_system\/working-branches\/cleanup\.json$/,
	/^_system\/working-branches\/creations\/[^/]+\/[^/]+\.json$/,
	/^_system\/working-branches\/notebooks\/[^/]+\/[^/]+\/head\.json$/,
	/^_system\/working-branches\/notebooks\/[^/]+\/[^/]+\/saves\/[^/]+\/receipt\.json$/,
];

const notebookRecords = [
	/^(meta|preview-runtime|source|fs_snapshot|integration_sync_token|workspace_mutation_claim|thumbnail)\.json$/,
	/^(thumbnail-attempts|deep-links|job-index)\/[^/]+\.json$/,
	/^versions\/[^/]+\/(version|workspace-manifest)\.json$/,
	/^proposals\/[^/]+\/(proposal|publication)\.json$/,
	/^jobs\/[^/]+\/job\.json$/,
	// Existing pruning cursors contain a double slash after the job prefix.
	/^jobs\/[^/]+\/\/?prune-(runs|occurrences)\.json$/,
	/^jobs\/[^/]+\/(occurrences|run-index)\/[^/]+\.json$/,
	/^jobs\/[^/]+\/runs\/[^/]+\/run\.json$/,
];

const notebookArtifacts = [
	/^workspace_capture_index\.json$/,
	/^agent-history\/[^/]+\.json$/,
	/^README\.md$/,
	/^workspace\/.+$/,
	/^workspace-generations\/[^/]+\/.+$/,
	/^thumbnails\/[^/]+\.png$/,
	/^proposals\/[^/]+\/changes\/[^/]+$/,
	/^versions\/[^/]+\/(notebook\.py|pyproject\.toml|workspace\.zip|notebook\.html|session\.json)$/,
	/^versions\/[^/]+\/(workspace|git)\/.+$/,
	/^versions\/[^/]+\/captures\/[^/]+\/(notebook\.html|session\.json|page\.json)$/,
	/^jobs\/[^/]+\/runs\/[^/]+\/(output\.html|logs\.txt|snapshot\.ndjson|events\.ndjson)$/,
];

function uploadPlacement(key: string): StoragePlacement | undefined {
	if (/^[^/]+\.json$/.test(key)) return 'metadata';
	if (/^[^/]+\/parts\/[^/]+$/.test(key)) return 'artifact';
	return undefined;
}

export function classifyMetadataKey(key: string): StoragePlacement {
	const placement = tryClassifyMetadataKey(key);
	if (!placement) throw new MetadataTransferError(`Unclassified storage key: ${key}`);
	return placement;
}

export function tryClassifyMetadataKey(key: string): StoragePlacement | undefined {
	if (key === METADATA_BACKEND_KEY) return 'control';
	// Embedded hosts can retain personal editor preferences across metadata migrations.
	if (/^user-configs\/[A-Za-z0-9_-]{1,128}\/marimo\.toml$/.test(key)) return 'artifact';
	// Host retention must survive deletion of the served project tree.
	const retained = /^retained-source\/([^/]+)\/([^/]+)\/notebook\.py$/.exec(key);
	if (retained && ProjectId.is(retained[1]) && NotebookId.is(retained[2])) return 'artifact';
	// Storage adapters' conditional-write probes go straight to the raw bucket and can outlive a crash.
	if (/^_system\/\.cas-probe(?:-[^/]+)?$/.test(key)) return 'artifact';
	if (systemRecords.some((rule) => rule.test(key))) return 'metadata';
	if (/^_system\/working-branches\/notebooks\/[^/]+\/[^/]+\/saves\/[^/]+\/capture\.json$/.test(key))
		return 'artifact';
	if (
		/^(?:_system|projects\/[^/]+)\/integrations\/(?:_admissions\.json|_names\/[^/]+\.json|[^/]+\/(?:integration\.json|versions\/[^/]+\.json))$/.test(
			key,
		)
	)
		return 'metadata';
	const project = /^projects\/[^/]+\/(.+)$/.exec(key)?.[1];
	if (project) {
		if (/^(run-index|cancelled-notebook-moves)\/[^/]+\.json$/.test(project)) return 'metadata';
		if (
			/^(project|alerts)\.json$/.test(project) ||
			/^conversations\/[^/]+\/[^/]+\.json$/.test(project) ||
			/^(?:chat-permissions|integration-setup)\/[^/]+\.json$/.test(project)
		)
			return 'metadata';
		if (/^imports\/[^/]+\/(preparation\.json|items\/[^/]+\.json)$/.test(project)) return 'metadata';
		if (/^imports\/[^/]+\/snapshot\.zip$/.test(project)) return 'artifact';
		const objectUpload = project.startsWith('object-uploads/')
			? uploadPlacement(project.slice('object-uploads/'.length))
			: undefined;
		if (objectUpload) return objectUpload;
		const notebook = /^notebooks\/[^/]+\/(.+)$/.exec(project)?.[1];
		if (notebook) {
			if (notebookRecords.some((rule) => rule.test(notebook))) return 'metadata';
			if (notebookArtifacts.some((rule) => rule.test(notebook))) return 'artifact';
			const upload = notebook.startsWith('uploads/')
				? uploadPlacement(notebook.slice('uploads/'.length))
				: undefined;
			if (upload) return upload;
		}
	}
	return undefined;
}
