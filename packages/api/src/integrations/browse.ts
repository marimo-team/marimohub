import { capabilityAction, integrationCapabilities } from './capabilities';
import { deploymentState, withRequestMemo } from '../requestMemo';
import {
	BoundedLruMap,
	ConflictError,
	ForbiddenError,
	LazyMap,
	MAX_DATA_QUERY_SQL_BYTES,
	NotFoundError,
	ResourceExhaustedError,
	ValidationError,
	createSessionId,
	createSlidingWindowBudget,
	exchangeFederatedStorageEnv,
} from '@marimo-hub/core';
import type {
	AuthenticatedPrincipal,
	AuthUser,
	BrowseCapabilityResult,
	Project,
	ProjectId,
	IntegrationId,
	ProjectIntegrationsService,
	SlidingWindowBudget,
	ObjectIdentity,
	ObjectListRequest,
	ObjectPageRequest,
} from '@marimo-hub/core';
import { z } from '@hono/zod-openapi';
import type { ApiDeps } from '../context';
import { assertProjectRole, authorizationService } from '../shared';
import { federationFor } from '../federation';
import { appendAudit } from '../log';
import { makeObjectBrowseContext, runObjectBrowse } from './objectBrowseContext';

// Input values shared by the REST routes (which add OpenAPI param metadata) and
// the MCP tools (which add descriptions). Limits must match across surfaces:
// `limit` is part of the browse cache key, so a drift stops REST and MCP sharing hits.
export const CATALOG_PAGE_LIMIT = { default: 100, max: 500 } as const;
export const OBJECT_PAGE_LIMIT = { default: 50, max: 100 } as const;
export const WAREHOUSE_WARNING =
	'Databricks may start a stopped SQL warehouse and incur charges even on timeout. Get explicit approval for each call.';
export const WarehouseCostConsent = z
	.boolean()
	.optional()
	.describe(`Set true to accept warehouse costs. ${WAREHOUSE_WARNING}`);
export const PreviewRowLimit = z.number().int().positive().max(100).default(20);

/**
 * Multi-part namespaces ride in one query param, parts joined by U+001F — the
 * Iceberg REST unit separator, which cannot appear in an identifier — so parts
 * containing dots round-trip.
 */
export const NAMESPACE_JOINER = '\u001f';
const NamespacePart = z
	.string()
	.min(1)
	.refine((part) => !part.includes(NAMESPACE_JOINER), {
		error: 'Namespace parts must not contain U+001F.',
	});
export const NamespaceParts = z.array(NamespacePart).min(1);
export const TablePreviewBody = z.object({
	namespace: NamespaceParts,
	table: z.string().min(1),
	limit: PreviewRowLimit,
	allow_warehouse_cost: WarehouseCostConsent,
});

export const NamespaceValue = z
	.string()
	.min(1)
	// A leading/trailing/doubled joiner splits into empty identifier parts,
	// which no catalog can hold — refuse here (422) instead of spending a probe
	// call on a guaranteed upstream 404.
	.refine((value) => value.split(NAMESPACE_JOINER).every((part) => part !== ''), {
		error: 'Namespace parts must be non-empty.',
	});

const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).byteLength;
export const ObjectBucketValue = z.string().min(1).max(255);
export const ObjectPrefixValue = z.string().refine((value) => utf8ByteLength(value) <= 1024, {
	error: "Prefix exceeds S3's 1,024-byte UTF-8 limit.",
});
export const ObjectKeyValue = z
	.string()
	.min(1)
	.refine((value) => utf8ByteLength(value) <= 1024, {
		error: "Key exceeds S3's 1,024-byte UTF-8 limit.",
	});
export const ObjectVersionIdValue = z.string().min(1).max(2048);

export function requireIntegrations(deps: ApiDeps): ProjectIntegrationsService {
	if (!deps.integrations) {
		throw new NotFoundError('Integrations are not enabled on this deployment');
	}
	return deps.integrations;
}

export function requireDataBrowser(deps: ApiDeps): {
	integrations: ProjectIntegrationsService;
	preview: boolean;
} {
	if (!deps.dataBrowser) {
		throw new NotFoundError('The data browser is not enabled on this deployment');
	}
	return {
		integrations: requireIntegrations(deps),
		preview: deps.dataBrowser.preview,
	};
}

const BROWSE_LIST_TTL_MS = 60_000;
const BROWSE_SCHEMA_TTL_MS = 300_000;
const BROWSE_CACHE_MAX_ENTRIES = 1024;

/**
 * A cache entry must not outlive the integration state it was computed from,
 * so every metadata request re-runs resolution (project-then-org, shadowing),
 * the enablement check, and the instance verdict BEFORE the cache is
 * consulted: a shadowed org head 404s and a disabled instance 422s even while
 * a hit is warm. The returned token keys the entry on the config version AND
 * `updated_at` — a rename bumps only the head, yet changes the snippet a
 * schema response embeds. Only the upstream catalog traffic is cached.
 */
async function assertBrowsable(
	integrations: ProjectIntegrationsService,
	pid: ProjectId,
	iid: IntegrationId,
	options: { preview?: boolean } = {},
): Promise<string> {
	const capability = await integrations.browseCapability(pid, iid);
	if (!capability.metadata) {
		throw new ValidationError(capability.reason ?? 'This integration cannot be browsed.');
	}
	if (options.preview && !capability.hub_preview) {
		throw new ValidationError('This integration does not support row preview on this deployment.');
	}
	return `${capability.current_version}:${capability.updated_at}`;
}

export async function resolveObjectAccess(
	deps: ApiDeps,
	project: Project,
	user: AuthUser,
	integrations: ProjectIntegrationsService,
	pid: ProjectId,
	iid: IntegrationId,
	signal?: AbortSignal,
) {
	if (!deps.dataBrowser?.objectBrowser) {
		throw new NotFoundError('Object browsing is not enabled on this deployment.');
	}
	const wifEligible = federationFor(project, deps.wif) !== undefined;
	let context = await makeObjectBrowseContext(deps, project, user, signal, {
		integrationId: iid,
		includeFederated: false,
		disableS3Ambient: wifEligible,
	});
	const check = () =>
		integrations.browseCapability(pid, iid, context, deps.sandbox.personalOAuth?.profiles);
	let capability = await runObjectBrowse(check);
	if (wifEligible && capability.can_retry_with_federation) {
		const federated = await makeObjectBrowseContext(deps, project, user, signal, {
			integrationId: iid,
		});
		if (federated.federation) {
			context = federated;
			capability = await runObjectBrowse(check);
		}
	}

	const objects = capability.surfaces.objects;
	if (!objects) return { context, capability };
	let write = false;
	if (objects.available && integrations.putObject && objects.write) {
		const decision = await authorizationService(deps).authorize(user, 'integration.write', {
			kind: 'project',
			project,
		});
		write = decision.allowed;
	}
	const content = deps.dataBrowser.preview && objects.available;
	capability.surfaces.objects = {
		...objects,
		preview: content && objects.preview,
		download: content && objects.download,
		preview_formats: content && objects.preview ? objects.preview_formats : [],
		...(objects.write !== undefined ? { write } : {}),
	};
	return { context, capability };
}

export function requireObjectCapability(capability: BrowseCapabilityResult) {
	const objects = capability.surfaces.objects;
	if (!objects?.available) {
		throw new ValidationError(objects?.reason ?? 'This integration cannot browse objects.');
	}
	return {
		stateToken: `${capability.current_version}:${capability.updated_at}`,
		capability: objects,
	};
}

export async function getIntegrationCapabilities({
	deps,
	user,
	pid,
	iid,
	signal,
}: IntegrationBrowseContext) {
	const { integrations } = requireDataBrowser(deps);
	const action = capabilityAction(deps, user);
	const project = await assertProjectRole(deps.services.projects, pid, user, action, deps);
	const browse = action === 'integration.use';
	const capability =
		browse && deps.dataBrowser?.objectBrowser
			? (await resolveObjectAccess(deps, project, user, integrations, pid, iid, signal)).capability
			: await integrations.browseCapability(
					pid,
					iid,
					undefined,
					browse ? deps.sandbox.personalOAuth?.profiles : undefined,
				);
	const resolve = await integrationCapabilities(deps, project, user, integrations);
	const capabilities = resolve(capability);
	const { query } = capability.surfaces;
	const { tables, objects, personal_sign_in, notebook_requirements } = browse
		? capability.surfaces
		: {};
	return {
		kind: capability.integration_kind,
		capabilities,
		surfaces: {
			...(personal_sign_in ? { personal_sign_in } : {}),
			...(notebook_requirements && capabilities.notebook.status === 'available'
				? { notebook_requirements }
				: {}),
			...(tables
				? { tables: { ...tables, preview: capabilities.table_preview.status === 'available' } }
				: {}),
			...(objects
				? { objects: { ...objects, available: capabilities.objects.status === 'available' } }
				: {}),
			...(query ? { query: { ...query, available: capabilities.sql.status === 'available' } } : {}),
		},
	};
}

export async function requireAuthorizedObjectAccess(
	deps: ApiDeps,
	user: AuthUser,
	integrations: ProjectIntegrationsService,
	pid: ProjectId,
	iid: IntegrationId,
	signal?: AbortSignal,
) {
	const project = await assertProjectRole(
		deps.services.projects,
		pid,
		user,
		'integration.use',
		deps,
	);
	const access = await resolveObjectAccess(deps, project, user, integrations, pid, iid, signal);
	return { context: access.context, ...requireObjectCapability(access.capability) };
}

/**
 * Per-replica TTL cache over successful browse results, so tree navigation
 * does not re-spend probe budget on every expansion. The LRU bound and
 * superseded-pending semantics live in core's LazyMap.
 */
interface BrowseResults {
	namespaces: Awaited<ReturnType<ProjectIntegrationsService['browseNamespaces']>>;
	tables: Awaited<ReturnType<ProjectIntegrationsService['browseTables']>>;
	schema: Awaited<ReturnType<ProjectIntegrationsService['browseTableSchema']>>;
	'object-buckets': Awaited<ReturnType<ProjectIntegrationsService['browseObjectBuckets']>>;
	objects: Awaited<ReturnType<ProjectIntegrationsService['browseObjects']>>;
}
type BrowseCache = LazyMap<string, { expiresAt: number; values: Partial<BrowseResults> }>;

async function cachedBrowse<K extends keyof BrowseResults>(
	cache: BrowseCache,
	operation: K,
	key: string,
	ttlMs: number,
	fresh: boolean,
	charge: () => void,
	load: () => Promise<BrowseResults[K]>,
	observation?: { metrics: ApiDeps['metrics']; operation: string },
): Promise<BrowseResults[K]> {
	const record = (outcome: 'hit' | 'miss' | 'coalesced' | 'refresh') =>
		observation?.metrics?.increment('object_browser.cache.requests', 1, {
			operation: observation.operation,
			outcome,
		});
	const now = Date.now();
	const hit = fresh ? undefined : cache.getIfPresent(key);
	const value = hit?.values[operation];
	if (value !== undefined && hit && hit.expiresAt > now) {
		record('hit');
		return value;
	}
	if (hit) cache.delete(key);
	// Every consumer of a miss pays its own budget BEFORE creating or joining
	// the shared load: an exhausted user 429s alone (never poisoning the shared
	// promise for others), and piggybacking on someone else's load is not free.
	charge();
	// A fresh catalog lookup may discover revoked access. Do not fall back to the old entry.
	if (fresh && (operation === 'namespaces' || operation === 'tables' || operation === 'schema'))
		cache.delete(key);
	const coalesced = !fresh && cache.hasPending(key);
	record(coalesced ? 'coalesced' : fresh ? 'refresh' : 'miss');
	const loaded = await cache.getOrLoad(
		key,
		async () => {
			const expiresAt = Date.now() + ttlMs;
			const values: Partial<BrowseResults> = {};
			values[operation] = await load();
			return { expiresAt, values };
		},
		{
			force: fresh,
			cacheIf: ({ values }) => {
				const result = values[operation];
				return !result || !('cacheable' in result) || result.cacheable !== false;
			},
		},
	);
	const result = loaded.values[operation];
	if (result === undefined) throw new Error('Mismatched browse cache operation');
	return result;
}

interface BrowseCacheOptions<K extends keyof BrowseResults> {
	operation: K;
	key: unknown[];
	page?: Pick<BrowsePage, 'limit' | 'cursor'>;
	ttlMs: number;
	fresh?: boolean;
}

async function browseEndpoint<K extends keyof BrowseResults>(
	options: BrowseCacheOptions<K> & {
		deps: ApiDeps;
		pid: ProjectId;
		iid: IntegrationId;
		user: AuthUser;
		stateToken: string;
		budget?: IntegrationBudgetName;
		load: () => Promise<BrowseResults[K]>;
		observation?: { metrics: ApiDeps['metrics']; operation: string };
	},
): Promise<BrowseResults[K]> {
	const state = integrationBrowseState(options.deps);
	const scope = JSON.stringify([
		options.pid,
		options.iid,
		options.user.id,
		options.user.email,
		options.stateToken,
		options.operation,
		...options.key,
	]);
	// Retiring the listing ID invalidates all page sizes and cursors at once.
	// IDs must not be reused when a scope falls out of the bounded index.
	const page = options.page;
	const id = page && (state.listings.get(scope) ?? ++state.nextListingId);
	const key = page ? JSON.stringify([id, page.limit, page.cursor]) : scope;
	const charge = () => {
		assertIntegrationBudget(options.deps, options.budget ?? 'browse', options.user.id);
		if (id !== undefined) state.listings.set(scope, id);
	};
	const result = await cachedBrowse(
		state.cache,
		options.operation,
		key,
		options.ttlMs,
		options.fresh ?? false,
		charge,
		options.load,
		options.observation,
	).catch((error: unknown) => {
		if (
			id !== undefined &&
			(error instanceof ForbiddenError || error instanceof NotFoundError) &&
			state.listings.peek(scope) === id
		) {
			state.listings.delete(scope);
		}
		throw error;
	});
	// A page started before a denial may complete after access has been restored.
	if (id !== undefined && state.listings.peek(scope) !== id) throw new ForbiddenError();
	return result;
}

const BUDGET_WINDOW_MS = 60_000;
const integrationBudgetDefinitions = {
	browse: { limit: 20, message: 'Too many browse requests — try again in a minute.' },
	objectSearch: { limit: 5, message: 'Too many object searches — try again in a minute.' },
	tableSearch: { limit: 64, message: 'Too many table searches — try again in a minute.' },
	objectPreview: { limit: 10, message: 'Too many object previews — try again in a minute.' },
	dataQuery: { limit: 5, message: 'Too many data queries — try again in a minute.' },
	aiQuery: { limit: 5, message: 'Too many AI query requests — try again in a minute.' },
	querySchemaWork: { limit: 512, message: 'Too much query-schema work — try again in a minute.' },
} as const;
type IntegrationBudgetName = keyof typeof integrationBudgetDefinitions;

function createIntegrationBudgets(): Record<IntegrationBudgetName, SlidingWindowBudget<string>> {
	const budget = (name: IntegrationBudgetName) =>
		createSlidingWindowBudget<string>({
			limit: integrationBudgetDefinitions[name].limit,
			windowMs: BUDGET_WINDOW_MS,
		});
	return {
		browse: budget('browse'),
		objectSearch: budget('objectSearch'),
		tableSearch: budget('tableSearch'),
		objectPreview: budget('objectPreview'),
		dataQuery: budget('dataQuery'),
		aiQuery: budget('aiQuery'),
		querySchemaWork: budget('querySchemaWork'),
	};
}

interface IntegrationBrowseState {
	cache: BrowseCache;
	listings: BoundedLruMap<string, number>;
	nextListingId: number;
	budgets: Record<IntegrationBudgetName, SlidingWindowBudget<string>>;
}

const integrationBrowseState = deploymentState(
	(): IntegrationBrowseState => ({
		cache: new LazyMap({ maxSize: BROWSE_CACHE_MAX_ENTRIES }),
		listings: new BoundedLruMap(BROWSE_CACHE_MAX_ENTRIES),
		nextListingId: 0,
		budgets: createIntegrationBudgets(),
	}),
);

export function assertIntegrationBudget(
	deps: ApiDeps,
	name: IntegrationBudgetName,
	userId: string,
): void {
	if (!consumeIntegrationBudget(deps, name, userId)) {
		throw new ResourceExhaustedError(integrationBudgetDefinitions[name].message);
	}
}

export function consumeIntegrationBudget(
	deps: ApiDeps,
	name: IntegrationBudgetName,
	userId: string,
): boolean {
	return integrationBrowseState(deps).budgets[name].consume(userId);
}

export function clearBrowseStateForTests(): void {
	integrationBrowseState.clear();
}

export interface IntegrationBrowseContext {
	deps: ApiDeps;
	user: AuthenticatedPrincipal;
	pid: ProjectId;
	iid: IntegrationId;
	signal?: AbortSignal;
	request: { requestId?: string; method: string; path: string };
	/** Set by a caller that already ran {@link authorizeCatalogBrowse} for this target. */
	authorizedCatalog?: { stateToken: string; budget: IntegrationBudgetName };
}
interface BrowsePage {
	limit: number;
	cursor?: string;
	fresh?: boolean;
}
const OBJECT_METADATA_TTL_MS = 15_000;

async function browseCatalogMetadata<K extends 'namespaces' | 'tables' | 'schema'>(
	context: IntegrationBrowseContext,
	options: BrowseCacheOptions<K> & {
		load: (integrations: ProjectIntegrationsService) => Promise<BrowseResults[K]>;
	},
) {
	const { integrations } = requireDataBrowser(context.deps);
	const stateToken =
		context.authorizedCatalog?.stateToken ?? (await authorizeCatalogBrowse(context));
	// Coalesced catalog loads must survive cancellation of an individual caller.
	const result = await browseEndpoint({
		...context,
		...options,
		stateToken,
		budget: context.authorizedCatalog?.budget,
		load: () => options.load(integrations),
	});
	if (result.cacheable !== false) return result;
	// Recheck each caller after the shared read. Search checks once after traversal.
	if (!context.authorizedCatalog) {
		const current = await authorizeCatalogBrowse({
			...context,
			deps: withRequestMemo(context.deps),
		});
		if (stateToken !== current) throw new ConflictError('The connection changed. Try again.');
	}
	const data = { ...result };
	delete data.cacheable;
	return data;
}

async function catalogAccess(
	{ deps, user, pid, iid, signal }: IntegrationBrowseContext,
	options: { preview?: boolean } = {},
) {
	signal?.throwIfAborted();
	const { integrations, preview } = requireDataBrowser(deps);
	const project = await assertProjectRole(
		deps.services.projects,
		pid,
		user,
		'integration.use',
		deps,
	);
	if (options.preview && !preview)
		throw new NotFoundError('Row preview is not enabled on this deployment');
	const stateToken = await assertBrowsable(integrations, pid, iid, options);
	signal?.throwIfAborted();
	return { integrations, project, stateToken };
}

export async function authorizeCatalogBrowse(context: IntegrationBrowseContext): Promise<string> {
	return (await catalogAccess(context)).stateToken;
}

export async function confirmCatalogAccess(
	context: IntegrationBrowseContext,
	stateToken: string,
	options: { preview?: boolean } = {},
) {
	// Sampling and search can outlive the clearance resolved at dispatch.
	const deps = withRequestMemo(context.deps);
	const current = await catalogAccess({ ...context, deps }, options);
	if (stateToken !== current.stateToken)
		throw new ConflictError('The connection changed. Try again.');
	return { deps, project: current.project };
}

async function authorizedObjectBrowse({ deps, user, pid, iid, signal }: IntegrationBrowseContext) {
	const { integrations } = requireDataBrowser(deps);
	const access = await requireAuthorizedObjectAccess(deps, user, integrations, pid, iid, signal);
	return { integrations, ...access };
}

export async function listIntegrationNamespaces(
	context: IntegrationBrowseContext,
	input: BrowsePage & { parent?: string[] },
) {
	const { user, pid, iid } = context;
	const { limit, cursor, parent, fresh } = input;
	const browseRequest = {
		limit,
		query_user: user.email,
		...(cursor !== undefined ? { cursor } : {}),
		...(parent !== undefined ? { parent } : {}),
	};
	return browseCatalogMetadata(context, {
		operation: 'namespaces',
		key: [parent],
		page: { limit, cursor },
		ttlMs: BROWSE_LIST_TTL_MS,
		fresh,
		load: (integrations) => integrations.browseNamespaces(pid, iid, browseRequest),
	});
}

export async function listIntegrationTables(
	context: IntegrationBrowseContext,
	input: BrowsePage & { namespace: string[] },
) {
	const { user, pid, iid } = context;
	const { limit, cursor, namespace, fresh } = input;
	const browseRequest = {
		limit,
		query_user: user.email,
		...(cursor !== undefined ? { cursor } : {}),
	};
	return browseCatalogMetadata(context, {
		operation: 'tables',
		key: [namespace],
		page: { limit, cursor },
		ttlMs: BROWSE_LIST_TTL_MS,
		fresh,
		load: (integrations) => integrations.browseTables(pid, iid, namespace, browseRequest),
	});
}

export async function getIntegrationTableSchema(
	context: IntegrationBrowseContext,
	input: { namespace: string[]; table: string; fresh?: boolean },
) {
	const { user, pid, iid } = context;
	const { namespace, table, fresh } = input;
	return browseCatalogMetadata(context, {
		operation: 'schema',
		key: [namespace, table],
		ttlMs: BROWSE_SCHEMA_TTL_MS,
		fresh,
		load: (integrations) =>
			integrations.browseTableSchema(pid, iid, namespace, table, {
				query_user: user.email,
			}),
	});
}

export async function previewIntegrationTable(
	context: IntegrationBrowseContext,
	input: z.infer<typeof TablePreviewBody>,
) {
	const { deps, user, pid, iid, signal, request } = context;
	const { namespace, table, limit } = input;
	const { integrations, project, stateToken } = await catalogAccess(context, { preview: true });
	const wif = federationFor(project, deps.wif);
	assertIntegrationBudget(deps, 'browse', user.id);
	const sessionId = createSessionId();
	const data = await integrations.browseTablePreview(
		pid,
		iid,
		{ userId: user.id, email: user.email },
		sessionId,
		namespace,
		table,
		{ limit, query_user: user.email, signal, allow_warehouse_cost: input.allow_warehouse_cost },
		wif
			? () =>
					exchangeFederatedStorageEnv(wif.issuer, wif.issuerUrl, wif.target, pid, {
						kind: 'session',
						id: sessionId,
					})
			: undefined,
	);
	await appendAudit(deps, { ...request, userId: user.id }, 'integration.preview', () =>
		deps.services.events.append({
			event: 'integration.preview',
			actor: user.id,
			project_id: pid,
			integration_id: iid,
			namespace,
			table,
			row_limit: limit,
		}),
	);
	await confirmCatalogAccess(context, stateToken, { preview: true });
	return data;
}

export async function listIntegrationObjectBuckets(
	browse: IntegrationBrowseContext,
	input: ObjectPageRequest & { fresh?: boolean },
) {
	const { deps, pid, iid } = browse;
	const { limit, cursor, fresh } = input;
	const { integrations, context, stateToken } = await authorizedObjectBrowse(browse);
	const browseRequest = { limit, ...(cursor ? { cursor } : {}) };
	return browseEndpoint({
		...browse,
		stateToken,
		operation: 'object-buckets',
		key: [browseRequest],
		ttlMs: OBJECT_METADATA_TTL_MS,
		fresh,
		load: () =>
			runObjectBrowse(() => integrations.browseObjectBuckets(pid, iid, context, browseRequest)),
		observation: { metrics: deps.metrics, operation: 'list_buckets' },
	});
}

export async function listIntegrationObjects(
	browse: IntegrationBrowseContext,
	input: ObjectListRequest & { fresh?: boolean },
) {
	const { deps, pid, iid } = browse;
	const { bucket, prefix, limit, cursor, fresh } = input;
	const { integrations, context, stateToken } = await authorizedObjectBrowse(browse);
	const browseRequest = {
		bucket,
		limit,
		...(prefix !== undefined ? { prefix } : {}),
		...(cursor ? { cursor } : {}),
	};
	return browseEndpoint({
		...browse,
		stateToken,
		operation: 'objects',
		key: [browseRequest],
		ttlMs: OBJECT_METADATA_TTL_MS,
		fresh,
		load: () => runObjectBrowse(() => integrations.browseObjects(pid, iid, context, browseRequest)),
		observation: { metrics: deps.metrics, operation: 'list_objects' },
	});
}

export async function getIntegrationObjectMetadata(
	browse: IntegrationBrowseContext,
	input: ObjectIdentity,
) {
	const { deps, user, pid, iid } = browse;
	const { bucket, key, version_id } = input;
	const { integrations, context } = await authorizedObjectBrowse(browse);
	const browseRequest = { bucket, key, ...(version_id ? { version_id } : {}) };
	assertIntegrationBudget(deps, 'browse', user.id);
	return runObjectBrowse(() => integrations.browseObjectDetail(pid, iid, context, browseRequest));
}

export async function previewIntegrationObject(
	browse: IntegrationBrowseContext,
	input: ObjectIdentity & { limit: number },
) {
	const { deps, user, pid, iid, request } = browse;
	const body = input;
	const { integrations, capability, context } = await authorizedObjectBrowse(browse);
	if (!capability.preview) throw new NotFoundError('Object preview is not enabled.');
	assertIntegrationBudget(deps, 'objectPreview', user.id);
	const contentParams = new URLSearchParams({ bucket: body.bucket, key: body.key, inline: 'true' });
	if (body.version_id) contentParams.set('version_id', body.version_id);
	const data = await runObjectBrowse(() =>
		integrations.browseObjectPreview(pid, iid, context, {
			...body,
			content_url: `/api/v1/projects/${pid}/integrations/${iid}/browse/objects/content?${contentParams}`,
		}),
	);
	if (data.kind !== 'image') {
		await appendAudit(deps, { ...request, userId: user.id }, 'integration.object.preview', () =>
			deps.services.events.append({
				event: 'integration.object.preview',
				actor: user.id,
				project_id: pid,
				integration_id: iid,
				bucket: body.bucket,
				key: body.key,
				...(body.version_id ? { version_id: body.version_id } : {}),
				format: data.kind === 'unsupported' ? data.detected_type : data.format,
				bytes: 'bytes_read' in data ? data.bytes_read : undefined,
				request_id: request.requestId,
			}),
		);
	}
	return data;
}

export const DataQueryBody = z
	.object({
		sql: z
			.string()
			.min(1)
			.refine((value) => utf8ByteLength(value) <= MAX_DATA_QUERY_SQL_BYTES, {
				error: `SQL exceeds the ${MAX_DATA_QUERY_SQL_BYTES}-byte limit.`,
			}),
	})
	.strict();

export async function authorizeDataQuery({ deps, user, pid }: IntegrationBrowseContext) {
	const { integrations } = requireDataBrowser(deps);
	await assertProjectRole(deps.services.projects, pid, user, 'integration.manage', deps);
	return integrations;
}

export async function requireQueryCapability(
	integrations: ProjectIntegrationsService,
	pid: ProjectId,
	iid: IntegrationId,
) {
	const capability = await integrations.browseCapability(pid, iid);
	if (capability.surfaces.query?.available !== true) {
		throw new NotFoundError(capability.surfaces.query?.reason ?? 'Run SQL is unavailable');
	}
	return { capability, dialect: capability.surfaces.query.dialect };
}

export async function queryIntegrationData(
	context: IntegrationBrowseContext,
	input: z.infer<typeof DataQueryBody>,
) {
	const { deps, user, pid, iid, signal, request } = context;
	const { sql } = input;
	const integrations = await authorizeDataQuery(context);
	if (deps.dataBrowser?.query !== true) {
		throw new NotFoundError('Run SQL is not enabled on this deployment');
	}
	await requireQueryCapability(integrations, pid, iid);
	assertIntegrationBudget(deps, 'dataQuery', user.id);
	const data = await integrations.runDataQuery(
		pid,
		iid,
		{ userId: user.id, email: user.email },
		createSessionId(),
		sql,
		signal,
	);
	await appendAudit(deps, { ...request, userId: user.id }, 'integration.query', () =>
		deps.services.events.append({
			event: 'integration.query',
			actor: user.id,
			project_id: pid,
			integration_id: iid,
			sql_bytes: utf8ByteLength(sql),
			row_count: data.rows.length,
			truncated: data.truncated,
		}),
	);

	return { ...data, execution_ms: data.execution_ms ?? 0 };
}
