import {
	IntegrationCapabilitiesSchema,
	integrationCapabilities,
} from '../integrations/capabilities';
import { asRecord } from '@marimo-hub/core/validation';
import { utcTimestamp } from '@marimo-hub/core/string-formats';
import { createRoute, z } from '@hono/zod-openapi';
import {
	INTEGRATION_CATEGORIES,
	IntegrationId,
	NotFoundError,
	ProjectId,
	ResourceExhaustedError,
	ValidationError,
	createSlidingWindowBudget,
} from '@marimo-hub/core';
import type {
	AuthenticatedPrincipal,
	IntegrationDetail,
	IntegrationEntry,
	IntegrationTestOptions,
	ObjectBrowseContext,
	ProjectIntegrationsService,
	OrgIntegrationsService,
	QueryReadinessRequest,
	SlidingWindowBudget,
	TestIntegrationRequest,
} from '@marimo-hub/core';
import {
	assertProjectActionOn,
	assertProjectRole,
	assertDeploymentAction,
	commonErrors,
	createApp,
	errorResponses,
	etagFor,
	EtagResponseHeader,
	extensibleResponseEnum,
	IfMatchHeader,
	ifMatchToken,
	jsonBody,
	jsonContent,
	loadVisibleProject,
	ProjectIdParam,
	SuccessResponseSchema,
} from '../shared';
import type { Context } from 'hono';
import type { HonoEnv } from '../context';
import type { ApiDeps } from '../shared';
import {
	DEFAULT_PAGE_SIZE,
	MAX_PAGE_SIZE,
	pageSchema,
	paginate,
	PaginationQuery,
} from '../pagination';
import { appendAudit } from '../log';
import { requireIntegrations } from '../integrations/browse';
import { makeObjectBrowseContext } from '../integrations/objectBrowseContext';
import integrationBrowseApp from './integrationBrowse';

export { clearIntegrationBrowseStateForTests } from './integrationBrowse';

const IntegrationIdSchema = z.string().regex(IntegrationId.regex).refine(IntegrationId.is);
const IntegrationNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

const IidParam = z
	.string()
	.regex(IntegrationId.regex)
	.refine(IntegrationId.is)
	.openapi({ param: { name: 'iid', in: 'path' }, example: 'intg-7h2k9qm4xz7rp3w8' });

const IntegrationIdParam = ProjectIdParam.extend({ iid: IidParam });

const OrgIntegrationIdParam = z.object({ iid: IidParam });

// Per-kind config shapes are dynamic (each kind owns a Zod schema, serialized to
// clients as `KindDescriptor.json_schema`), so the route layer types config as an
// open object and the store validates it against the kind's schema (→ 422).
const ConfigSchema = z.record(z.string(), z.unknown());

const KindDescriptorSchema = z
	.object({
		kind: z.string().min(1).openapi({ example: 'postgres' }),
		title: z.string(),
		description: z.string(),
		category: z.enum(INTEGRATION_CATEGORIES),
		brand: z.object({
			icon: z.string().min(1).optional().openapi({ example: 'postgresql' }),
			color: z
				.string()
				.regex(/^#[0-9A-Fa-f]{6}$/)
				.openapi({ example: '#4169E1' }),
		}),
		schema_version: z.number().int().positive(),
		json_schema: z.record(z.string(), z.unknown()),
		ui_hints: z.record(
			z.string(),
			z.object({
				widget: z
					.enum(['text', 'password', 'textarea', 'select', 'toggle', 'number', 'kv-pairs'])
					.optional(),
				placeholder: z.string().optional(),
				file_accept: z.array(z.string()).optional(),
				code_language: z.enum(['json', 'toml']).optional(),
				code_schema: z.enum(['opencode', 'claude-settings']).optional(),
				group: z.string().optional(),
				order: z.number().optional(),
				advanced: z.boolean().optional(),
				docs_url: z.string().optional(),
			}),
		),
		supports_test: z.boolean(),
		supports_browse: z.boolean(),
		supports_sql: z
			.boolean()
			.describe('The deployment has a query engine for this kind.')
			.optional(),
		data_support: z
			.object({
				notebook: z.boolean(),
				personal_sign_in: z.boolean(),
				tables: z.boolean(),
				table_preview: z.boolean(),
				objects: z.boolean(),
				sql: z.boolean(),
			})
			.describe('Kind support before deployment, project, actor and connection checks.')
			.optional(),
		browse_surfaces: z.array(extensibleResponseEnum(['tables', 'objects'], 'tables')),
		secret_sources: z.object({
			inline: z.boolean(),
			references: z.array(
				z.object({
					backend: z.string().min(1).openapi({ example: 'aws-sm' }),
					title: z.string().min(1).openapi({ example: 'AWS Secrets Manager' }),
					locator_placeholder: z.string().min(1),
					locator_help: z.string().min(1),
					docs_url: z.url().optional(),
				}),
			),
		}),
		/** Informational package requirements for the rendered sandbox contract. */
		requirements: z.array(z.string()),
		/** Present when a second enabled instance in the same group can fail notebook startup. */
		shared_environment: z
			.object({
				group: z.string().min(1).openapi({ example: 'google' }),
				title: z.string().min(1).openapi({ example: 'Google Cloud' }),
				variables: z.string().min(1),
			})
			.optional(),
	})
	.openapi('IntegrationKind');

const IntegrationEntrySchema = z
	.object({
		id: IntegrationIdSchema,
		kind: z.string().min(1),
		name: IntegrationNameSchema,
		enabled: z.boolean(),
		current_version: z.number().int().positive(),
		created_by: z.string().min(1),
		created_at: utcTimestamp(),
		updated_at: utcTimestamp(),
		scope: z.enum(['project', 'org']),
		/** Org entries in a project listing: a same-name project integration overrides this one. */
		shadowed: z.boolean().optional(),
		/** The config's non-secret `ambient_env` switch, for kinds that have one. */
		ambient_env: z.boolean().optional(),
		capabilities: IntegrationCapabilitiesSchema.optional(),
	})
	.openapi('IntegrationEntry');

// `config` never contains plaintext or ciphertext. Inline values are redacted;
// external references retain their backend and locator metadata.
const IntegrationDetailSchema = IntegrationEntrySchema.extend({
	config: ConfigSchema,
	change_note: z.string().optional(),
}).openapi('IntegrationDetail');

const AgentSkillsSchema = z
	.array(
		z.object({
			name: z.string(),
			content: z.string(),
			files: z.array(z.object({ path: z.string(), base64: z.string() })).optional(),
		}),
	)
	.optional();

const VersionQuery = PaginationQuery.extend({
	include_skills: z.literal('true').optional().openapi({
		description:
			'Include Agent context skill snapshots (managers only, up to four versions per page).',
	}),
});

function versionPage(query: z.infer<typeof VersionQuery>) {
	const includeSkills = query.include_skills === 'true';
	return {
		limit: Math.min(query.limit ?? DEFAULT_PAGE_SIZE, includeSkills ? 4 : MAX_PAGE_SIZE),
		cursor: query.cursor,
		includeSkills,
	};
}

const IntegrationVersionSchema = z
	.object({
		version: z.number().int().positive(),
		kind_schema_version: z.number().int().positive(),
		skills: AgentSkillsSchema.openapi({
			description:
				'An empty array means no skills. Omitted if the snapshot is unavailable or was not requested.',
		}),
		created_by: z.string().min(1),
		created_at: utcTimestamp(),
		change_note: z.string().optional(),
	})
	.openapi('IntegrationVersion');

const TestResultSchema = z
	.object({
		ok: z.boolean(),
		latency_ms: z.number().nonnegative().optional(),
		/** User-safe probe details; never secret material. */
		details: z.string().optional(),
	})
	.openapi('IntegrationTestResult');

export const CreateIntegrationBody = z
	.object({
		kind: z.string().min(1),
		name: IntegrationNameSchema.openapi({ example: 'prod' }),
		config: ConfigSchema,
		change_note: z.string().max(500).optional(),
	})
	.strict();

const UpdateIntegrationBody = z
	.object({
		name: IntegrationNameSchema.optional(),
		enabled: z.boolean().optional(),
		/** When present, appends a config version and preserves untouched secrets. */
		config: ConfigSchema.optional(),
		change_note: z.string().max(500).optional(),
	})
	.refine(
		(body) => body.name !== undefined || body.enabled !== undefined || body.config !== undefined,
		'At least one of name, enabled, or config is required.',
	)
	// A note without a config would be silently dropped (notes ride version records).
	.refine(
		(body) => body.change_note === undefined || body.config !== undefined,
		'change_note requires config.',
	)
	.strict();

const TestIntegrationBody = z
	.discriminatedUnion('source', [
		z
			.object({
				source: z.literal('draft'),
				kind: z.string().min(1),
				config: ConfigSchema,
				id: IntegrationIdSchema.optional(),
			})
			.strict(),
		z.object({ source: z.literal('stored'), id: IntegrationIdSchema }).strict(),
	])
	.openapi('IntegrationTestRequest', {
		description:
			'Drafts that retain stored secrets must send the opened integration ETag in If-Match.',
	});

const QueryReadinessBody = z
	.object({ kind: z.string().min(1), config: ConfigSchema })
	.strict()
	.openapi('IntegrationQueryReadinessRequest');

const QueryReadinessCheckSchema = z
	.object({
		id: z.string().min(1),
		label: z.string().min(1),
		ready: z.boolean(),
		field: z.string(),
		reason: z.string().min(1),
	})
	.openapi('IntegrationQueryReadinessCheck');

const CopyIntegrationBody = z
	.object({
		source_project_id: z
			.string()
			.regex(ProjectId.regex)
			.refine(ProjectId.is)
			.openapi({ example: 'proj-7h2k9qm4xz7rp3w8' }),
		source_integration_id: z
			.string()
			.regex(IntegrationId.regex)
			.refine(IntegrationId.is)
			.openapi({ example: 'intg-7h2k9qm4xz7rp3w8' }),
		/** Name for the copy; defaults to the source instance's name. */
		name: IntegrationNameSchema.optional(),
	})
	.strict()
	.openapi('IntegrationCopyRequest');

const listKinds = createRoute({
	method: 'get',
	path: '/integrations/kinds',
	operationId: 'integrations.kinds.list',
	tags: ['Integrations'],
	summary: 'List available integration kinds (schemas drive the config forms)',
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: z.array(KindDescriptorSchema) }),
			'Registered integration kinds',
		),
		...commonErrors(),
	},
});

const listIntegrations = createRoute({
	method: 'get',
	path: '/projects/{pid}/integrations',
	operationId: 'integrations.project.list',
	tags: ['Integrations'],
	summary: "List a project's integrations",
	request: { params: ProjectIdParam, query: PaginationQuery },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: pageSchema(IntegrationEntrySchema, 'IntegrationPage'),
			}),
			'Integration instances (no config)',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404),
	},
});

const createIntegration = createRoute({
	method: 'post',
	path: '/projects/{pid}/integrations',
	operationId: 'integrations.project.create',
	tags: ['Integrations'],
	summary: 'Create an integration (manager only)',
	request: { params: ProjectIdParam, body: jsonBody(CreateIntegrationBody) },
	responses: {
		201: jsonContent(
			z.object({ success: z.literal(true), data: IntegrationDetailSchema }),
			'Integration created (config redacted)',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404),
	},
});

const getIntegration = createRoute({
	method: 'get',
	path: '/projects/{pid}/integrations/{iid}',
	operationId: 'integrations.project.get',
	tags: ['Integrations'],
	summary: 'Get an integration with its redacted config',
	request: { params: IntegrationIdParam },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: IntegrationDetailSchema }),
			'Integration detail (config redacted)',
			EtagResponseHeader,
		),
		...commonErrors(),
		...errorResponses(403, 404),
	},
});

const InheritedSettingsSchema = z.discriminatedUnion('kind', [
	z.object({
		kind: z.literal('agent_context'),
		instructions: z.string().optional(),
		skills: AgentSkillsSchema,
	}),
	z.object({
		kind: z.literal('mcp_server'),
		allowed_tools: z.array(z.object({ name: z.string() })).optional(),
		send_user_identity: z.boolean().optional(),
	}),
]);

const getInheritedSettings = createRoute({
	method: 'get',
	path: '/projects/{pid}/integrations/{iid}/inherited-settings',
	operationId: 'integrations.project.inherited-settings',
	tags: ['Integrations'],
	summary: 'Read active inherited agent settings (project manager only)',
	request: { params: IntegrationIdParam },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: InheritedSettingsSchema }),
			'Inherited settings',
		),
		...commonErrors(),
		...errorResponses(403, 404),
	},
});

const updateIntegration = createRoute({
	method: 'patch',
	path: '/projects/{pid}/integrations/{iid}',
	operationId: 'integrations.project.update',
	tags: ['Integrations'],
	summary: 'Update an integration (manager only); a config change appends a version',
	request: {
		params: IntegrationIdParam,
		headers: IfMatchHeader,
		body: jsonBody(UpdateIntegrationBody),
	},
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: IntegrationDetailSchema }),
			'Integration updated (config redacted)',
			EtagResponseHeader,
		),
		...commonErrors(),
		...errorResponses(403, 404, 412),
	},
});

const deleteIntegration = createRoute({
	method: 'delete',
	path: '/projects/{pid}/integrations/{iid}',
	operationId: 'integrations.project.delete',
	tags: ['Integrations'],
	summary: 'Delete an integration and its version history (manager only)',
	request: { params: IntegrationIdParam, headers: IfMatchHeader },
	responses: {
		200: jsonContent(SuccessResponseSchema, 'Integration deleted'),
		...commonErrors(),
		...errorResponses(403, 404, 412),
	},
});

const listIntegrationVersions = createRoute({
	method: 'get',
	path: '/projects/{pid}/integrations/{iid}/versions',
	operationId: 'integrations.project.versions',
	tags: ['Integrations'],
	summary: "List an integration's config versions (metadata by default)",
	request: { params: IntegrationIdParam, query: VersionQuery },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: pageSchema(IntegrationVersionSchema, 'IntegrationVersionPage'),
			}),
			'Version history, newest first',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404),
	},
});

const copyIntegration = createRoute({
	method: 'post',
	path: '/projects/{pid}/integrations/copy',
	operationId: 'integrations.project.copy',
	tags: ['Integrations'],
	summary: 'Copy an integration from another project (manager of both projects)',
	request: { params: ProjectIdParam, body: jsonBody(CopyIntegrationBody) },
	responses: {
		201: jsonContent(
			z.object({ success: z.literal(true), data: IntegrationDetailSchema }),
			'Integration copied (inline secrets re-encrypted; external references preserved)',
		),
		...commonErrors(),
		...errorResponses(403, 404),
	},
});

const testIntegration = createRoute({
	method: 'post',
	path: '/projects/{pid}/integrations/test',
	operationId: 'integrations.project.test',
	tags: ['Integrations'],
	summary: 'Probe connectivity for an unsaved config or a stored instance (manager only)',
	request: { params: ProjectIdParam, headers: IfMatchHeader, body: jsonBody(TestIntegrationBody) },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: TestResultSchema }),
			'Probe outcome (never secret material)',
		),
		...commonErrors(),
		...errorResponses(403, 404, 412, 429),
	},
});

const queryReadiness = createRoute({
	method: 'post',
	path: '/projects/{pid}/integrations/query-readiness',
	operationId: 'integrations.project.query-readiness',
	tags: ['Integrations'],
	summary: 'Evaluate SQL readiness for an unsaved integration config (manager only)',
	request: { params: ProjectIdParam, body: jsonBody(QueryReadinessBody) },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: z.array(QueryReadinessCheckSchema) }),
			'All SQL readiness checks',
		),
		...commonErrors(),
		...errorResponses(403, 404),
	},
});

// Org integrations render into every project's sessions, so management requires
// the deployment action org-integration.manage; project roles are insufficient.
const listOrgIntegrations = createRoute({
	method: 'get',
	path: '/org/integrations',
	operationId: 'integrations.org.list',
	tags: ['Integrations'],
	summary: 'List org-wide integrations (requires org-integration.manage)',
	request: { query: PaginationQuery },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: pageSchema(IntegrationEntrySchema, 'IntegrationPage'),
			}),
			'Org integration instances (no config)',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404),
	},
});

const createOrgIntegration = createRoute({
	method: 'post',
	path: '/org/integrations',
	operationId: 'integrations.org.create',
	tags: ['Integrations'],
	summary: 'Create an org-wide integration (requires org-integration.manage)',
	request: { body: jsonBody(CreateIntegrationBody) },
	responses: {
		201: jsonContent(
			z.object({ success: z.literal(true), data: IntegrationDetailSchema }),
			'Integration created (config redacted)',
		),
		...commonErrors(),
		...errorResponses(403, 404),
	},
});

const getOrgIntegration = createRoute({
	method: 'get',
	path: '/org/integrations/{iid}',
	operationId: 'integrations.org.get',
	tags: ['Integrations'],
	summary: 'Get an org-wide integration with its redacted config (requires org-integration.manage)',
	request: { params: OrgIntegrationIdParam },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: IntegrationDetailSchema }),
			'Integration detail (config redacted)',
			EtagResponseHeader,
		),
		...commonErrors(),
		...errorResponses(403, 404),
	},
});

const updateOrgIntegration = createRoute({
	method: 'patch',
	path: '/org/integrations/{iid}',
	operationId: 'integrations.org.update',
	tags: ['Integrations'],
	summary: 'Update an org-wide integration (requires org-integration.manage)',
	request: {
		params: OrgIntegrationIdParam,
		headers: IfMatchHeader,
		body: jsonBody(UpdateIntegrationBody),
	},
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: IntegrationDetailSchema }),
			'Integration updated (config redacted)',
			EtagResponseHeader,
		),
		...commonErrors(),
		...errorResponses(403, 404, 412),
	},
});

const deleteOrgIntegration = createRoute({
	method: 'delete',
	path: '/org/integrations/{iid}',
	operationId: 'integrations.org.delete',
	tags: ['Integrations'],
	summary:
		'Delete an org-wide integration and its version history (requires org-integration.manage)',
	request: { params: OrgIntegrationIdParam, headers: IfMatchHeader },
	responses: {
		200: jsonContent(SuccessResponseSchema, 'Integration deleted'),
		...commonErrors(),
		...errorResponses(403, 404, 412),
	},
});

const listOrgIntegrationVersions = createRoute({
	method: 'get',
	path: '/org/integrations/{iid}/versions',
	operationId: 'integrations.org.versions',
	tags: ['Integrations'],
	summary: "List an org-wide integration's config versions (requires org-integration.manage)",
	request: { params: OrgIntegrationIdParam, query: VersionQuery },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: pageSchema(IntegrationVersionSchema, 'IntegrationVersionPage'),
			}),
			'Version history, newest first',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404),
	},
});

const testOrgIntegration = createRoute({
	method: 'post',
	path: '/org/integrations/test',
	operationId: 'integrations.org.test',
	tags: ['Integrations'],
	summary:
		'Probe connectivity for an unsaved or stored org config (requires org-integration.manage)',
	request: { headers: IfMatchHeader, body: jsonBody(TestIntegrationBody) },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: TestResultSchema }),
			'Probe outcome (never secret material)',
		),
		...commonErrors(),
		...errorResponses(403, 404, 412, 429),
	},
});

const queryOrgReadiness = createRoute({
	method: 'post',
	path: '/org/integrations/query-readiness',
	operationId: 'integrations.org.query-readiness',
	tags: ['Integrations'],
	summary: 'Evaluate SQL readiness for an unsaved org config (requires org-integration.manage)',
	request: { body: jsonBody(QueryReadinessBody) },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: z.array(QueryReadinessCheckSchema) }),
			'All SQL readiness checks',
		),
		...commonErrors(),
		...errorResponses(403, 404),
	},
});

function requireOrgIntegrations(deps: ApiDeps): OrgIntegrationsService {
	if (!deps.orgIntegrations) {
		throw new NotFoundError('Integrations are not enabled on this deployment');
	}
	return deps.orgIntegrations;
}

export async function listProjectIntegrations(
	deps: ApiDeps,
	user: AuthenticatedPrincipal,
	pid: ProjectId,
	query: { limit?: number; cursor?: string },
	options: Parameters<ProjectIntegrationsService['list']>[1],
) {
	const integrations = requireIntegrations(deps);
	const project = await assertProjectRole(
		deps.services.projects,
		pid,
		user,
		'integration.read',
		deps,
	);
	const page = paginate(await integrations.list(pid, options), query, {
		key: (entry) => entry.updated_at,
		tiebreak: (entry) => entry.id,
	});
	const capabilities = await integrationCapabilities(deps, project, user, integrations);
	return {
		...page,
		items: page.items.map((entry) => ({
			...entryResponse(entry),
			capabilities: capabilities(entry),
		})),
	};
}

function entryResponse(e: IntegrationEntry) {
	return {
		id: e.id,
		kind: e.kind,
		name: e.name,
		enabled: e.enabled,
		current_version: e.current_version,
		created_by: e.created_by,
		created_at: e.created_at,
		updated_at: e.updated_at,
		scope: e.scope,
		...(e.shadowed !== undefined ? { shadowed: e.shadowed } : {}),
		...(e.ambient_env !== undefined ? { ambient_env: e.ambient_env } : {}),
	};
}

function detailResponse(d: IntegrationDetail) {
	return {
		...entryResponse(d),
		config: d.config,
		...(d.change_note ? { change_note: d.change_note } : {}),
	};
}

const ReconcileInput = z
	.object({
		change_note: z.string().max(500).optional(),
		kind: z.string().min(1),
		name: IntegrationNameSchema,
		config: ConfigSchema,
		enabled: z.boolean().optional(),
		mode: z.enum(['insert', 'ensure', 'upsert']).optional(),
		allowOrgOverride: z.boolean().optional(),
		allow_org_override: z
			.boolean()
			.optional()
			.openapi({ description: 'Alias of `allowOrgOverride`. Values must match if both are set.' }),
	})
	.strict();
type ReconcileBody = z.infer<typeof ReconcileInput>;
function reconcileInput({ allow_org_override, ...input }: ReconcileBody) {
	if (
		allow_org_override !== undefined &&
		input.allowOrgOverride !== undefined &&
		allow_org_override !== input.allowOrgOverride
	)
		throw new ValidationError('allow_org_override and allowOrgOverride must match.');
	return { ...input, allowOrgOverride: input.allowOrgOverride ?? allow_org_override };
}
const ReconcilePrecondition = z.discriminatedUnion('state', [
	z.object({ state: z.literal('absent') }).strict(),
	z
		.object({ state: z.literal('existing'), id: IntegrationIdSchema, revision: utcTimestamp() })
		.strict(),
]);
const ReconcilePlan = z.object({
	name: z.string(),
	kind: z.string(),
	action: z.enum(['create', 'update', 'unchanged']),
	changed_paths: z.array(z.string()),
	precondition: ReconcilePrecondition,
	org_override: z.boolean(),
});
const ReconcileResult = z.object({
	name: z.string(),
	kind: z.string(),
	id: IntegrationIdSchema,
	action: z.enum(['created', 'updated', 'unchanged']),
	current_version: z.number().int(),
	config_changed: z.boolean(),
});
const planReconciliation = createRoute({
	method: 'post',
	path: '/projects/{pid}/integrations/reconcile/plan',
	operationId: 'integrations.reconcile.plan',
	tags: ['Integrations'],
	summary: 'Preview an integration declaration without writing configuration',
	description:
		'Compares one declaration with the project integration of the same name and writes nothing. ' +
		'The returned `precondition` is `absent` when no project integration has the name, or ' +
		'`existing` with its `id` and a `revision` equal to its `updated_at`. Pass it unchanged to ' +
		'apply. Shares a per-user request budget with apply; 429 responses carry `Retry-After`.',
	request: { params: ProjectIdParam, body: jsonBody(ReconcileInput) },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: ReconcilePlan }),
			'Integration plan',
		),
		...commonErrors(),
		...errorResponses(403, 404, 409),
	},
});
const applyReconciliation = createRoute({
	method: 'post',
	path: '/projects/{pid}/integrations/reconcile/apply',
	operationId: 'integrations.reconcile.apply',
	tags: ['Integrations'],
	summary: 'Apply an integration declaration with a required state precondition',
	description:
		'Creates or updates one project integration only if its current state matches `expected`, ' +
		'the precondition returned by plan. `absent` requires that no project integration has the ' +
		'name; `existing` requires the same `id` and an `updated_at` equal to `revision`. A mismatch ' +
		'returns 412 without a write: create and review a new plan. Apply never deletes ' +
		'integrations, and integrations omitted from a batch stay unchanged.',
	request: {
		params: ProjectIdParam,
		body: jsonBody(z.object({ desired: ReconcileInput, expected: ReconcilePrecondition }).strict()),
	},
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: ReconcileResult }),
			'Integration outcome',
		),
		...commonErrors(),
		...errorResponses(403, 404, 409, 412),
	},
});

const app = createApp();

app.openapi(planReconciliation, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid } = c.req.valid('param');
	await assertProjectRole(deps.services.projects, pid, user, 'integration.manage', deps);
	assertReconcileBudget(user.id);
	const data = await requireIntegrations(deps).planReconciliation(
		pid,
		reconcileInput(c.req.valid('json')),
	);
	return c.json({ success: true as const, data }, 200);
});

app.openapi(applyReconciliation, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid } = c.req.valid('param');
	await assertProjectRole(deps.services.projects, pid, user, 'integration.manage', deps);
	assertReconcileBudget(user.id);
	const { desired, expected } = c.req.valid('json');
	const data = await requireIntegrations(deps).applyReconciliation(
		pid,
		reconcileInput(desired),
		expected,
		user.id,
	);
	if (data.action !== 'unchanged') {
		const event = data.action === 'created' ? 'integration.create' : 'integration.update';
		await appendAudit(
			deps,
			{ requestId: c.get('requestId'), method: c.req.method, path: c.req.path, userId: user.id },
			event,
			() =>
				deps.services.events.append({
					event,
					actor: user.id,
					project_id: pid,
					integration_scope: 'project',
					integration_id: data.id,
					integration_kind: data.kind,
					integration_name: data.name,
					...(event === 'integration.update'
						? { config_changed: data.config_changed, current_version: data.current_version }
						: {}),
				}),
		);
	}
	return c.json({ success: true as const, data }, 200);
});

app.openapi(listKinds, (c) => {
	const integrations = requireIntegrations(c.get('deps'));
	return c.json({ success: true as const, data: integrations.listKinds() }, 200);
});

app.openapi(listIntegrations, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid } = c.req.valid('param');
	const query = c.req.valid('query');
	const data = await listProjectIntegrations(deps, user, pid, query, { signal: c.req.raw.signal });
	return c.json({ success: true, data }, 200);
});

app.openapi(createIntegration, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid } = c.req.valid('param');
	requireIntegrations(deps);
	await assertProjectRole(deps.services.projects, pid, user, 'integration.manage', deps);
	const body = c.req.valid('json');
	const detail = await createProjectIntegration(c, pid, body);
	return c.json({ success: true, data: detailResponse(detail) }, 201);
});

export async function createProjectIntegration(
	c: Context<HonoEnv>,
	pid: ProjectId,
	body: z.infer<typeof CreateIntegrationBody>,
	beforePublish?: (id: IntegrationId) => Promise<void>,
) {
	const deps = c.get('deps');
	const user = c.get('user');
	const integrations = requireIntegrations(deps);
	await checkDeploymentSkillNames(deps, body.config, () => body);
	const detail = await integrations.create(pid, body, user.id, beforePublish);
	// Audit trail (kind/name only — never config). Best-effort; never fail the write.
	await appendAudit(
		deps,
		{ requestId: c.get('requestId'), method: c.req.method, path: c.req.path, userId: user.id },
		'integration.create',
		() =>
			deps.services.events.append({
				event: 'integration.create',
				actor: user.id,
				project_id: pid,
				integration_scope: 'project',
				integration_id: detail.id,
				integration_kind: detail.kind,
				integration_name: detail.name,
			}),
	);
	return detail;
}

app.openapi(getIntegration, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, iid } = c.req.valid('param');
	const integrations = requireIntegrations(deps);
	await assertProjectRole(deps.services.projects, pid, user, 'integration.read', deps);
	const detail = await integrations.get(pid, iid);
	c.header('ETag', etagFor(detail.updated_at));
	return c.json({ success: true, data: detailResponse(detail) }, 200);
});

app.openapi(getInheritedSettings, async (c) => {
	const deps = c.get('deps');
	const { pid, iid } = c.req.valid('param');
	await assertProjectRole(deps.services.projects, pid, c.get('user'), 'integration.manage', deps);
	const detail = await requireIntegrations(deps).getInheritedAgentDetail(pid, iid);
	const data = InheritedSettingsSchema.parse({ ...detail.config, kind: detail.kind });
	return c.json({ success: true, data }, 200);
});

async function checkDeploymentSkillNames(
	deps: ApiDeps,
	config: Record<string, unknown> | undefined,
	load: () => Pick<IntegrationDetail, 'kind'> | Promise<IntegrationDetail>,
) {
	const deployed = deps.deploymentSkills;
	if (!deployed || deployed.length === 0 || !config?.skills) return;
	const skills = AgentSkillsSchema.safeParse(config.skills);
	const conflict = skills.data?.find(({ name }) => deployed.some((skill) => skill.name === name));
	// Custom integrations may also have a skills field. Only read the kind on a name match.
	if (conflict && (await load()).kind === 'agent_context') {
		throw new ValidationError(
			`The deployment already provides skill “${conflict.name}”. Use a different skill name.`,
		);
	}
}

app.openapi(updateIntegration, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, iid } = c.req.valid('param');
	const integrations = requireIntegrations(deps);
	await assertProjectRole(deps.services.projects, pid, user, 'integration.manage', deps);
	const body = c.req.valid('json');
	await checkDeploymentSkillNames(deps, body.config, () => integrations.get(pid, iid));
	const detail = await integrations.update(pid, iid, body, user.id, ifMatchToken(c));
	c.header('ETag', etagFor(detail.updated_at));
	await appendAudit(
		deps,
		{ requestId: c.get('requestId'), method: c.req.method, path: c.req.path, userId: user.id },
		'integration.update',
		() =>
			deps.services.events.append({
				event: 'integration.update',
				actor: user.id,
				project_id: pid,
				integration_scope: 'project',
				integration_id: iid,
				integration_kind: detail.kind,
				integration_name: detail.name,
				config_changed: body.config !== undefined,
				current_version: detail.current_version,
			}),
	);
	return c.json({ success: true, data: detailResponse(detail) }, 200);
});

app.openapi(deleteIntegration, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, iid } = c.req.valid('param');
	const integrations = requireIntegrations(deps);
	await assertProjectRole(deps.services.projects, pid, user, 'integration.manage', deps);
	// A no-op delete (already gone, or an id from the org tier) still succeeds
	// but must not fabricate an audit-trail deletion.
	const deleted = await integrations.delete(pid, iid, ifMatchToken(c));
	if (deleted) {
		await appendAudit(
			deps,
			{ requestId: c.get('requestId'), method: c.req.method, path: c.req.path, userId: user.id },
			'integration.delete',
			() =>
				deps.services.events.append({
					event: 'integration.delete',
					actor: user.id,
					project_id: pid,
					integration_scope: 'project',
					integration_id: iid,
				}),
		);
	}
	return c.json({ success: true }, 200);
});

app.openapi(listIntegrationVersions, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, iid } = c.req.valid('param');
	const query = c.req.valid('query');
	const integrations = requireIntegrations(deps);
	await assertProjectRole(
		deps.services.projects,
		pid,
		user,
		query.include_skills ? 'integration.manage' : 'integration.read',
		deps,
	);
	const page = await integrations.listVersions(pid, iid, versionPage(query));
	return c.json({ success: true, data: page }, 200);
});

// The probe is a server-side request forger by construction, so beside the
// probe's own global cap, each USER gets a sliding-window budget — one manager
// cannot starve every other tenant on the replica.
const BUDGET_WINDOW_MS = 60_000;

function createUserBudget(limit: number): SlidingWindowBudget<string> {
	return createSlidingWindowBudget({ limit, windowMs: BUDGET_WINDOW_MS });
}

function assertBudget(budget: SlidingWindowBudget<string>, userId: string, message: string): void {
	if (!budget.consume(userId)) throw new ResourceExhaustedError(message);
}

const testBudget = createUserBudget(10);
function startConnectionTest(
	userId: string,
	signal: AbortSignal,
	expectedVersion: string | undefined,
): IntegrationTestOptions {
	const charge = () =>
		assertBudget(testBudget, userId, 'Too many connection tests — try again in a minute.');
	charge();
	return { signal, expectedVersion, chargeAdditionalRequest: charge };
}

export function trackedTestBudgets(): number {
	return testBudget.tracked();
}

const reconcileBudget = createUserBudget(120);
function assertReconcileBudget(userId: string): void {
	assertBudget(
		reconcileBudget,
		userId,
		'Too many integration plan or apply requests. Try again in a minute.',
	);
}

app.openapi(copyIntegration, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid } = c.req.valid('param');
	const integrations = requireIntegrations(deps);
	const body = c.req.valid('json');
	// The copy moves decrypted secret material across the project boundary, so
	// the caller must hold manager on BOTH sides (a super admin is admin
	// everywhere). Destination first: its 404/403 must not confirm the source.
	await assertProjectRole(deps.services.projects, pid, user, 'integration.manage', deps);
	// Visibility before role for the SOURCE: any destination manager can probe an
	// arbitrary id here, so a project the caller cannot see answers the same 404
	// as one that does not exist; 403 is reserved for projects they can see.
	const source = await loadVisibleProject(
		deps.services.projects,
		body.source_project_id,
		user,
		deps,
	);
	await assertProjectActionOn(source, user, 'integration.manage', deps);
	const detail = await integrations.copy(
		body.source_project_id,
		body.source_integration_id,
		pid,
		{ name: body.name },
		user.id,
	);
	await appendAudit(
		deps,
		{ requestId: c.get('requestId'), method: c.req.method, path: c.req.path, userId: user.id },
		'integration.copy',
		() =>
			deps.services.events.append({
				event: 'integration.copy',
				actor: user.id,
				project_id: pid,
				integration_scope: 'project',
				integration_id: detail.id,
				integration_kind: detail.kind,
				integration_name: detail.name,
				source_project_id: body.source_project_id,
				source_integration_id: body.source_integration_id,
			}),
	);
	return c.json({ success: true, data: detailResponse(detail) }, 201);
});

app.openapi(testIntegration, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid } = c.req.valid('param');
	const integrations = requireIntegrations(deps);
	const project = await assertProjectRole(
		deps.services.projects,
		pid,
		user,
		'integration.manage',
		deps,
	);
	const options = startConnectionTest(user.id, c.req.raw.signal, ifMatchToken(c));
	const body: TestIntegrationRequest = c.req.valid('json');
	const objectContext = await objectTestContext(
		integrations.listKinds(),
		body,
		(id) => integrations.get(pid, id),
		() => makeObjectBrowseContext(deps, project, user, c.req.raw.signal),
	);
	return c.json(
		{
			success: true,
			data: await integrations.test(pid, body, objectContext, options),
		},
		200,
	);
});

app.openapi(queryReadiness, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid } = c.req.valid('param');
	const integrations = requireIntegrations(deps);
	await assertProjectRole(deps.services.projects, pid, user, 'integration.manage', deps);
	const body: QueryReadinessRequest = c.req.valid('json');
	return c.json({ success: true, data: integrations.queryReadiness(body) }, 200);
});

app.route('/', integrationBrowseApp);

app.openapi(listOrgIntegrations, async (c) => {
	const deps = c.get('deps');
	const integrations = requireOrgIntegrations(deps);
	await assertDeploymentAction(
		c.get('user'),
		'org-integration.manage',
		deps,
		'Requires org-integration.manage',
	);
	const query = c.req.valid('query');
	const data = paginate((await integrations.list()).map(entryResponse), query, {
		key: (entry) => entry.updated_at,
		tiebreak: (entry) => entry.id,
	});
	return c.json({ success: true, data }, 200);
});

app.openapi(createOrgIntegration, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const integrations = requireOrgIntegrations(deps);
	await assertDeploymentAction(
		user,
		'org-integration.manage',
		deps,
		'Requires org-integration.manage',
	);
	const body = c.req.valid('json');
	await checkDeploymentSkillNames(deps, body.config, () => body);
	const detail = await integrations.create(body, user.id);
	await appendAudit(
		deps,
		{ requestId: c.get('requestId'), method: c.req.method, path: c.req.path, userId: user.id },
		'integration.create',
		() =>
			deps.services.events.append({
				event: 'integration.create',
				actor: user.id,
				integration_scope: 'org',
				integration_id: detail.id,
				integration_kind: detail.kind,
				integration_name: detail.name,
			}),
	);
	return c.json({ success: true, data: detailResponse(detail) }, 201);
});

app.openapi(getOrgIntegration, async (c) => {
	const deps = c.get('deps');
	const { iid } = c.req.valid('param');
	const integrations = requireOrgIntegrations(deps);
	await assertDeploymentAction(
		c.get('user'),
		'org-integration.manage',
		deps,
		'Requires org-integration.manage',
	);
	const detail = await integrations.get(iid);
	c.header('ETag', etagFor(detail.updated_at));
	return c.json({ success: true, data: detailResponse(detail) }, 200);
});

app.openapi(updateOrgIntegration, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { iid } = c.req.valid('param');
	const integrations = requireOrgIntegrations(deps);
	await assertDeploymentAction(
		user,
		'org-integration.manage',
		deps,
		'Requires org-integration.manage',
	);
	const body = c.req.valid('json');
	await checkDeploymentSkillNames(deps, body.config, () => integrations.get(iid));
	const detail = await integrations.update(iid, body, user.id, ifMatchToken(c));
	c.header('ETag', etagFor(detail.updated_at));
	await appendAudit(
		deps,
		{ requestId: c.get('requestId'), method: c.req.method, path: c.req.path, userId: user.id },
		'integration.update',
		() =>
			deps.services.events.append({
				event: 'integration.update',
				actor: user.id,
				integration_scope: 'org',
				integration_id: iid,
				integration_kind: detail.kind,
				integration_name: detail.name,
				config_changed: body.config !== undefined,
				current_version: detail.current_version,
			}),
	);
	return c.json({ success: true, data: detailResponse(detail) }, 200);
});

app.openapi(deleteOrgIntegration, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { iid } = c.req.valid('param');
	const integrations = requireOrgIntegrations(deps);
	await assertDeploymentAction(
		user,
		'org-integration.manage',
		deps,
		'Requires org-integration.manage',
	);
	const deleted = await integrations.delete(iid, ifMatchToken(c));
	if (deleted) {
		await appendAudit(
			deps,
			{ requestId: c.get('requestId'), method: c.req.method, path: c.req.path, userId: user.id },
			'integration.delete',
			() =>
				deps.services.events.append({
					event: 'integration.delete',
					actor: user.id,
					integration_scope: 'org',
					integration_id: iid,
				}),
		);
	}
	return c.json({ success: true }, 200);
});

app.openapi(listOrgIntegrationVersions, async (c) => {
	const deps = c.get('deps');
	const { iid } = c.req.valid('param');
	const query = c.req.valid('query');
	const integrations = requireOrgIntegrations(deps);
	await assertDeploymentAction(
		c.get('user'),
		'org-integration.manage',
		deps,
		'Requires org-integration.manage',
	);
	const page = await integrations.listVersions(iid, versionPage(query));
	return c.json({ success: true, data: page }, 200);
});

app.openapi(testOrgIntegration, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const integrations = requireOrgIntegrations(deps);
	await assertDeploymentAction(
		user,
		'org-integration.manage',
		deps,
		'Requires org-integration.manage',
	);
	const options = startConnectionTest(user.id, c.req.raw.signal, ifMatchToken(c));
	const body: TestIntegrationRequest = c.req.valid('json');
	const objectContext = await objectTestContext(
		integrations.listKinds(),
		body,
		(id) => integrations.get(id),
		() =>
			Promise.resolve({
				user_id: user.id,
				user_email: user.email,
				allow_server_ambient: {
					s3: deps.dataBrowser?.objectBrowser?.allowServerAmbientCredentials ?? false,
					gcs: deps.dataBrowser?.objectBrowser?.allowServerAmbientCredentials ?? false,
					azure_blob: deps.dataBrowser?.objectBrowser?.allowServerAmbientCredentials ?? false,
				},
				signal: c.req.raw.signal,
			}),
	);
	return c.json(
		{
			success: true,
			data: await integrations.test(body, objectContext, options),
		},
		200,
	);
});

app.openapi(queryOrgReadiness, async (c) => {
	const deps = c.get('deps');
	const integrations = requireOrgIntegrations(deps);
	await assertDeploymentAction(
		c.get('user'),
		'org-integration.manage',
		deps,
		'Requires org-integration.manage',
	);
	const body: QueryReadinessRequest = c.req.valid('json');
	return c.json({ success: true, data: integrations.queryReadiness(body) }, 200);
});

async function objectTestContext(
	kinds: ReturnType<ProjectIntegrationsService['listKinds']>,
	request: TestIntegrationRequest,
	getStored: (id: IntegrationId) => Promise<IntegrationDetail>,
	makeContext: () => Promise<ObjectBrowseContext>,
): Promise<ObjectBrowseContext | undefined> {
	const stored = request.source === 'stored' ? await getStored(request.id) : undefined;
	const kind = stored?.kind ?? (request.source === 'draft' ? request.kind : undefined);
	const descriptor = kinds.find((item) => item.kind === kind);
	if (descriptor?.category === 'package_registry') {
		// Only project-identity auth mints its token from federated credentials.
		const config = stored?.config ?? (request.source === 'draft' ? request.config : {});
		const auth = asRecord(config.auth);
		return auth?.method === 'ambient' ? makeContext() : undefined;
	}
	if (!descriptor?.browse_surfaces.includes('objects')) return undefined;
	return makeContext();
}

export default app;
