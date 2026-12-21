import {
	BrowserWorkspaceManifest,
	workspaceFileETag,
	WorkspaceRevision,
	WorkspaceSyncManifest,
} from '@marimo-hub/core/browser-workspace';
import { sha256Hex } from '@marimo-hub/core/sha256';
import { utcTimestamp } from '@marimo-hub/core/string-formats';
import { UploadPartBody, UploadResponseSchema } from '../uploads';
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { zipSync } from 'fflate';
import {
	applyGitSourceUpdate,
	assertSyncedSource,
	BadRequestError,
	BUCKET_SCAN_CONCURRENCY,
	mapWithConcurrency,
	ConflictError,
	createGitSource,
	DomainError,
	joinUrlPath,
	ImportId,
	MAX_WORKSPACE_FILE_BYTES,
	NotebookId,
	NotFoundError,
	ProjectId,
	sourceDrift,
	isMonotonicRestrictionIncrease,
	toPublicGitSource,
	toPublicNotebookMeta,
	ValidationError,
	validateSchedulingMetadata,
	toPublicSource,
	toPublicVersion,
	VersionId,
} from '@marimo-hub/core';
import type { SessionService, WorkspaceFileItem, WorkspaceMutationOptions } from '@marimo-hub/core';
import {
	authorizationService,
	authorizeNotebookMeta,
	BaseImageField,
	AppBaseImageField,
	ComputeProfileField,
	assertProjectActionOn,
	assertDestinationLabels,
	DestinationProjectId,
	SchedulingMetadataField,
	assertSessionAuthenticated,
	SecurityLabelsBodySchema,
	SESSION_ONLY_SECURITY,
	assertProjectRole,
	assertProjectVisible,
	commonErrors,
	createApp,
	errorResponses,
	etagFor,
	EtagResponseHeader,
	fail,
	ifMatchToken,
	IfMatchHeader,
	RequiredIfMatchHeader,
	IdempotencyKeyHeader,
	jsonBody,
	jsonContent,
	loadAuthorizedNotebook,
	loadAuthorizedNotebookMeta,
	loadVisibleProject,
	GitSourceResponseSchema,
	NotebookDetailResponseSchema,
	NotebookIdParam,
	NotebookMetaResponseSchema,
	ImportIdParam,
	ImportNotebookBody,
	notebookListAccess,
	ProjectIdParam,
	resolvePublicBaseUrl,
	RuntimeResponseSchema,
	NotebookVersionResponseSchema,
	SnapshotNotebookEntrySchema,
	SuccessResponseSchema,
} from '../shared';
import { idempotentCreate } from '../idempotency';
import { checkComputeProfile } from '../computeProfile';
import { appendAudit } from '../log';
import { objectContentDisposition } from '../contentDisposition';
import { safeObjectContentType, streamDownload } from './objectBrowse';
import {
	assertPullSourceSupported,
	pullSourceToHead,
	resolveSyncTarget,
	syncSourceManually,
} from './sourcePullSync';
import type { HonoEnv, SandboxConfig } from '../context';
import { NotebookListQuery, pageSchema, paginate, PaginationQuery } from '../pagination';
import { deleteNotebookAndRetire } from './notebookDelete';
import { TagsBodySchema } from '../tagNamespace';
import { auditWorkingBranch, authorizeWorkingBranchCreation } from '../workingBranches';

// --- Request body schemas ---

const CreateNotebookBody = z.object({
	title: z.string().min(1).openapi({ example: 'Revenue Analysis' }),
	description: z.string().openapi({ example: 'Monthly revenue breakdown' }),
	code: z.string().openapi({ example: 'import marimo as mo' }),
	tags: TagsBodySchema.optional().openapi({ example: ['finance'] }),
	readme: z.string().optional(),
	deps: z.string().optional(),
	runtime: RuntimeResponseSchema.optional(),
	base_image: BaseImageField.optional(),
	app_base_image: AppBaseImageField.optional(),
	compute_profile: ComputeProfileField.optional(),
	app_compute_profile: ComputeProfileField.optional(),
});

const CreateGitNotebookBody = z.object({
	title: z.string().min(1).openapi({ example: 'GitHub app' }),
	description: z.string().openapi({ example: 'Synced from a git repository' }),
	provider: z.string().min(1).optional().openapi({
		description:
			'Git provider id. Recognized repository hosts take precedence over this explicit claim.',
		example: 'github',
	}),
	// `owner/repo` (GitHub shorthand) or a repository URL.
	repo: z.string().min(1).openapi({ example: 'marimo-team/marimohub' }),
	branch: z.string().min(1).optional().openapi({ example: 'main' }),
	fork: z.object({ base_branch: z.string().min(1) }).optional(),
	// Repo subdirectory whose tree is mirrored; `entry_notebook` is relative to it.
	root_path: z.string().optional().openapi({ example: 'apps' }),
	entry_notebook: z.string().min(1).openapi({ example: 'my_app.py' }),
	tags: TagsBodySchema.optional().openapi({ example: ['git'] }),
	readme: z.string().optional(),
	runtime: RuntimeResponseSchema.optional(),
	base_image: z.string().min(1).optional(),
	app_base_image: AppBaseImageField.optional(),
	compute_profile: ComputeProfileField.optional(),
	app_compute_profile: ComputeProfileField.optional(),
	sync_mode: z.enum(['push', 'pull']).optional().default('push'),
});

const SyncTokenResponseSchema = z
	.object({
		sync_url: z.string(),
		sync_token: z.string(),
	})
	.openapi('SyncToken');

const GitNotebookCreateResponseSchema = z
	.object({
		notebook: NotebookMetaResponseSchema,
		sync_url: z.string().optional(),
		sync_token: z.string().optional(),
		sync_error: z.object({ code: z.string(), message: z.string() }).optional().openapi({
			description:
				'Initial pull failure. The draft notebook remains available and can be retried with Sync now.',
		}),
	})
	.openapi('GitNotebookCreateResult');

const UpdateGitSourceBody = z.object({
	repo: z.string().min(1).openapi({ example: 'marimo-team/marimohub' }),
	branch: z.string().min(1).openapi({ example: 'main' }),
	root_path: z.string().openapi({ example: 'apps' }),
	entry_notebook: z.string().min(1).openapi({ example: 'my_app.py' }),
	sync_mode: z.enum(['push', 'pull']).optional(),
});

const UpdateNotebookBody = z.object({
	is_template: z.boolean().optional().openapi({
		description: 'Mark or unmark this notebook as a template. Requires notebook.manage.',
	}),
	scheduling_metadata: SchedulingMetadataField,
	title: z.string().min(1).optional(),
	description: z.string().optional(),
	code: z.string().optional(),
	tags: TagsBodySchema.optional(),
	readme: z.string().optional(),
	deps: z.string().optional(),
	message: z.string().optional().openapi({ example: 'Add regional breakdown' }),
	// null clears the choice back to the deployment default.
	base_image: z.string().min(1).nullable().optional(),
	app_base_image: AppBaseImageField.nullable().optional(),
	// null clears the choice back to the deployment default.
	compute_profile: z.string().min(1).nullable().optional(),
	app_compute_profile: ComputeProfileField.nullable().optional(),
});

const DuplicateNotebookBody = z.object({
	title: z.string().min(1).optional().openapi({ example: 'Revenue Analysis (copy)' }),
});

const WorkspaceItemSchema = z
	.object({
		path: z.string(),
		name: z.string(),
		kind: z.enum(['file', 'directory']),
		size: z.number().int().nonnegative().optional(),
		modified_at: z.number().int().nonnegative().optional(),
		mime_type: z.string().optional(),
	})
	.openapi('WorkspaceItem');

const WorkspacePathQuery = z.object({ path: z.string().optional().default('/') });
const WorkspaceListQuery = WorkspacePathQuery.extend({
	cursor: z.string().optional(),
	limit: z.coerce.number().int().min(1).max(500).optional(),
});
const WorkspaceSearchQuery = WorkspacePathQuery.extend({ query: z.string().min(1) });
const WorkspaceFilePathQuery = z.object({ path: z.string().min(1) });
const WorkspaceFileQuery = WorkspaceFilePathQuery.extend({
	create: z.enum(['true', 'false']).optional(),
});
const WorkspaceDirectoryBody = z.object({ path: z.string().min(1) });
const WorkspaceTransferBody = z.object({ from: z.string().min(1), to: z.string().min(1) });

const WorkspaceAccessSchema = z
	.object({
		writable: z.boolean(),
		read_only_reason: z.enum(['git_source', 'viewer', 'active_session']).nullable(),
		protected_paths: z.array(
			z.object({
				path: z.string(),
				denied_operations: z.array(z.enum(['create', 'write', 'move', 'copy', 'delete'])),
			}),
		),
	})
	.openapi('WorkspaceAccess');
const WorkspaceFileBinary = z.string().openapi({ format: 'binary' });

function checkBaseImage(
	images: string[] | undefined,
	value: string | null | undefined,
): string | null | undefined {
	if (value === undefined || value === null) return value;
	if (value === 'default') return null;
	if (!images?.includes(value)) {
		throw new BadRequestError(
			images?.length
				? `Unknown base image "${value}"; valid options: default, ${images.join(', ')}`
				: 'This deployment does not offer base image selection',
		);
	}
	return value;
}

function createSandboxSettings(
	sandbox: SandboxConfig,
	body: Pick<
		z.infer<typeof CreateNotebookBody>,
		'base_image' | 'app_base_image' | 'compute_profile' | 'app_compute_profile'
	>,
) {
	return {
		base_image: checkBaseImage(sandbox.images, body.base_image) ?? undefined,
		app_base_image: checkBaseImage(sandbox.images, body.app_base_image) ?? undefined,
		compute_profile: checkComputeProfile(sandbox, body.compute_profile) ?? undefined,
		app_compute_profile: checkComputeProfile(sandbox, body.app_compute_profile, 'app') ?? undefined,
	};
}

const VersionIdParam = NotebookIdParam.extend({
	vid: z
		.string()
		.regex(/^ver_[0-9A-Z]{26}$/)
		.refine(VersionId.is)
		.openapi({ param: { name: 'vid', in: 'path' }, example: 'ver_01HXYZ33333RSTUVWXYZAB' }),
});

// --- Route definitions ---

const listTemplates = createRoute({
	method: 'get',
	path: '/notebook-templates',
	operationId: 'notebooks.templates',
	tags: ['Notebooks'],
	summary: 'List readable notebook templates across active projects',
	request: {
		query: PaginationQuery.extend({
			q: z
				.string()
				.optional()
				.openapi({ description: 'Search by notebook title, description or project name.' }),
		}),
	},
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: pageSchema(
					z
						.object({
							project_id: z.string(),
							project_name: z.string(),
							id: z.string(),
							title: z.string(),
							description: z.string(),
							updated_at: utcTimestamp(),
							thumbnail_revision: z.string().optional(),
						})
						.openapi('NotebookTemplate'),
					'NotebookTemplatePage',
				),
			}),
			'Readable templates, most recently updated first',
		),
		...commonErrors(),
		...errorResponses(400, 403),
	},
});

const listNotebooks = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks',
	operationId: 'notebooks.list',
	tags: ['Notebooks'],
	summary: 'List notebooks in a project',
	description: 'When paging a filtered list, send the same filters with each cursor.',
	request: { params: ProjectIdParam, query: NotebookListQuery },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: pageSchema(SnapshotNotebookEntrySchema, 'NotebookPage'),
			}),
			'List of notebooks, newest first',
		),
		...commonErrors(),
		...errorResponses(400, 404),
	},
});

const createNotebook = createRoute({
	method: 'post',
	path: '/projects/{pid}/notebooks',
	operationId: 'notebooks.create',
	tags: ['Notebooks'],
	summary: 'Create a notebook',
	request: {
		params: ProjectIdParam,
		headers: IdempotencyKeyHeader,
		body: jsonBody(CreateNotebookBody),
	},
	responses: {
		201: jsonContent(
			z.object({ success: z.literal(true), data: NotebookMetaResponseSchema }),
			'Notebook created',
		),
		...commonErrors(),
		...errorResponses(403, 404),
	},
});

const ImportStateSchema = z.enum(['preparing', 'publishing', 'complete', 'expired']);
const prepareImport = createRoute({
	method: 'post',
	path: '/projects/{pid}/notebook-imports',
	operationId: 'notebooks.imports.prepare',
	'x-cli-hidden': true,
	tags: ['Notebooks'],
	summary: 'Upload a folder snapshot for notebook import',
	request: {
		params: ProjectIdParam,
		body: {
			required: true,
			content: { 'application/zip': { schema: z.string().openapi({ format: 'binary' }) } },
		},
	},
	responses: {
		201: jsonContent(
			z.object({
				success: z.literal(true),
				data: z.object({
					id: z.string().regex(ImportId.regex),
					expires_at: utcTimestamp(),
					files: z.array(z.object({ path: z.string(), size: z.number().int().nonnegative() })),
				}),
			}),
			'Prepared folder snapshot',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404, 413),
	},
});
const publishImport = createRoute({
	method: 'post',
	path: '/projects/{pid}/notebook-imports/{import_id}/notebooks',
	operationId: 'notebooks.imports.publish',
	'x-cli-hidden': true,
	tags: ['Notebooks'],
	summary: 'Create a notebook from a prepared folder snapshot',
	description:
		'Idempotent per entrypoint: a retry with the same body returns the same notebook. A different body for an entrypoint already attempted returns 409 `IMPORT_RESTART_REQUIRED`.',
	request: { params: ImportIdParam, body: jsonBody(ImportNotebookBody) },
	responses: {
		201: jsonContent(
			z.object({ success: z.literal(true), data: NotebookMetaResponseSchema }),
			'Notebook imported',
		),
		...commonErrors(),
		...errorResponses(403, 404, 409),
	},
});
const getImport = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebook-imports/{import_id}',
	operationId: 'notebooks.imports.get',
	'x-cli-hidden': true,
	tags: ['Notebooks'],
	summary: 'Get the outcome of each notebook in a folder import',
	description:
		'Lists every entrypoint with an attempt in progress or finished. Entrypoints that were never attempted, or whose attempt stopped and can be retried, are absent.',
	request: { params: ImportIdParam },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: z.object({
					id: z.string().regex(ImportId.regex),
					expires_at: utcTimestamp(),
					notebooks: z.array(
						z.object({
							entry_notebook: z.string(),
							state: ImportStateSchema,
							notebook: NotebookMetaResponseSchema.optional(),
						}),
					),
				}),
			}),
			'Import outcome',
		),
		...commonErrors(),
		...errorResponses(403, 404),
	},
});

const createGitNotebook = createRoute({
	method: 'post',
	path: '/projects/{pid}/notebooks/git',
	operationId: 'notebooks.create-git',
	tags: ['Notebooks'],
	summary: 'Create a git-synced workspace notebook',
	description:
		'Ordinary Git sources require manager access. With fork, editors can create a working branch when enabled; Idempotency-Key is required and the head branch is generated.',
	request: {
		params: ProjectIdParam,
		headers: IdempotencyKeyHeader,
		body: jsonBody(CreateGitNotebookBody),
	},
	responses: {
		201: jsonContent(
			z.object({ success: z.literal(true), data: GitNotebookCreateResponseSchema }),
			'Git-synced notebook created',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404, 409),
	},
});

const rotateSyncToken = createRoute({
	method: 'post',
	path: '/projects/{pid}/notebooks/{nid}/sync-token/rotate',
	operationId: 'notebooks.rotate-sync-token',
	'x-cli-destructive': true,
	tags: ['Notebooks'],
	summary: 'Rotate a notebook sync token',
	request: { params: NotebookIdParam },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: SyncTokenResponseSchema }),
			'Sync token rotated',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404),
	},
});

const updateGitSource = createRoute({
	method: 'patch',
	path: '/projects/{pid}/notebooks/{nid}/source',
	operationId: 'notebooks.update-source',
	tags: ['Notebooks'],
	summary: 'Update a git-synced notebook source',
	description: 'Requires project manager access because this changes the server-side repository.',
	request: { params: NotebookIdParam, body: jsonBody(UpdateGitSourceBody) },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: z.object({ source: GitSourceResponseSchema }),
			}),
			'Git source updated',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404, 409),
	},
});

const SourceDriftResponseSchema = z
	.object({
		current_commit: z.string().nullable().openapi({
			description: 'Commit of the last successful sync; null before the first sync.',
		}),
		remote_commit: z.string().openapi({
			description: 'Live head of the configured branch, resolved at request time.',
		}),
		in_sync: z.boolean(),
		pending_config: z.boolean().openapi({
			description: 'Whether a settings edit is waiting for a matching sync.',
		}),
		checked_at: utcTimestamp(),
	})
	.openapi('SourceDrift');

const SourceSyncResponseSchema = z
	.object({
		synced: z.boolean().openapi({
			description: 'False when the notebook was already at the branch head.',
		}),
		commit: z.string(),
		version_id: z.string().nullable(),
	})
	.openapi('SourceSyncResult');

const getSourceDrift = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks/{nid}/source/drift',
	operationId: 'notebooks.source.drift',
	tags: ['Notebooks'],
	summary: 'Compare a git-synced notebook against its branch head',
	description:
		'Resolves the configured branch head via the server-side provider credential and reports ' +
		'whether the notebook is behind it. Stateless — nothing is stored. Requires a provider ' +
		'listed in `capabilities.source_control.sync_providers`.',
	request: { params: NotebookIdParam },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: SourceDriftResponseSchema }),
			'Drift between the synced commit and the branch head',
		),
		...commonErrors(),
		...errorResponses(403, 404, 409),
	},
});

const syncSourceNow = createRoute({
	method: 'post',
	path: '/projects/{pid}/notebooks/{nid}/source/sync',
	operationId: 'notebooks.source.sync',
	'x-cli-destructive': true,
	tags: ['Notebooks'],
	summary: 'Pull the branch head into a git-synced notebook',
	description:
		'Server-initiated sync: fetches the configured repository tree at the branch head and ' +
		'ingests it exactly like a pushed archive. A no-op when already at the head. Requires a ' +
		'provider listed in `capabilities.source_control.sync_providers`.',
	request: { params: NotebookIdParam },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: SourceSyncResponseSchema }),
			'Sync outcome',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404, 409),
	},
});

const getNotebook = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks/{nid}',
	operationId: 'notebooks.get',
	tags: ['Notebooks'],
	summary: 'Get notebook metadata',
	request: { params: NotebookIdParam },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: NotebookDetailResponseSchema }),
			'Notebook detail',
			EtagResponseHeader,
		),
		...commonErrors(),
		...errorResponses(404, 409),
	},
});

const syncWorkspace = createRoute({
	method: 'put',
	path: '/projects/{pid}/notebooks/{nid}/workspace/sync',
	operationId: 'notebooks.workspace.sync',
	'x-cli-hidden': true,
	tags: ['Notebooks'],
	summary: 'Save notebook source and changed workspace files under one mutation lease',
	request: {
		params: NotebookIdParam,
		headers: RequiredIfMatchHeader,
		body: {
			required: true,
			content: {
				'multipart/form-data': {
					schema: z.object({
						manifest: z
							.string()
							.describe(
								'JSON with code, workspace revision, files (ordered paths), deleted, directories and removedDirectories.',
							),
						files: z.array(z.string().openapi({ format: 'binary' })).optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: z.object({ revision: WorkspaceRevision }) }),
			'Workspace saved',
			EtagResponseHeader,
		),
		...commonErrors(),
		...errorResponses(400, 403, 404, 409, 412, 413, 429),
	},
});

const getNotebookContent = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks/{nid}/content',
	operationId: 'notebooks.content',
	tags: ['Notebooks'],
	summary: 'Get notebook code',
	request: {
		params: NotebookIdParam,
		query: z.object({
			editor: z
				.literal('browser')
				.optional()
				.describe(
					'Require browser editing access and return the title and ETag for conditional saves.',
				),
		}),
	},
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: z.object({
					code: z.string(),
					title: z.string().optional(),
					workspace: BrowserWorkspaceManifest.optional(),
				}),
			}),
			'Notebook source code',
			EtagResponseHeader.partial(),
		),
		...commonErrors(),
		...errorResponses(403, 404, 409),
	},
});

const updateNotebook = createRoute({
	method: 'patch',
	path: '/projects/{pid}/notebooks/{nid}',
	operationId: 'notebooks.update',
	tags: ['Notebooks'],
	summary: 'Update a notebook',
	request: { params: NotebookIdParam, headers: IfMatchHeader, body: jsonBody(UpdateNotebookBody) },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: NotebookMetaResponseSchema }),
			'Notebook updated',
			EtagResponseHeader,
		),
		...commonErrors(),
		...errorResponses(403, 404, 409, 412),
	},
});

const setNotebookSecurityLabels = createRoute({
	method: 'put',
	path: '/projects/{pid}/notebooks/{nid}/security-labels',
	operationId: 'notebooks.securityLabels.set',
	tags: ['Notebooks'],
	summary: 'Set a notebook security-label override',
	description:
		'Sets an override enforced IN ADDITION to the project labels, so it can only add ' +
		'restrictions. Requires super-admin standing — no project role grants label authority.',
	security: SESSION_ONLY_SECURITY,
	request: {
		params: NotebookIdParam,
		headers: IfMatchHeader,
		body: jsonBody(SecurityLabelsBodySchema),
	},
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: NotebookMetaResponseSchema }),
			'Security labels updated',
			EtagResponseHeader,
		),
		...commonErrors(),
		...errorResponses(403, 404, 412),
	},
});

const clearNotebookSecurityLabels = createRoute({
	method: 'delete',
	path: '/projects/{pid}/notebooks/{nid}/security-labels',
	operationId: 'notebooks.securityLabels.clear',
	tags: ['Notebooks'],
	summary: 'Remove a notebook security-label override',
	security: SESSION_ONLY_SECURITY,
	request: { params: NotebookIdParam, headers: IfMatchHeader },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: NotebookMetaResponseSchema }),
			'Security labels removed',
			EtagResponseHeader,
		),
		...commonErrors(),
		...errorResponses(403, 404, 412),
	},
});

const deleteNotebook = createRoute({
	method: 'delete',
	path: '/projects/{pid}/notebooks/{nid}',
	operationId: 'notebooks.delete',
	tags: ['Notebooks'],
	summary: 'Delete a notebook (soft-delete)',
	request: { params: NotebookIdParam, headers: IfMatchHeader },
	responses: {
		200: jsonContent(SuccessResponseSchema, 'Notebook deleted'),
		...commonErrors(),
		...errorResponses(403, 404, 412),
	},
});

const listVersions = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks/{nid}/versions',
	operationId: 'notebooks.versions.list',
	tags: ['Notebooks'],
	summary: 'List notebook versions',
	request: { params: NotebookIdParam, query: PaginationQuery },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: pageSchema(NotebookVersionResponseSchema, 'NotebookVersionPage'),
			}),
			'List of versions, newest first',
		),
		...commonErrors(),
		...errorResponses(400, 404),
	},
});

const getVersion = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks/{nid}/versions/{vid}',
	operationId: 'notebooks.versions.get',
	tags: ['Notebooks'],
	summary: 'Get a specific version',
	request: { params: VersionIdParam },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: z.object({ version: NotebookVersionResponseSchema, code: z.string() }),
			}),
			'Version details with code',
		),
		...commonErrors(),
		...errorResponses(404),
	},
});

const htmlSnapshotErrors =
	'Returns `HTML_SNAPSHOTS_DISABLED` (403) when disabled and `NO_HTML_SNAPSHOT` (404) when no snapshot is available.';
const htmlSnapshotResponses = {
	200: {
		content: { 'text/html': { schema: z.string() } },
		description: 'The HTML snapshot, served sandboxed (CSP forces an opaque origin)',
	},
	...commonErrors(),
	...errorResponses(404),
};

const getNotebookHtml = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks/{nid}/html',
	operationId: 'notebooks.html',
	tags: ['Notebooks'],
	summary: "Latest HTML snapshot of the notebook's outputs",
	description: `Returns the latest available snapshot as HTML. The X-Marimohub-Version-Id and X-Marimohub-Captured-At headers identify its version and capture time. ${htmlSnapshotErrors}`,
	request: { params: NotebookIdParam },
	responses: htmlSnapshotResponses,
});

const getVersionHtml = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks/{nid}/versions/{vid}/html',
	operationId: 'notebooks.versions.html',
	tags: ['Notebooks'],
	summary: "One version's HTML snapshot of the notebook's outputs",
	description: `Returns the requested version’s snapshot as HTML. ${htmlSnapshotErrors}`,
	request: { params: VersionIdParam },
	responses: htmlSnapshotResponses,
});

const restoreVersion = createRoute({
	method: 'post',
	path: '/projects/{pid}/notebooks/{nid}/versions/{vid}/restore',
	operationId: 'notebooks.versions.restore',
	'x-cli-destructive': true,
	tags: ['Notebooks'],
	summary: 'Restore a version as a new save',
	request: { params: VersionIdParam },
	responses: {
		201: jsonContent(
			z.object({ success: z.literal(true), data: NotebookMetaResponseSchema }),
			'Version restored as a new save; returns the updated notebook',
		),
		...commonErrors(),
		...errorResponses(403, 404, 409),
	},
});

const copyNotebook = createRoute({
	method: 'post',
	path: '/projects/{pid}/notebooks/{nid}/copy',
	operationId: 'notebooks.copy',
	tags: ['Notebooks'],
	summary: 'Copy notebook code or create from a template',
	description:
		'Copy only the saved entry file into a local notebook with destination defaults. Requires source read and destination write access. Security labels are preserved.',
	request: {
		params: NotebookIdParam,
		headers: IdempotencyKeyHeader,
		body: jsonBody(
			z.object({
				destination_project_id: DestinationProjectId,
				from_template: z.boolean().optional().openapi({
					description: 'Require an active template and allow same-project copies.',
				}),
				title: z.string().trim().min(1),
			}),
		),
	},
	responses: {
		201: jsonContent(
			z.object({ success: z.literal(true), data: NotebookMetaResponseSchema }),
			'Notebook created',
		),
		...commonErrors(),
		...errorResponses(403, 404, 409),
	},
});

const duplicateNotebook = createRoute({
	method: 'post',
	path: '/projects/{pid}/notebooks/{nid}/duplicate',
	operationId: 'notebooks.duplicate',
	tags: ['Notebooks'],
	summary: 'Duplicate a notebook',
	request: {
		params: NotebookIdParam,
		headers: IdempotencyKeyHeader,
		body: jsonBody(DuplicateNotebookBody),
	},
	responses: {
		201: jsonContent(
			z.object({ success: z.literal(true), data: NotebookMetaResponseSchema }),
			'Notebook duplicated; returns the new notebook',
		),
		...commonErrors(),
		...errorResponses(403, 404),
	},
});

const getWorkspaceAccess = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks/{nid}/workspace/access',
	operationId: 'notebooks.workspace.access',
	tags: ['Notebooks'],
	summary: 'Get workspace file capabilities',
	request: { params: NotebookIdParam },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: WorkspaceAccessSchema }),
			'Workspace access policy',
		),
		...commonErrors(),
		...errorResponses(404),
	},
});

const listWorkspaceEntries = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks/{nid}/workspace/entries',
	operationId: 'notebooks.workspace.list',
	tags: ['Notebooks'],
	summary: 'List a workspace directory',
	request: { params: NotebookIdParam, query: WorkspaceListQuery },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: z.object({ items: z.array(WorkspaceItemSchema), cursor: z.string().optional() }),
			}),
			'Workspace entries',
		),
		...commonErrors(),
		...errorResponses(400, 404),
	},
});

const searchWorkspace = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks/{nid}/workspace/search',
	operationId: 'notebooks.workspace.search',
	tags: ['Notebooks'],
	summary: 'Search workspace paths',
	request: { params: NotebookIdParam, query: WorkspaceSearchQuery },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: z.object({ items: z.array(WorkspaceItemSchema) }),
			}),
			'Workspace search results',
		),
		...commonErrors(),
		...errorResponses(400, 404),
	},
});

const createWorkspaceDirectory = createRoute({
	method: 'post',
	path: '/projects/{pid}/notebooks/{nid}/workspace/directories',
	operationId: 'notebooks.workspace.directories.create',
	tags: ['Notebooks'],
	summary: 'Create a workspace directory',
	request: { params: NotebookIdParam, body: jsonBody(WorkspaceDirectoryBody) },
	responses: {
		201: jsonContent(
			z.object({ success: z.literal(true), data: WorkspaceItemSchema }),
			'Workspace directory created',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404, 409),
	},
});

const deleteWorkspaceEntry = createRoute({
	method: 'delete',
	path: '/projects/{pid}/notebooks/{nid}/workspace/entries',
	operationId: 'notebooks.workspace.delete',
	'x-cli-destructive': true,
	tags: ['Notebooks'],
	summary: 'Delete a workspace entry',
	request: { params: NotebookIdParam, query: WorkspaceFilePathQuery },
	responses: {
		200: jsonContent(SuccessResponseSchema, 'Workspace entry deleted'),
		...commonErrors(),
		...errorResponses(400, 403, 404, 409),
	},
});

function workspaceTransferRoute(action: 'move' | 'copy') {
	return createRoute({
		method: 'post',
		path: `/projects/{pid}/notebooks/{nid}/workspace/${action}`,
		operationId: `notebooks.workspace.${action}`,
		...(action === 'move' ? { 'x-cli-destructive': true as const } : {}),
		tags: ['Notebooks'],
		summary: `${action === 'move' ? 'Move' : 'Copy'} a workspace entry`,
		request: { params: NotebookIdParam, body: jsonBody(WorkspaceTransferBody) },
		responses: {
			200: jsonContent(
				z.object({ success: z.literal(true), data: WorkspaceItemSchema }),
				`Workspace entry ${action === 'move' ? 'moved' : 'copied'}`,
			),
			...commonErrors(),
			...errorResponses(400, 403, 404, 409),
		},
	});
}

const moveWorkspaceEntry = workspaceTransferRoute('move');
const copyWorkspaceEntry = workspaceTransferRoute('copy');

const readWorkspaceFile = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks/{nid}/workspace/files',
	operationId: 'notebooks.workspace.files.read',
	'x-cli-hidden': true,
	tags: ['Notebooks'],
	summary: 'Read raw workspace file content',
	request: { params: NotebookIdParam, query: WorkspaceFilePathQuery },
	responses: {
		200: {
			content: { '*/*': { schema: WorkspaceFileBinary } },
			description: 'Raw workspace file bytes',
		},
		...commonErrors(),
		...errorResponses(400, 404, 429),
	},
});

const writeWorkspaceFile = createRoute({
	method: 'put',
	path: '/projects/{pid}/notebooks/{nid}/workspace/files',
	operationId: 'notebooks.workspace.files.write',
	'x-cli-hidden': true,
	tags: ['Notebooks'],
	summary: 'Create or overwrite a workspace file',
	request: {
		params: NotebookIdParam,
		query: WorkspaceFileQuery,
		body: {
			required: true,
			content: { 'application/octet-stream': { schema: WorkspaceFileBinary } },
		},
	},
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: WorkspaceItemSchema }),
			'Workspace file saved',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404, 409, 413, 429),
	},
});

// --- App ---

const app = createApp();

// Register raw content contracts without attaching the OpenAPI request parser.
app.openAPIRegistry.registerPath(readWorkspaceFile);
app.openAPIRegistry.registerPath(writeWorkspaceFile);
app.openAPIRegistry.registerPath(syncWorkspace);

function toWorkspaceItem(item: WorkspaceFileItem) {
	return {
		path: `/${item.path}`,
		name: item.name,
		kind: item.kind,
		...(item.size === undefined ? {} : { size: item.size }),
		...(item.modifiedAt === undefined ? {} : { modified_at: item.modifiedAt }),
		...(item.mimeType === undefined ? {} : { mime_type: item.mimeType }),
	};
}

async function editSessionActive(
	sessions: SessionService,
	pid: ProjectId,
	nid: NotebookId,
): Promise<boolean> {
	return (await sessions.listEditorsBlockingSourceUpdate(pid, nid)).length > 0;
}

async function assertNoEditSession(
	sessions: SessionService,
	pid: ProjectId,
	nid: NotebookId,
): Promise<void> {
	if (await editSessionActive(sessions, pid, nid)) {
		throw new ConflictError(
			'Workspace files cannot be changed while a persistent edit session can still save',
		);
	}
}

async function workspaceState(
	c: Context<HonoEnv>,
	pid: ProjectId,
	nid: NotebookId,
	mutation: boolean,
) {
	const deps = c.get('deps');
	const user = c.get('user');
	const { notebooks, projects, sessions } = deps.services;
	const [project, editorActive] = await Promise.all([
		mutation
			? assertProjectRole(projects, pid, user, 'notebook.write', deps)
			: loadVisibleProject(projects, pid, user, deps),
		editSessionActive(sessions, pid, nid),
	]);
	const notebook = await loadAuthorizedNotebookMeta(
		deps,
		project,
		nid,
		user,
		mutation ? 'notebook.write' : 'project.read',
	);
	const writeDecision = await authorizationService(deps).authorize(user, 'notebook.write', {
		kind: 'project',
		project,
		notebookLabels: notebook.security_labels ?? null,
	});
	const sourceAccess = await notebooks.workspace.access(pid, nid);
	const readOnlyReason = !sourceAccess.writable
		? ('git_source' as const)
		: !writeDecision.allowed
			? ('viewer' as const)
			: editorActive
				? ('active_session' as const)
				: null;
	if (mutation && editorActive) {
		throw new ConflictError(
			'Workspace files cannot be changed while a persistent edit session can still save',
		);
	}
	return {
		writable: readOnlyReason === null,
		readOnlyReason,
		protectedPaths: sourceAccess.protectedPaths,
	};
}

/**
 * Authorize a workspace mutation and return the options the service re-checks
 * under its lease. The pre-flight check above rejects early; the hook catches a
 * session that started after it, before the write can land in the mirror.
 */
async function workspaceMutation(
	c: Context<HonoEnv>,
	pid: ProjectId,
	nid: NotebookId,
): Promise<WorkspaceMutationOptions> {
	await workspaceState(c, pid, nid, true);
	const { sessions } = c.get('deps').services;
	return { actor: c.get('user').id, assertMutable: () => assertNoEditSession(sessions, pid, nid) };
}

/** The raw file routes bypass the OpenAPI request parser, so validate by hand. */
function workspaceIds(c: Context<HonoEnv>) {
	const pid = c.req.param('pid');
	const nid = c.req.param('nid');
	if (!ProjectId.is(pid) || !NotebookId.is(nid)) throw new NotFoundError('Notebook not found');
	return { pid, nid };
}

function parseWorkspaceRawRequest(c: Context<HonoEnv>) {
	const { pid, nid } = workspaceIds(c);
	const path = c.req.query('path');
	if (!path) throw new BadRequestError('path is required');
	return { pid, nid, path };
}

app.openapi(getWorkspaceAccess, async (c) => {
	const { pid, nid } = c.req.valid('param');
	const state = await workspaceState(c, pid, nid, false);
	return c.json(
		{
			success: true,
			data: {
				writable: state.writable,
				read_only_reason: state.readOnlyReason,
				protected_paths: state.protectedPaths.map((rule) => ({
					path: `/${rule.path}`,
					denied_operations: [...rule.deniedOperations],
				})),
			},
		},
		200,
	);
});

app.openapi(listWorkspaceEntries, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	{
		const project = await loadVisibleProject(deps.services.projects, pid, user, deps);
		await loadAuthorizedNotebookMeta(deps, project, nid, user, 'project.read');
	}
	const query = c.req.valid('query');
	const result = await deps.services.notebooks.workspace.list(
		pid,
		nid,
		query.path,
		query.cursor,
		query.limit,
	);
	return c.json(
		{
			success: true,
			data: {
				items: result.items.map(toWorkspaceItem),
				...(result.cursor ? { cursor: result.cursor } : {}),
			},
		},
		200,
	);
});

app.openapi(searchWorkspace, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	{
		const project = await loadVisibleProject(deps.services.projects, pid, user, deps);
		await loadAuthorizedNotebookMeta(deps, project, nid, user, 'project.read');
	}
	const query = c.req.valid('query');
	const items = await deps.services.notebooks.workspace.search(pid, nid, query.query, query.path);
	return c.json({ success: true, data: { items: items.map(toWorkspaceItem) } }, 200);
});

app.openapi(createWorkspaceDirectory, async (c) => {
	const deps = c.get('deps');
	const { pid, nid } = c.req.valid('param');
	const options = await workspaceMutation(c, pid, nid);
	const item = await deps.services.notebooks.workspace.createDirectory(
		pid,
		nid,
		c.req.valid('json').path,
		options,
	);
	return c.json({ success: true, data: toWorkspaceItem(item) }, 201);
});

app.openapi(deleteWorkspaceEntry, async (c) => {
	const deps = c.get('deps');
	const { pid, nid } = c.req.valid('param');
	const options = await workspaceMutation(c, pid, nid);
	await deps.services.notebooks.workspace.delete(pid, nid, c.req.valid('query').path, options);
	return c.json({ success: true }, 200);
});

app.openapi(moveWorkspaceEntry, async (c) => {
	const deps = c.get('deps');
	const { pid, nid } = c.req.valid('param');
	const options = await workspaceMutation(c, pid, nid);
	const body = c.req.valid('json');
	const item = await deps.services.notebooks.workspace.move(pid, nid, body.from, body.to, options);
	return c.json({ success: true, data: toWorkspaceItem(item) }, 200);
});

app.openapi(copyWorkspaceEntry, async (c) => {
	const deps = c.get('deps');
	const { pid, nid } = c.req.valid('param');
	const options = await workspaceMutation(c, pid, nid);
	const body = c.req.valid('json');
	const item = await deps.services.notebooks.workspace.copy(pid, nid, body.from, body.to, options);
	return c.json({ success: true, data: toWorkspaceItem(item) }, 200);
});

const UploadParams = NotebookIdParam.extend({ uploadId: z.uuid() });
const uploadBase = '/projects/{pid}/notebooks/{nid}/workspace/uploads';
async function authorizeWorkspaceUpload(c: Context<HonoEnv>, pid: ProjectId, nid: NotebookId) {
	const deps = c.get('deps');
	const user = c.get('user');
	const project = await assertProjectRole(
		deps.services.projects,
		pid,
		user,
		'notebook.write',
		deps,
	);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'notebook.write');
	return { workspace: deps.services.notebooks.workspace, user };
}
app.openapi(
	createRoute({
		method: 'post',
		path: uploadBase,
		operationId: 'startWorkspaceUpload',
		tags: ['Notebooks'],
		summary: 'Start a resumable workspace upload',
		request: {
			params: NotebookIdParam,
			body: jsonBody(
				z.object({
					path: z.string().min(1),
					size: z.number().int().nonnegative(),
					create_only: z.boolean().optional(),
				}),
			),
		},
		responses: {
			201: jsonContent(UploadResponseSchema, 'Upload created'),
			...errorResponses(400, 401, 403, 404, 409, 429),
		},
	}),
	async (c) => {
		const { pid, nid } = c.req.valid('param');
		const { workspace, user } = await authorizeWorkspaceUpload(c, pid, nid);
		const data = await workspace.startUpload(pid, nid, c.req.valid('json'), user.id);
		return c.json({ success: true as const, data }, 201);
	},
);
app.openapi(
	createRoute({
		method: 'get',
		path: `${uploadBase}/{uploadId}`,
		operationId: 'getWorkspaceUpload',
		tags: ['Notebooks'],
		summary: 'Get workspace upload progress',
		request: { params: UploadParams },
		responses: {
			200: jsonContent(UploadResponseSchema, 'Upload progress'),
			...errorResponses(401, 403, 404),
		},
	}),
	async (c) => {
		const { pid, nid, uploadId } = c.req.valid('param');
		const { workspace, user } = await authorizeWorkspaceUpload(c, pid, nid);
		return c.json(
			{ success: true as const, data: await workspace.getUpload(pid, nid, uploadId, user.id) },
			200,
		);
	},
);
app.openapi(
	createRoute({
		method: 'put',
		path: `${uploadBase}/{uploadId}/parts/{part}`,
		operationId: 'putWorkspaceUploadPart',
		tags: ['Notebooks'],
		summary: 'Upload one workspace file part',
		request: {
			params: UploadParams.extend({ part: z.coerce.number().int().positive() }),
			body: UploadPartBody,
		},
		responses: {
			200: jsonContent(UploadResponseSchema, 'Part stored'),
			...errorResponses(400, 401, 403, 404, 409, 413),
		},
	}),
	async (c) => {
		const { pid, nid, uploadId, part } = c.req.valid('param');
		const { workspace, user } = await authorizeWorkspaceUpload(c, pid, nid);
		const bytes = new Uint8Array(await c.req.raw.arrayBuffer());
		return c.json(
			{
				success: true as const,
				data: await workspace.putUploadPart(pid, nid, uploadId, part, bytes, user.id),
			},
			200,
		);
	},
);
app.openapi(
	createRoute({
		method: 'post',
		path: `${uploadBase}/{uploadId}/complete`,
		operationId: 'completeWorkspaceUpload',
		tags: ['Notebooks'],
		summary: 'Publish a workspace upload',
		request: { params: UploadParams },
		responses: {
			200: jsonContent(
				z.object({ success: z.literal(true), data: WorkspaceItemSchema }),
				'File published',
			),
			...errorResponses(400, 401, 403, 404, 409, 429),
		},
	}),
	async (c) => {
		const { pid, nid, uploadId } = c.req.valid('param');
		const { workspace, user } = await authorizeWorkspaceUpload(c, pid, nid);
		const item = await workspace.completeUpload(
			pid,
			nid,
			uploadId,
			user.id,
			await workspaceMutation(c, pid, nid),
		);
		return c.json({ success: true as const, data: toWorkspaceItem(item) }, 200);
	},
);
app.openapi(
	createRoute({
		method: 'delete',
		path: `${uploadBase}/{uploadId}`,
		operationId: 'cancelWorkspaceUpload',
		tags: ['Notebooks'],
		summary: 'Cancel a workspace upload',
		request: { params: UploadParams },
		responses: {
			200: jsonContent(
				z.object({ success: z.literal(true), data: z.object({}) }),
				'Upload cancelled',
			),
			...errorResponses(401, 403, 404, 409),
		},
	}),
	async (c) => {
		const { pid, nid, uploadId } = c.req.valid('param');
		const { workspace, user } = await authorizeWorkspaceUpload(c, pid, nid);
		await workspace.cancelUpload(pid, nid, uploadId, user.id);
		return c.json({ success: true as const, data: {} }, 200);
	},
);

async function parseWorkspaceSync(request: Request) {
	const form = await request.formData().catch(() => {
		throw new BadRequestError('Expected workspace form data');
	});
	const manifests = form.getAll('manifest');
	if (manifests.length !== 1 || typeof manifests[0] !== 'string')
		throw new BadRequestError('Expected a single workspace manifest');
	let manifest: WorkspaceSyncManifest;
	try {
		manifest = WorkspaceSyncManifest.parse(JSON.parse(manifests[0]));
	} catch {
		throw new BadRequestError('Invalid workspace manifest');
	}
	const uploads = form.getAll('files');
	if (uploads.length !== manifest.files.length)
		throw new BadRequestError('Invalid workspace change list');
	const files = await Promise.all(
		manifest.files.map(async (path, index) => {
			const file = uploads[index];
			if (typeof file === 'string' || file.size > MAX_WORKSPACE_FILE_BYTES)
				throw new BadRequestError('Invalid workspace file');
			return { path, bytes: new Uint8Array(await file.arrayBuffer()) };
		}),
	);
	return { ...manifest, files };
}

app.put('/projects/:pid/notebooks/:nid/workspace/sync', async (c) => {
	const { pid, nid } = workspaceIds(c);
	const deps = c.get('deps');
	if (!deps.sandbox.browserRuntimeUrl) throw new NotFoundError('Browser runtime is not enabled');
	await workspaceState(c, pid, nid, true);
	const expected = ifMatchToken(c);
	if (!expected) throw new BadRequestError('A specific If-Match value is required');
	const { meta, revision } = await deps.services.notebooks.syncWorkspace(
		pid,
		nid,
		await parseWorkspaceSync(c.req.raw),
		c.get('user').id,
		expected,
	);
	c.header('ETag', etagFor(meta.updated_at));
	return c.json({ success: true, data: { revision } });
});

app.get('/projects/:pid/notebooks/:nid/workspace/files', async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, nid, path } = parseWorkspaceRawRequest(c);
	{
		const project = await loadVisibleProject(deps.services.projects, pid, user, deps);
		await loadAuthorizedNotebookMeta(deps, project, nid, user, 'project.read');
	}
	const file = await deps.services.notebooks.workspace.download(pid, nid, path);
	const head = c.req.method === 'HEAD';
	if (head) await file.body.cancel();
	return new Response(head ? null : streamDownload(file.body, c.req.raw.signal), {
		headers: {
			'cache-control': 'private, no-store',
			...(file.etag && { etag: workspaceFileETag(file.etag) }),
			'content-disposition': objectContentDisposition(file.item.name, false),
			'content-length': String(file.size),
			'content-type': safeObjectContentType(file.item.mimeType ?? '', false),
			'x-content-type-options': 'nosniff',
		},
	});
});

app.put('/projects/:pid/notebooks/:nid/workspace/files', async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, nid, path } = parseWorkspaceRawRequest(c);
	const create = c.req.query('create');
	if (create !== undefined && create !== 'true' && create !== 'false') {
		throw new BadRequestError('create must be true or false');
	}
	const options = await workspaceMutation(c, pid, nid);
	const maxFileBytes = deps.services.notebooks.workspace.limits.maxFileBytes;
	const declaredSize = Number(c.req.header('content-length'));
	if (Number.isFinite(declaredSize) && declaredSize > maxFileBytes) {
		return fail(
			c,
			'PAYLOAD_TOO_LARGE',
			`Workspace file exceeds the ${maxFileBytes}-byte limit`,
			413,
		);
	}
	const bytes = new Uint8Array(await c.req.raw.arrayBuffer());
	const item = await deps.services.notebooks.workspace.write(
		pid,
		nid,
		path,
		bytes,
		user.id,
		create === 'true',
		options,
	);
	return c.json({ success: true, data: toWorkspaceItem(item) }, 200);
});

function syncUrl(c: Context<HonoEnv>, pid: string, nid: string) {
	return joinUrlPath(
		resolvePublicBaseUrl(c, c.get('deps').sandbox.appBaseUrl),
		`/api/sync/git/v1/projects/${pid}/notebooks/${nid}`,
	);
}

app.openapi(listTemplates, async (c) => {
	const deps = c.get('deps');
	const { projects, notebooks, catalog } = deps.services;
	const user = c.get('user');
	const query = c.req.valid('query');
	const search = query.q?.trim().toLocaleLowerCase();
	const snapshotEntry = await catalog.getCurrentSnapshotEntry();
	const access = notebookListAccess(deps, user);
	const visible = await projects.listProjects({ ...access, snapshotEntry, status: 'active' });
	const candidates = visible.filter((project) =>
		snapshotEntry.byProjectId.get(project.id)?.notebooks.some((entry) => entry.is_template),
	);
	const groups = await mapWithConcurrency(candidates, BUCKET_SCAN_CONCURRENCY, async (project) => {
		const entries = await notebooks.listNotebooks(
			project.id,
			{
				...access,
				status: 'active',
				templatesOnly: true,
				q: search && !project.name.toLocaleLowerCase().includes(search) ? search : undefined,
			},
			snapshotEntry.snapshot,
		);
		return entries.map(({ id, title, description, updated_at }) => ({
			id,
			title,
			description,
			updated_at,
			project_id: project.id,
			project_name: project.name,
		}));
	});
	const page = paginate(groups.flat(), query, {
		key: (item) => item.updated_at,
		tiebreak: (item) => `${item.project_id}/${item.id}`,
	});
	// Only read thumbnails for this page. A missing or unreadable image must not hide a template.
	const items = await mapWithConcurrency(page.items, BUCKET_SCAN_CONCURRENCY, async (item) => {
		const thumbnail = await notebooks.thumbnails
			.metadata(item.project_id, item.id)
			.catch(() => null);
		return thumbnail?.source && thumbnail.revision
			? { ...item, thumbnail_revision: thumbnail.revision }
			: item;
	});
	return c.json({ success: true, data: { ...page, items } }, 200);
});

app.openapi(listNotebooks, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid } = c.req.valid('param');
	const query = c.req.valid('query');
	await assertProjectVisible(projects, pid, user, deps);
	const all = await notebooks.listNotebooks(pid, {
		status: query.status,
		tag: query.tag,
		q: query.q,
		...notebookListAccess(deps, user),
	});
	const data = paginate(all, query, {
		key: (n) => n.created_at,
		tiebreak: (n) => n.id,
	});
	return c.json({ success: true, data }, 200);
});

app.openapi(prepareImport, async (c) => {
	const deps = c.get('deps');
	const { pid } = c.req.valid('param');
	const user = c.get('user');
	await assertProjectRole(deps.services.projects, pid, user, 'notebook.write', deps);
	if (c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/zip')
		throw new BadRequestError('Folder uploads must be sent as application/zip');
	const data = await deps.services.notebooks.imports.prepare(
		pid,
		new Uint8Array(await c.req.arrayBuffer()),
		user.id,
	);
	return c.json({ success: true, data }, 201);
});

app.openapi(publishImport, async (c) => {
	const deps = c.get('deps');
	const { pid, import_id } = c.req.valid('param');
	const user = c.get('user');
	await assertProjectRole(deps.services.projects, pid, user, 'notebook.write', deps);
	const body = c.req.valid('json');
	const meta = await deps.services.notebooks.imports.publish(pid, import_id, body, user.id, () =>
		createSandboxSettings(deps.sandbox, body),
	);
	return c.json({ success: true, data: toPublicNotebookMeta(meta) }, 201);
});

app.openapi(getImport, async (c) => {
	const deps = c.get('deps');
	const { pid, import_id } = c.req.valid('param');
	const user = c.get('user');
	await assertProjectRole(deps.services.projects, pid, user, 'notebook.write', deps);
	const result = await deps.services.notebooks.imports.get(pid, import_id, user.id);
	return c.json(
		{
			success: true,
			data: {
				...result,
				notebooks: result.notebooks.map((item) => ({
					...item,
					...(item.notebook ? { notebook: toPublicNotebookMeta(item.notebook) } : {}),
				})),
			},
		},
		200,
	);
});

app.openapi(createNotebook, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid } = c.req.valid('param');
	await assertProjectRole(projects, pid, user, 'notebook.write', deps);
	const body = c.req.valid('json');
	const requestedId = deps.creationIds?.notebook?.(c.req.raw);
	const data = await idempotentCreate(
		c,
		'POST /projects/{pid}/notebooks',
		NotebookMetaResponseSchema.parse,
		async () => {
			// Validated inside the idempotency wrapper: a replay of a recorded create
			// returns the cached notebook even if the image list changed since.
			const meta = await notebooks.createNotebook(
				pid,
				{ ...body, ...createSandboxSettings(deps.sandbox, body) },
				user.id,
				requestedId,
			);
			return toPublicNotebookMeta(meta);
		},
		requestedId,
	);
	return c.json({ success: true, data }, 201);
});

app.openapi(createGitNotebook, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid } = c.req.valid('param');
	const body = c.req.valid('json');
	if (body.fork && body.branch !== undefined) {
		throw new BadRequestError('Specify either branch or fork, not both');
	}
	const project = await assertProjectRole(
		projects,
		pid,
		user,
		body.fork ? 'working-branch.write' : 'notebook.manage',
		deps,
	);
	const sandboxSettings = createSandboxSettings(deps.sandbox, body);
	const { fork, ...settings } = body;
	if (!fork && !body.branch) throw new BadRequestError('A branch is required');
	const input = {
		...settings,
		branch: body.branch ?? fork!.base_branch,
		...sandboxSettings,
	};
	if (fork) {
		const key = c.req.valid('header')['idempotency-key'];
		if (!key)
			throw new BadRequestError('Idempotency-Key is required when creating a working branch');
		const { branch: _branch, ...workingInput } = input;
		const detail = await deps.services.workingBranches.create(
			pid,
			user.id,
			key,
			{
				...workingInput,
				base_branch: fork.base_branch,
				sync_mode: 'pull',
			},
			async (notebook) => {
				await authorizeWorkingBranchCreation(deps, user, pid, notebook);
			},
		);
		await auditWorkingBranch(
			deps,
			user,
			{ requestId: c.get('requestId'), method: c.req.method, path: c.req.path },
			'notebook.working_branch.create',
			pid,
			detail.meta.id,
		);
		return c.json({ success: true, data: { notebook: toPublicNotebookMeta(detail.meta) } }, 201);
	}
	const prospectiveSource = createGitSource(input, deps.sourceControl?.repositoryHosts);
	if (prospectiveSource.sync_mode === 'pull') {
		assertPullSourceSupported(deps, prospectiveSource, pid);
	}
	const { meta, sync_token } = await notebooks.synced.create(pid, input, user.id);
	let syncError: { code: string; message: string } | undefined;
	if (prospectiveSource.sync_mode === 'pull') {
		try {
			const outcome = await pullSourceToHead(deps, project, meta.id, user.id, user);
			if (outcome.synced) {
				await appendAudit(
					deps,
					{
						requestId: c.get('requestId'),
						method: c.req.method,
						path: c.req.path,
						userId: user.id,
					},
					'notebook.source.sync',
					() =>
						deps.services.events.append({
							event: 'notebook.source.sync',
							actor: user.id,
							project_id: pid,
							notebook_id: meta.id,
							commit: outcome.commit,
							trigger: 'create',
						}),
				);
			}
		} catch (error) {
			syncError =
				error instanceof DomainError
					? { code: error.code, message: error.message }
					: { code: 'SYNC_FAILED', message: 'The initial repository sync failed' };
		}
	}
	const createdMeta =
		prospectiveSource.sync_mode === 'pull'
			? await notebooks
					.getNotebook(pid, meta.id)
					.then(({ meta: refreshedMeta }) => refreshedMeta)
					.catch(() => meta)
			: meta;
	return c.json(
		{
			success: true,
			data: {
				notebook: toPublicNotebookMeta(createdMeta),
				...(sync_token ? { sync_url: syncUrl(c, pid, meta.id), sync_token } : {}),
				...(syncError ? { sync_error: syncError } : {}),
			},
		},
		201,
	);
});

app.openapi(rotateSyncToken, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	const project = await assertProjectRole(projects, pid, user, 'notebook.manage', deps);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'notebook.manage');
	const { sync_token } = await notebooks.synced.rotateToken(pid, nid);
	return c.json({ success: true, data: { sync_url: syncUrl(c, pid, nid), sync_token } }, 200);
});

app.openapi(updateGitSource, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	const project = await assertProjectRole(projects, pid, user, 'notebook.manage', deps);
	const input = c.req.valid('json');
	const current = assertSyncedSource(
		(await loadAuthorizedNotebook(deps, project, nid, user, 'notebook.manage')).source,
	);
	const prospective =
		applyGitSourceUpdate(current, input, deps.sourceControl?.repositoryHosts) ?? current;
	if (current.sync_mode === 'pull') assertPullSourceSupported(deps, prospective, pid);
	const source = await notebooks.synced.updateSource(pid, nid, input, user.id);
	return c.json({ success: true, data: { source: toPublicGitSource(source) } }, 200);
});

app.openapi(getSourceDrift, async (c) => {
	const deps = c.get('deps');
	const { projects } = deps.services;
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	const project = await assertProjectRole(projects, pid, user, 'notebook.write', deps);
	const { source } = await loadAuthorizedNotebook(deps, project, nid, user, 'notebook.write');
	const { git, head } = await resolveSyncTarget(deps, source, pid);
	return c.json(
		{ success: true, data: sourceDrift(git, head.commit, new Date().toISOString()) },
		200,
	);
});

app.openapi(syncSourceNow, async (c) => {
	const deps = c.get('deps');
	const { projects } = deps.services;
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	const project = await assertProjectRole(projects, pid, user, 'notebook.write', deps);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'notebook.write');
	const outcome = await syncSourceManually(
		deps,
		project,
		nid,
		user,
		{ requestId: c.get('requestId'), method: c.req.method, path: c.req.path },
		c.req.raw.signal,
	);
	return c.json({ success: true, data: outcome }, 200);
});

app.openapi(getNotebook, async (c) => {
	const deps = c.get('deps');
	const { projects } = deps.services;
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	const project = await loadVisibleProject(projects, pid, user, deps);
	const detail = await loadAuthorizedNotebook(deps, project, nid, user, 'project.read');
	const data = {
		meta: toPublicNotebookMeta(detail.meta),
		readme: detail.readme,
		source: toPublicSource(detail.source),
	};
	// A concurrent PATCH can expose the new metadata before its README is visible.
	if (
		!detail.meta.readme_sha256 ||
		(detail.readme !== null && detail.meta.readme_sha256 === (await sha256Hex(detail.readme)))
	)
		c.header('ETag', etagFor(detail.meta.updated_at));
	return c.json({ success: true, data }, 200);
});

app.openapi(getNotebookContent, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	if (!c.req.valid('query').editor) {
		const project = await loadVisibleProject(projects, pid, user, deps);
		const detail = await loadAuthorizedNotebook(deps, project, nid, user, 'project.read');
		const code = await notebooks.getNotebookContent(pid, nid, detail.source);
		return c.json({ success: true, data: { code } }, 200);
	}

	if (!deps.sandbox.browserRuntimeUrl) throw new NotFoundError('Browser runtime is not enabled');
	const project = await assertProjectRole(projects, pid, user, 'notebook.write', deps);
	// PATCH advances metadata before publishing source. Read both under its lease.
	const { code, meta, workspace } = await notebooks.workspace.withMutation(
		pid,
		nid,
		{},
		async (lease) => {
			const detail = await loadAuthorizedNotebook(deps, project, nid, user, 'notebook.write');
			const { source, meta } = detail;
			if (source.type !== 'local')
				throw new ConflictError('Browser editing requires a local notebook');
			if (meta.base_image || meta.runtime?.python_version || meta.runtime?.marimo_version)
				throw new ConflictError(
					'Browser editing uses its bundled Python and marimo versions, without a container image',
				);
			await assertNoEditSession(deps.services.sessions, pid, nid);
			if (source.entry_notebook && !source.entry_notebook.endsWith('.py'))
				throw new ConflictError('Browser editing requires a Python notebook');
			const [code, workspace] = await Promise.all([
				notebooks.getNotebookContent(pid, nid, source),
				notebooks.workspace.manifest(pid, nid, detail),
			]);
			await lease.heartbeat();
			return { code, meta, workspace };
		},
	);
	c.header('ETag', etagFor(meta.updated_at));
	c.header('Cache-Control', 'private, no-store');
	return c.json({ success: true, data: { code, title: meta.title, workspace } }, 200);
});

/**
 * Shared handler for the notebook label mutations. Same raise/lower selection
 * as the project flow; removing an override is a lower (it relaxes the
 * effective restriction back to the project labels alone).
 */
async function mutateNotebookSecurityLabels(
	c: Parameters<Parameters<typeof app.openapi>[1]>[0],
	labels: { classification: string; compartments: string[] } | undefined,
) {
	const deps = c.get('deps');
	const user = c.get('user');
	const pid = ProjectId.parse(c.req.param('pid') ?? '');
	const nid = NotebookId.parse(c.req.param('nid') ?? '');
	assertSessionAuthenticated(c, 'change security labels');
	if (labels !== undefined && deps.resourceSecurity === undefined) {
		throw new ValidationError(
			'Security labels require resource security to be configured (MARIMOHUB_AUTHZ_CLASSIFICATION_ORDER); ' +
				'labels without an evaluator would lock the notebook for everyone.',
		);
	}
	const project = await deps.services.projects.getProject(pid);
	const existing = await deps.services.notebooks.getNotebook(pid, nid);
	if (existing.meta.preview || existing.meta.status === 'deleted')
		throw new NotFoundError(`Notebook ${nid} not found`);
	const previous = existing.meta.security_labels;
	const action =
		previous === undefined
			? 'security-labels.raise'
			: labels !== undefined && isMonotonicRestrictionIncrease(previous, labels)
				? 'security-labels.raise'
				: 'security-labels.lower';
	// Carry the existing override: lowering (or clearing) it must be decided
	// against the notebook's current labels, not the project's alone, or a
	// super admin outside the compartment could clear it to gain visibility.
	await assertProjectActionOn(project, user, action, deps, previous ?? null);
	// Same as the project flow: pin the write to the version the decision was
	// made against when the client sent no precondition.
	const meta = await deps.services.notebooks.setSecurityLabels(
		pid,
		nid,
		labels,
		user.id,
		ifMatchToken(c) ?? existing.meta.updated_at,
	);
	c.header('ETag', etagFor(meta.updated_at));
	return c.json({ success: true, data: toPublicNotebookMeta(meta) }, 200);
}

app.openapi(setNotebookSecurityLabels, async (c) =>
	mutateNotebookSecurityLabels(c, c.req.valid('json')),
);

app.openapi(clearNotebookSecurityLabels, async (c) => mutateNotebookSecurityLabels(c, undefined));

app.openapi(updateNotebook, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	const project = await assertProjectRole(projects, pid, user, 'notebook.write', deps);
	const notebook = await loadAuthorizedNotebookMeta(deps, project, nid, user, 'notebook.write');
	const body = c.req.valid('json');
	if (body.is_template !== undefined) {
		await assertProjectActionOn(project, user, 'notebook.manage', deps, notebook.security_labels);
	}
	const base_image = checkBaseImage(deps.sandbox.images, body.base_image);
	const app_base_image = checkBaseImage(deps.sandbox.images, body.app_base_image);
	if (body.scheduling_metadata !== undefined) {
		await assertProjectActionOn(project, user, 'project.update', deps);
		validateSchedulingMetadata(deps.compute, body.scheduling_metadata);
	}
	const compute_profile = checkComputeProfile(deps.sandbox, body.compute_profile);
	const meta = await notebooks.updateNotebook(
		pid,
		nid,
		{
			...body,
			base_image,
			app_base_image,
			compute_profile,
			app_compute_profile: checkComputeProfile(deps.sandbox, body.app_compute_profile, 'app'),
		},
		user.id,
		ifMatchToken(c),
	);
	c.header('ETag', etagFor(meta.updated_at));
	return c.json({ success: true, data: toPublicNotebookMeta(meta) }, 200);
});

app.openapi(deleteNotebook, async (c) => {
	const deps = c.get('deps');
	const { projects } = deps.services;
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	const project = await assertProjectRole(projects, pid, user, 'notebook.write', deps);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'notebook.write');
	await deleteNotebookAndRetire(deps, project, nid, user, ifMatchToken(c));

	return c.json({ success: true }, 200);
});

app.openapi(listVersions, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	const project = await loadVisibleProject(projects, pid, user, deps);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'project.read');
	const all = await notebooks.listVersions(pid, nid);
	const page = paginate(all, c.req.valid('query'), {
		key: (v) => v.saved_at,
		tiebreak: (v) => v.version_id,
	});
	const data = { ...page, items: page.items.map(toPublicVersion) };
	return c.json({ success: true, data }, 200);
});

app.openapi(getVersion, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid, nid, vid } = c.req.valid('param');
	const project = await loadVisibleProject(projects, pid, user, deps);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'project.read');
	const { version, code } = await notebooks.getVersion(pid, nid, vid);
	return c.json({ success: true, data: { version: toPublicVersion(version), code } }, 200);
});

/**
 * Serve an HTML snapshot. The snapshot is user-generated HTML (marimo's export
 * embeds scripts) and must never execute same-origin with the app. CSP
 * `sandbox` forces an opaque origin even when the URL is opened directly,
 * independent of the client's own <iframe sandbox> — two independent
 * containment layers. Authenticated content is never disk-cached (a shared
 * machine must not serve a private notebook's outputs after logout).
 */
function serveHtmlSnapshot(
	c: Context<HonoEnv>,
	snapshot: { versionId: string; capturedAt: string; html: string } | null,
) {
	if (!snapshot) {
		return fail(c, 'NO_HTML_SNAPSHOT', 'No HTML snapshot has been captured yet', 404);
	}
	c.header('Content-Security-Policy', 'sandbox allow-scripts');
	c.header('X-Content-Type-Options', 'nosniff');
	c.header('Cache-Control', 'private, no-store');
	c.header('X-Marimohub-Version-Id', snapshot.versionId);
	c.header('X-Marimohub-Captured-At', snapshot.capturedAt);
	return c.html(snapshot.html, 200);
}

app.openapi(getNotebookHtml, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	// Read-only, gated like reading the notebook's code (viewer visibility).
	const project = await loadVisibleProject(projects, pid, user, deps);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'project.read');
	const snapshot = await notebooks.getLatestHtmlSnapshot(pid, nid);
	return serveHtmlSnapshot(c, snapshot);
});

app.openapi(getVersionHtml, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid, nid, vid } = c.req.valid('param');
	const project = await loadVisibleProject(projects, pid, user, deps);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'project.read');
	const snapshot = await notebooks.getVersionHtmlSnapshot(pid, nid, vid);
	return serveHtmlSnapshot(c, snapshot);
});

app.openapi(restoreVersion, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid, nid, vid } = c.req.valid('param');
	const project = await assertProjectRole(projects, pid, user, 'notebook.write', deps);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'notebook.write');
	const meta = await notebooks.restoreVersion(pid, nid, vid, user.id);
	return c.json({ success: true, data: toPublicNotebookMeta(meta) }, 201);
});

app.openapi(copyNotebook, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	const { destination_project_id: destination, title, from_template } = c.req.valid('json');
	if (!from_template && pid === destination)
		throw new ValidationError('Choose a different destination project');
	const source = await loadVisibleProject(projects, pid, user, deps);
	const detail = await loadAuthorizedNotebook(deps, source, nid, user, 'project.read');
	if (
		from_template &&
		(!detail.meta.is_template || detail.meta.status !== 'active' || source.status !== 'active')
	) {
		throw new ConflictError(
			'This notebook is no longer available as a template. Choose another template.',
		);
	}
	const target = await assertProjectRole(projects, destination, user, 'notebook.write', deps);
	await authorizeNotebookMeta(deps, target, detail.meta, user, 'notebook.write');
	assertDestinationLabels(source, target, detail.meta);
	const data = await idempotentCreate(
		c,
		'POST /projects/{pid}/notebooks/{nid}/copy',
		NotebookMetaResponseSchema.parse,
		async () =>
			toPublicNotebookMeta(await notebooks.copyNotebookCode(detail, destination, title, user.id)),
	);
	return c.json({ success: true, data }, 201);
});

app.openapi(duplicateNotebook, async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	const project = await assertProjectRole(projects, pid, user, 'notebook.write', deps);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'notebook.write');
	const body = c.req.valid('json');
	const data = await idempotentCreate(
		c,
		'POST /projects/{pid}/notebooks/{nid}/duplicate',
		NotebookMetaResponseSchema.parse,
		async () => {
			const meta = await notebooks.duplicateNotebook(pid, nid, user.id, body.title);
			return toPublicNotebookMeta(meta);
		},
	);
	return c.json({ success: true, data }, 201);
});

// GET .../workspace.zip — download the notebook's `workspace/` mirror as a zip.
// A plain Hono route (not `app.openapi`) because the body is binary, not the
// `{success,data}` JSON envelope — keeping it out of the OpenAPI doc avoids
// generating an unusable binary method in the typed client. Auth/CSRF/init
// middleware still apply (it is mounted under `/api`). Read-only, like the other
// notebook GETs, so gated only at `viewer` (visibility) like them.
//
// listWorkspaceFiles bounds the input for zipSync. The async zip() Worker path
// is unreliable in the bundled server image.
app.get('/projects/:pid/notebooks/:nid/workspace.zip', async (c) => {
	const deps = c.get('deps');
	const { notebooks, projects } = deps.services;
	const user = c.get('user');
	const pidRaw = c.req.param('pid');
	const nidRaw = c.req.param('nid');
	if (!ProjectId.is(pidRaw) || !NotebookId.is(nidRaw)) {
		throw new NotFoundError('Notebook not found');
	}
	{
		const project = await loadVisibleProject(projects, pidRaw, user, deps);
		await loadAuthorizedNotebookMeta(deps, project, nidRaw, user, 'project.read');
	}

	const files = await notebooks.listWorkspaceFiles(pidRaw, nidRaw);
	const zipped = zipSync(Object.fromEntries(files.map((f) => [f.path, f.bytes])));

	return new Response(zipped, {
		headers: {
			'content-type': 'application/zip',
			'content-disposition': 'attachment; filename="workspace.zip"',
		},
	});
});

export default app;
