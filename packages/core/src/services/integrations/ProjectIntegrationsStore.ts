import { agentContext, agentContextConfig } from './kinds/agentContext';
import { chatTraceConfig, traceDestination } from './kinds/chatTraces';
import { mcpServerConfig } from './kinds/mcpServer';
import { hasInheritedSettings } from '../../ports/integrations';
import { resolveAgentContext } from './agentContext';
import type { AgentContextSource } from './agentContext';
import { changedConfigPaths } from './reconciliation';
import { BoundedLruMap, PromiseMemo } from '../../cache';
import {
	PreconditionFailedError,
	ForbiddenError,
	ConflictError,
	assertVersionMatch,
	BadRequestError,
	DomainError,
	NotFoundError,
	ResourceExhaustedError,
	UnavailableError,
	ValidationError,
} from '../../errors';
import type {
	ObjectUploadRequest,
	ObjectBody,
	ObjectBrowseContext,
	ObjectBrowser,
	ObjectBrowserRegistry,
	ObjectStoreProvider,
	ObjectBucket,
	ObjectDetail,
	ObjectEntry,
	ObjectIdentity,
	ObjectListRequest,
	ObjectOpenRequest,
	ObjectPage,
	ObjectPageRequest,
	ObjectPreview,
	ObjectPreviewRequest,
	ObjectSearchPage,
	ObjectSearchRequest,
	ObjectStoreSource,
	ObjectVersion,
	ObjectVersionRequest,
} from '../../ports/objectBrowser';
import {
	objectWriteAllowed,
	OBJECT_BROWSE_PROVIDER_METADATA,
	ObjectBrowseError,
} from '../../ports/objectBrowser';
import { all } from 'better-all';
import { mapWithConcurrency } from '../../concurrency';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';

import type { ProjectId, SessionId, UserId } from '../../ids';
import { asRecord, isRecord } from '../../internal/validation';
import { IntegrationId, createIntegrationId } from '../../ids';
import { paths } from '../../paths';
import type { IntegrationPaths } from '../../paths';
import { logOperationalError } from '../../operationalLog';
import type { Bucket, BucketObjectBody } from '../../ports/bucket';
import { createSlidingWindowBudget } from '../../rateLimit';
import type { SlidingWindowBudget } from '../../rateLimit';
import { noopMetrics } from '../../ports/metrics';
import type { Metrics } from '../../ports/metrics';
import type { DataPreviewService } from './data-preview/DataPreviewService';
import { assertValidDataQuerySql } from './data-query';
import type { DataQueryResult, DataQueryService } from './data-query';
import type {
	PreviewCredentialVars,
	PreviewProgramAvailability,
	PreviewPrograms,
} from './data-preview/programs';
import type {
	ReconcileIntegrationInput,
	IntegrationPrecondition,
	IntegrationReconciliationPlan,
	IntegrationReconciliationResult,
	BrowseCapabilityResult,
	PersonalOAuthProfiles,
	BrowseNamespacesRequest,
	BrowsePage,
	BrowsePageRequest,
	CopyIntegrationOptions,
	CreateIntegrationInput,
	IntegrationDetail,
	IntegrationEntry,
	IntegrationProbe,
	IntegrationVersionMeta,
	IntegrationVersionPage,
	IntegrationComparison,
	RestoreCredentials,
	IntegrationVersionPageRequest,
	IntegrationSecretSources,
	KindDescriptor,
	QueryReadinessCheck,
	QueryReadinessRequest,
	SessionRender,
	SessionRenderContext,
	TableSchema,
	TablePreview,
	TablePreviewRequest,
	TestIntegrationRequest,
	TestResult,
	UpdateIntegrationInput,
} from '../../ports/integrations';
import type {
	ManagedSecretCodec,
	SecretRef,
	SecretResolutionContext,
	SecretResolver,
} from '../../ports/secrets';
import type {
	DatabaseBrowser,
	DatabaseBrowserRegistry,
	DatabaseConnectionTesterRegistry,
	DatabaseSource,
} from '../../ports/databaseBrowser';
import { SecretResolutionError } from '../../ports/secrets';

import type {
	PackageRegistryCredentialProvider,
	PackageRegistryCredentials,
	PackageRegistrySource,
} from '../../ports/packageRegistry';

import { metricsObserver, saga } from '../../saga';
import {
	CURRENT_INTEGRATION_CONFIG_VERSION,
	IntegrationAdmissionsSchema,
	MAX_INTEGRATIONS_PER_SCOPE,
	IntegrationRecordSchema,
	IntegrationVersionRecordSchema,
	parseStored,
	readStored,
	readStoredJson,
	StoredObjectError,
} from '../../schema';
import type { IntegrationRecord, IntegrationVersionRecord } from '../../schema';
import { nextIsoTimestamp } from '../../utcDate';
import { iterateBucketPages, listAllObjects } from '../catalog/storage';
import {
	acquireSingletonClaim,
	mutateObject,
	releaseSingletonClaim,
	withCasRetry,
} from '../catalog/cas';
import { assertValidIntegrationName, bundleIntegrations } from './bundle';
import type { RenderedIntegration } from './bundle';
import type { IntegrationRegistry } from './registry';
import {
	normalizeStoredConfig,
	findStraySecretBoxes,
	hasKeepMarker,
	configForCopy,
	openConfig,
	parseAuthoringWithPlaceholders,
	parseStoredWithPlaceholders,
	redactConfig,
	sealConfig,
	validateStoredConfig,
} from './secretFields';
import { maskHistoricalSecrets, prepareRevision, skillIndex } from './revision';
import type { StoredSecretValue } from './secretFields';
import type { IntegrationDefinition } from './sdk';
import type {
	IntegrationTestOptions,
	IntegrationPublication,
	OrgIntegrationsService,
	ProjectIntegrationsService,
	IntegrationListOptions,
} from './contracts';

/** Page size when a caller states none; the API passes its own page policy. */
const DEFAULT_VERSION_PAGE_SIZE = 100;

function unavailableTableCapability(reason: string) {
	return { available: false, preview: false, reason };
}

function unavailableObjectCapability(provider: ObjectStoreSource['provider'], reason: string) {
	return {
		...OBJECT_BROWSE_PROVIDER_METADATA[provider],
		available: false,
		write: false,
		preview: false,
		download: false,
		search: 'none' as const,
		versions: false,
		preview_formats: [],
		reason,
	};
}

const DATABASE_BROWSE_PROBE: IntegrationProbe = {
	fetch: () => Promise.reject(new Error('Database browsers do not use the HTTP probe.')),
	connect: () => Promise.reject(new Error('Database browsers manage their own sockets.')),
};

/** Bounds list scans and session rendering for one integration tier. */
export { MAX_INTEGRATIONS_PER_SCOPE } from '../../schema';
const ADMISSION_LEASE_MS = 60_000;

/**
 * Version numbers a page may probe beyond its `limit` before it stops short and
 * hands back a cursor. Gaps exist only where an update's appended version was
 * compensated away, so they are isolated and this slack hides them; the cap is
 * what keeps one page from degenerating into a full-history scan if that ever
 * stops holding.
 */
const VERSION_PROBE_SLACK = 32;

/**
 * Storage location of one integration tier. The machinery below is identical
 * for both tiers; a scope pins where instances live, what `project_id` a head
 * must carry (absent for the org tier), and how errors name the tier.
 */
interface IntegrationScope {
	integration: (id: IntegrationId) => IntegrationPaths;
	prefix: string;
	admissions: string;
	nameClaim: (name: string) => string;
	/** Stamped on and required of every head in the scope; absent for org. */
	projectId?: ProjectId;
	/** Locates the scope in user-facing errors, e.g. "in this project". */
	where: string;
}

function projectScope(projectId: ProjectId): IntegrationScope {
	const project = paths.project(projectId);
	return {
		integration: project.integration,
		prefix: project.integrationsPrefix,
		admissions: project.integrationAdmissions,
		nameClaim: project.integrationNameClaim,
		projectId,
		where: 'in this project',
	};
}

const orgSummaryReads = PromiseMemo.namespace<IntegrationEntry[] | ResourceExhaustedError>();

const ORG_SCOPE: IntegrationScope = {
	integration: paths.orgIntegration,
	prefix: paths.orgIntegrationsPrefix,
	admissions: paths.orgIntegrationAdmissions,
	nameClaim: paths.orgIntegrationNameClaim,
	where: 'at the org level',
};

// An immutable version can be staged before another writer publishes a higher number.
// Only the skipped writer's successful head CAS makes that version visible in history.
function unpublishedVersions(head: IntegrationRecord, version: number) {
	const pending = (head.unpublished_versions ?? []).filter((n) => n !== version);
	for (let n = head.current_version + 1; n < version; n++) pending.push(n);
	return pending.length > 0 ? pending : undefined;
}

function activeHeads(
	scope: IntegrationScope,
	project: IntegrationRecord[],
	org: IntegrationRecord[],
) {
	// A disabled project entry still opts out of the same-name org integration.
	const projectNames = new Set(project.map((h) => h.name));
	return [
		...org
			.filter((h) => h.enabled && !projectNames.has(h.name))
			.map((head) => ({ scope: ORG_SCOPE, head })),
		...project.filter((h) => h.enabled).map((head) => ({ scope, head })),
	].sort((a, b) => a.head.name.localeCompare(b.head.name));
}

/**
 * A head carrying `deleted_at` is a tombstone: the terminal state a delete CAS's
 * it into before sweeping the objects. The bucket port has no conditional
 * delete, so that CAS is the atomic commit point a delete and a concurrent
 * update race on. A tombstoned head reads as absent everywhere, so a delete
 * interrupted before its sweep leaves the integration gone rather than
 * half-visible, and the next delete resumes it.
 */
function isTombstoned(raw: unknown): raw is Record<string, unknown> & { deleted_at: string } {
	return isRecord(raw) && typeof raw.deleted_at === 'string';
}

function availabilityForPrograms(programs: PreviewPrograms): PreviewProgramAvailability {
	return {
		...(programs.duckdbWasm ? { duckdbWasm: programs.duckdbWasm.requires ?? [] } : {}),
		...(programs.python ? { python: true } : {}),
	};
}

/** Opaque keyset cursor: the last version number examined for the page. */
function encodeVersionCursor(version: number): string {
	return btoa(String(version));
}

function decodeVersionCursor(cursor: string | undefined): number | undefined {
	if (cursor === undefined || cursor === '') return undefined;
	let version: number | undefined;
	try {
		version = Number(atob(cursor));
	} catch {
		version = undefined;
	}
	// SAFE integer, not merely integer: `1e300` is an integer that `- 1` leaves
	// unchanged and `encodeVersionCursor` round-trips, so a page built from it can
	// neither make progress nor terminate.
	if (version === undefined || !Number.isSafeInteger(version) || version < 1) {
		throw new BadRequestError('Invalid pagination cursor');
	}
	return version;
}

/**
 * Credential errors reach users and logs, so only curated domain errors and
 * cancellations pass through; anything else could quote a secret.
 */
async function curatedCredentialError<T>(run: () => Promise<T>, message: string): Promise<T> {
	try {
		return await run();
	} catch (err) {
		if (err instanceof DomainError) throw err;
		if (err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
			throw new DOMException(
				err.name === 'TimeoutError'
					? 'Package registry authentication timed out.'
					: 'Package registry authentication was cancelled.',
				err.name,
			);
		}
		throw new UnavailableError(message);
	}
}

export interface IntegrationsStoreOptions {
	versionCacheMaxEntries?: number;
	versionCacheMaxBytes?: number;
	packageRegistryCredentials?: PackageRegistryCredentialProvider;
	/** Required with the credential provider; token acquisition shares this probe across tests and startup. */
	packageRegistryProbe?: IntegrationProbe;
	bucket: Bucket;
	registry: IntegrationRegistry;
	/** Shared managed-secret codec; absence disables inline secret values. */
	codec?: ManagedSecretCodec;
	resolvers?: SecretResolver[];
	/**
	 * The only network path exposed to kind probes; implementations enforce egress policy.
	 */
	probe?: IntegrationProbe;
	/**
	 * Egress path for catalog browsing, wired only when the data browser is
	 * enabled. Separate from `probe` so browse traffic (several calls per tree
	 * expansion) has its own budget and response cap; absence disables browsing.
	 */
	browseProbe?: IntegrationProbe;
	objectBrowsers?: ObjectBrowserRegistry;
	databaseTesters?: DatabaseConnectionTesterRegistry;
	databaseBrowsers?: DatabaseBrowserRegistry;
	/** Injectable clock for deterministic tests. */
	now?: () => string;
	metrics?: Metrics;
	dataPreview?: DataPreviewService;
	dataQuery?: DataQueryService;
	databaseTestGate?: IntegrationQueryGate;
	queryGate?: IntegrationQueryGate;
	/**
	 * Per-minute cap on native database connection tests. Defaults to one
	 * process-wide budget shared by the project and org facades, so the cap
	 * matches the HTTP probe's instead of multiplying per store.
	 */
	databaseTestBudget?: SlidingWindowBudget<'test'>;
}

export type IntegrationQueryGate = (input: {
	kind: string;
	config: unknown;
}) => QueryReadinessCheck | undefined;

/**
 * Database tests bypass the HTTP probe, so they get the same per-minute cap the
 * probe enforces for HTTP kinds (`createGuardedProbe` in `@marimo-hub/config`).
 */
const DEFAULT_MAX_PROBES_PER_MINUTE = 30;

const sharedDatabaseTestBudget: SlidingWindowBudget<'test'> = createSlidingWindowBudget({
	limit: DEFAULT_MAX_PROBES_PER_MINUTE,
	windowMs: 60_000,
});

/**
 * Scope-generic machinery shared by the project and org tiers. Not exported:
 * consumers use the tier facades below, which pin the scope.
 */
class ScopedIntegrationsStore {
	private readonly versions: BoundedLruMap<
		string,
		{ record: IntegrationVersionRecord; bytes: number }
	>;
	private readonly versionCacheMaxBytes: number;
	private readonly packageRegistryCredentials?: PackageRegistryCredentialProvider;
	private readonly packageRegistryProbe?: IntegrationProbe;
	private readonly bucket: Bucket;
	private readonly registry: IntegrationRegistry;
	private readonly codec?: ManagedSecretCodec;
	private readonly resolvers: Map<string, SecretResolver>;
	private readonly probe?: IntegrationProbe;
	private readonly browseProbe?: IntegrationProbe;
	private readonly objectBrowsers: ObjectBrowserRegistry;
	private readonly databaseTesters: DatabaseConnectionTesterRegistry;
	private readonly databaseBrowsers: DatabaseBrowserRegistry;
	private readonly now: () => string;
	private readonly metrics: Metrics;
	private readonly dataPreview?: DataPreviewService;
	private readonly dataQuery?: DataQueryService;
	private readonly databaseTestGate?: IntegrationQueryGate;
	private readonly queryGate?: IntegrationQueryGate;
	private readonly databaseTestBudget: SlidingWindowBudget<'test'>;

	constructor(options: IntegrationsStoreOptions) {
		this.versionCacheMaxBytes = options.versionCacheMaxBytes ?? 16 * 1024 * 1024;
		this.versions = new BoundedLruMap(options.versionCacheMaxEntries ?? 4096, {
			maxWeight: this.versionCacheMaxBytes,
			weigh: (entry) => entry.bytes,
		});
		this.packageRegistryCredentials = options.packageRegistryCredentials;
		this.packageRegistryProbe = options.packageRegistryProbe;
		this.bucket = options.bucket;
		this.registry = options.registry;
		this.codec = options.codec;
		this.resolvers = new Map(
			(options.resolvers ?? []).map((resolver) => [resolver.backend, resolver]),
		);
		this.probe = options.probe;
		this.browseProbe = options.browseProbe;
		this.objectBrowsers = options.objectBrowsers ?? {};
		this.databaseTesters = options.databaseTesters ?? {};
		this.databaseBrowsers = options.databaseBrowsers ?? {};
		this.now = options.now ?? (() => new Date().toISOString());
		this.metrics = options.metrics ?? noopMetrics;
		this.dataPreview = options.dataPreview;
		this.dataQuery = options.dataQuery;
		this.databaseTestGate = options.databaseTestGate;
		this.queryGate = options.queryGate;
		this.databaseTestBudget = options.databaseTestBudget ?? sharedDatabaseTestBudget;
	}

	private queryGateBlocker(kind: string, config: unknown): QueryReadinessCheck | undefined {
		const check = this.queryGate?.({ kind, config });
		return check?.ready === false ? check : undefined;
	}

	listKinds(): KindDescriptor[] {
		// A deployment without a guarded probe must not advertise the Test action;
		// same for browsing and its own probe.
		const testable = this.probe !== undefined;
		const tableBrowsable = this.browseProbe !== undefined;
		const secret_sources = this.secretSources();
		return this.registry.describeAll().map((descriptor) => {
			const def = this.registry.get(descriptor.kind);
			const objectProvider = def.objectBrowse?.provider;
			const databaseProvider = def.databaseBrowse?.provider;
			const browse_surfaces = descriptor.browse_surfaces.filter(
				(surface) =>
					(surface === 'tables' &&
						((def.browse !== undefined && tableBrowsable) ||
							(def.databaseBrowse !== undefined &&
								this.databaseBrowsers[def.databaseBrowse.provider] !== undefined))) ||
					(surface === 'objects' &&
						objectProvider !== undefined &&
						this.objectBrowsers[objectProvider]?.provider === objectProvider),
			);
			const supportsTest =
				descriptor.supports_test &&
				(def.testConnection !== undefined ||
					(databaseProvider !== undefined &&
						this.databaseTesters[databaseProvider]?.provider === databaseProvider) ||
					(objectProvider !== undefined &&
						this.objectBrowsers[objectProvider]?.provider === objectProvider));
			return {
				...descriptor,
				supports_test: testable && supportsTest,
				supports_sql:
					!!def.query && this.dataQuery?.supports(def.query.engine ?? 'duckdb-wasm') === true,
				supports_browse: browse_surfaces.length > 0,
				browse_surfaces,
				secret_sources,
			};
		});
	}

	secretSources(): IntegrationSecretSources {
		return {
			inline: this.codec !== undefined,
			references: [...this.resolvers.values()]
				.map(({ backend, title, locatorPlaceholder, locatorHelp, docsUrl }) => ({
					backend,
					title,
					locator_placeholder: locatorPlaceholder,
					locator_help: locatorHelp,
					...(docsUrl ? { docs_url: docsUrl } : {}),
				}))
				.sort((a, b) => a.title.localeCompare(b.title)),
		};
	}

	async summaries(
		scope: IntegrationScope,
		options?: IntegrationListOptions,
	): Promise<IntegrationEntry[]> {
		const heads = await this.listHeads(scope, options);
		const signal = options?.signal;
		return mapWithConcurrency(heads, BUCKET_SCAN_CONCURRENCY, async (head) => {
			signal?.throwIfAborted();
			const ambientEnv = await this.ambientEnvOf(scope, head);
			return {
				...toEntry(scope, head),
				...(ambientEnv === undefined ? {} : { ambient_env: ambientEnv }),
			};
		});
	}

	private hasAmbientSwitch(kind: string): boolean {
		const properties = this.registry.jsonSchema(kind).properties;
		return isRecord(properties) && 'ambient_env' in properties;
	}

	/** The head's copy of the config's `ambient_env`, so listing reads no version. */
	private ambientEnvField(
		kind: string,
		config: Record<string, unknown>,
	): { ambient_env?: boolean } {
		return this.hasAmbientSwitch(kind) && typeof config.ambient_env === 'boolean'
			? { ambient_env: config.ambient_env }
			: {};
	}

	private async ambientEnvOf(
		scope: IntegrationScope,
		head: IntegrationRecord,
	): Promise<boolean | undefined> {
		if (head.ambient_env !== undefined) return head.ambient_env;
		try {
			if (!this.hasAmbientSwitch(head.kind)) return undefined;
			const def = this.registry.get(head.kind);
			const config = this.migrated(
				head.name,
				def,
				await this.getVersion(scope, head, head.current_version),
			);
			// A legacy head lacks the field; it gains it on its next write.
			return this.ambientEnvField(head.kind, config).ambient_env;
		} catch (err) {
			// A broken record is reported by the paths that use its config; the list stays readable.
			if (err instanceof ValidationError || err instanceof NotFoundError) return undefined;
			throw err;
		}
	}

	async get(scope: IntegrationScope, id: IntegrationId): Promise<IntegrationDetail> {
		return this.detailForHead(scope, await this.getHead(scope, id));
	}

	async detailForHead(
		scope: IntegrationScope,
		head: IntegrationRecord,
	): Promise<IntegrationDetail> {
		const { version, config } = await this.loadCurrent(scope, head);
		return this.toDetail(scope, head, version, config);
	}

	private async headByName(
		scope: IntegrationScope,
		name: string,
	): Promise<IntegrationRecord | undefined> {
		const claim = await this.bucket.get(scope.nameClaim(name));
		if (claim) {
			const holder = this.nameClaimConfig(scope, name).parseHolder(
				await readStoredJson(claim, scope.nameClaim(name)),
			);
			if (holder) {
				try {
					const head = await this.getHead(scope, holder);
					if (head.name === name) return head;
				} catch (error) {
					if (!(error instanceof NotFoundError)) throw error;
				}
			}
		}
		// A rename can publish its provisional head before acquiring the new name.
		if ((await this.listHeads(scope)).some((head) => head.name === name)) {
			throw new ConflictError('Integration name publication is in progress. Retry the operation.');
		}
		return undefined;
	}

	private async comparable(
		scope: IntegrationScope,
		id: IntegrationId,
		def: IntegrationDefinition,
		config: Record<string, unknown>,
	) {
		return configForCopy({
			stored: normalizeStoredConfig({
				schema: def.configSchema,
				paths: this.registry.secretPathsOf(def.kind),
				stored: config,
			}),
			paths: this.registry.secretPathsOf(def.kind),
			decrypt: async (envelope, at) => {
				if (!this.codec)
					throw new ValidationError(
						'Managed secret comparison requires a configured secret codec.',
					);
				try {
					return await this.codec.decrypt(envelope, { path: this.secretContext(scope, id)(at) });
				} catch {
					throw new ValidationError(
						'Cannot compare a managed secret. Check the deployment secret codec.',
					);
				}
			},
		});
	}

	async planReconciliation(
		projectId: ProjectId,
		input: ReconcileIntegrationInput,
	): Promise<IntegrationReconciliationPlan> {
		return (await this.prepareReconciliation(projectId, input)).plan;
	}

	private async prepareReconciliation(
		projectId: ProjectId,
		input: ReconcileIntegrationInput,
		expected?: IntegrationPrecondition,
	) {
		assertValidIntegrationName(input.name);
		const scope = projectScope(projectId);
		const def = this.registry.get(input.kind);
		const head = await this.headByName(scope, input.name);
		if (
			expected &&
			(expected.state === 'absent'
				? head !== undefined
				: !head || head.id !== expected.id || head.updated_at !== expected.revision)
		) {
			throw new PreconditionFailedError('Integration changed after planning. Create a new plan.');
		}
		const inherited = !head && (await this.headByName(ORG_SCOPE, input.name));
		if (inherited && !input.allowOrgOverride)
			throw new ConflictError(
				'An organization integration has this name. Set allowOrgOverride to create a project override.',
			);
		if (head && head.kind !== input.kind)
			throw new ConflictError('Integration name belongs to a different kind.');
		if (head && input.mode === 'insert')
			throw new ConflictError('Integration already exists. Use ensure or upsert.');
		const previous = head ? (await this.loadCurrent(scope, head)).config : undefined;
		const id = head?.id ?? createIntegrationId();
		const sealed = await this.seal(scope, id, def, input.config, previous);
		const changed =
			head && input.mode !== 'ensure'
				? changedConfigPaths(
						await this.comparable(scope, id, def, previous!),
						await this.comparable(scope, id, def, sealed),
					)
				: [];
		if (head && input.mode !== 'ensure' && head.enabled !== (input.enabled ?? true))
			changed.push('enabled');
		const plan: IntegrationReconciliationPlan = {
			name: input.name,
			kind: input.kind,
			action: head ? (changed.length > 0 ? 'update' : 'unchanged') : 'create',
			changed_paths: head ? changed : ['config', 'enabled'],
			precondition: head
				? { state: 'existing', id: head.id, revision: head.updated_at }
				: { state: 'absent' },
			org_override: Boolean(inherited),
		};
		return { plan, head, scope };
	}

	async applyReconciliation(
		projectId: ProjectId,
		input: ReconcileIntegrationInput,
		expected: IntegrationPrecondition,
		actor: UserId,
	): Promise<IntegrationReconciliationResult> {
		const { plan, head, scope } = await this.prepareReconciliation(projectId, input, expected);
		const configChanged =
			plan.action === 'create' || plan.changed_paths.some((path) => path.startsWith('config.'));
		let result: Pick<IntegrationReconciliationResult, 'name' | 'kind' | 'id' | 'current_version'>;
		if (plan.action === 'create') {
			result = await this.create(scope, input, actor, {
				enabled: input.enabled,
				reconciliation: true,
			});
		} else if (plan.action === 'update') {
			result = await this.update(
				scope,
				head!.id,
				{
					...(configChanged ? { config: input.config, change_note: input.change_note } : {}),
					enabled: input.enabled ?? true,
				},
				actor,
				head!.updated_at,
			);
		} else {
			const current = await this.headByName(scope, input.name);
			if (!current || current.id !== head!.id || current.updated_at !== head!.updated_at) {
				throw new PreconditionFailedError('Integration changed after planning. Create a new plan.');
			}
			result = current;
		}
		return {
			name: result.name,
			kind: result.kind,
			id: result.id,
			action:
				plan.action === 'create' ? 'created' : plan.action === 'update' ? 'updated' : 'unchanged',
			current_version: result.current_version,
			config_changed: configChanged,
		};
	}

	private async reservePublication(
		scope: IntegrationScope,
		candidate: IntegrationRecord,
		config: Record<string, unknown> | undefined,
		stagedEtag: string,
		mode: 'create' | 'edit',
	) {
		const key = scope.admissions;
		const names = new Set(
			(mode === 'edit' || candidate.enabled) && candidate.kind === 'agent_context'
				? (await this.readSkills(scope, candidate, config)).map((skill) => skill.name)
				: [],
		);
		if (mode === 'edit') {
			// Existing names are already protected by the published head. Content-only
			// edits still compete on that head's ETag, including chat skill updates.
			if (candidate.enabled) {
				for (const skill of await this.readSkills(scope, candidate)) names.delete(skill.name);
			}
			if (names.size === 0) return false;
		}
		await withCasRetry(this.bucket, async (cas) => {
			const record = await this.bucket.get(key);
			const reservations = record ? await readStored(IntegrationAdmissionsSchema, record, key) : [];
			const occupied = new Set(
				(await this.listHeads(scope, undefined, true)).map((head) => head.id),
			);
			const pending: typeof reservations = [];

			for (const reservation of reservations) {
				const edit = reservation.skill_edit;
				if (!edit && occupied.has(reservation.id)) continue;
				const location = scope.integration(reservation.id);
				const head = await this.bucket.get(location.head);
				if (!head) continue;
				if (head.etag !== reservation.staged_etag) {
					// It may have become visible after listHeads read this directory.
					if (!isTombstoned(await readStoredJson(head, location.head)))
						occupied.add(reservation.id);
					continue;
				}
				if (edit) {
					if (edit.expires_at <= Date.parse(this.now())) {
						// Fence a paused edit's head CAS before freeing its skill names.
						const current = this.parseHead(
							scope,
							reservation.id,
							await readStoredJson(head, location.head),
						);
						await cas.put(
							location.head,
							JSON.stringify({
								...current,
								updated_at: nextIsoTimestamp(current.updated_at, this.now()),
							}),
							{ onlyIfEtagMatches: head.etag },
						);
						continue;
					}
					if (reservation.id === candidate.id)
						throw new ConflictError('Integration edit in progress');
					if (edit.names.some((name) => names.has(name)))
						throw new ValidationError('Saving this integration would cause a skill name conflict.');
				} else if (names.size > 0) {
					const staged = await readStored(IntegrationRecordSchema, head, location.head);
					this.assertHeadIdentity(scope, reservation.id, staged);
					if (staged.enabled && staged.kind === 'agent_context') {
						await this.checkSkillConflicts([{ scope, head: staged }], candidate, names);
					}
				}
				pending.push(reservation);
			}
			const creates = pending.filter((item) => !item.skill_edit).length;
			if (
				pending.length >= MAX_INTEGRATIONS_PER_SCOPE ||
				(mode === 'create' && occupied.size + creates >= MAX_INTEGRATIONS_PER_SCOPE)
			) {
				throw new ResourceExhaustedError(
					`Integration limit reached ${scope.where} (${MAX_INTEGRATIONS_PER_SCOPE}).`,
				);
			}
			pending.push({
				id: candidate.id,
				staged_etag: stagedEtag,
				skill_edit:
					mode === 'edit'
						? { names: [...names], expires_at: Date.parse(this.now()) + ADMISSION_LEASE_MS }
						: undefined,
			});
			await cas.put(
				key,
				JSON.stringify(pending),
				record ? { onlyIfEtagMatches: record.etag } : { onlyIfNotExists: true },
			);
		});
		return true;
	}

	private async releaseSkillEdit(scope: IntegrationScope, id: IntegrationId, etag: string) {
		await withCasRetry(this.bucket, async (cas) => {
			const record = await this.bucket.get(scope.admissions);
			if (!record) return;
			const items = await readStored(IntegrationAdmissionsSchema, record, scope.admissions);
			const remaining = items.filter(
				(item) => !item.skill_edit || item.id !== id || item.staged_etag !== etag,
			);
			if (remaining.length !== items.length)
				await cas.put(scope.admissions, JSON.stringify(remaining), {
					onlyIfEtagMatches: record.etag,
				});
		});
	}

	async create(
		scope: IntegrationScope,
		input: CreateIntegrationInput,
		actor: UserId,
		options: {
			enabled?: boolean;
			reconciliation?: boolean;
			beforePublish?: (id: IntegrationId) => Promise<void>;
		} = {},
	): Promise<IntegrationDetail> {
		const def = this.registry.get(input.kind);
		assertValidIntegrationName(input.name);
		await this.assertNameFree(scope, input.name, options.reconciliation);

		const id = createIntegrationId();
		const config = await this.seal(scope, id, def, input.config);
		const timestamp = this.now();
		const version: IntegrationVersionRecord = {
			schema_version: CURRENT_INTEGRATION_CONFIG_VERSION,
			version: 1,
			kind: def.kind,
			kind_schema_version: def.schemaVersion,
			config,
			created_by: actor,
			created_at: timestamp,
			...(input.change_note ? { change_note: input.change_note } : {}),
		};
		const head: IntegrationRecord = {
			id,
			...(scope.projectId !== undefined ? { project_id: scope.projectId } : {}),
			kind: def.kind,
			name: input.name,
			enabled: options.enabled ?? true,
			current_version: 1,
			...this.ambientEnvField(def.kind, config),
			created_by: actor,
			created_at: timestamp,
			updated_at: timestamp,
		};
		const integrationPaths = scope.integration(id);
		const versionPath = integrationPaths.version(1);
		const expiresAt = Date.parse(timestamp) + ADMISSION_LEASE_MS;
		let stagedEtag: string;
		let canRemoveCreate = true;
		await saga(metricsObserver(this.metrics, 'saga.integration_create'))
			.step('write_version', {
				do: () =>
					this.bucket.put(versionPath, JSON.stringify(version), {
						onlyIfNotExists: true,
					}),
				compensate: async () => {
					if (canRemoveCreate) await this.bucket.delete(versionPath);
				},
			})
			.step('stage_head', {
				do: async () => {
					const stage = await this.bucket.put(
						integrationPaths.head,
						JSON.stringify({ ...head, deleted_at: timestamp, admission_expires_at: expiresAt }),
						{ onlyIfNotExists: true },
					);
					stagedEtag = stage.etag;
				},
				compensate: async () => {
					if (!canRemoveCreate) return;
					canRemoveCreate = false;
					await this.bucket.delete(integrationPaths.head);
					canRemoveCreate = true;
					await this.releaseName(scope, input.name, id);
				},
			})
			.step('reserve_slot', () =>
				this.reservePublication(scope, head, config, stagedEtag, 'create'),
			)
			.step('claim_name', async () => {
				try {
					await this.claimName(scope, input.name, id, options.reconciliation);
				} catch (error) {
					if (error instanceof ValidationError || error instanceof ConflictError) throw error;
					const claim = this.nameClaimConfig(scope, input.name);
					const body = await this.bucket.get(claim.key);
					const holder = body && claim.parseHolder(await readStoredJson(body, claim.key));
					if (holder !== id) throw error;
				}
			})
			.step('write_head', async () => {
				await options.beforePublish?.(id);
				try {
					await this.bucket.put(integrationPaths.head, JSON.stringify(head), {
						onlyIfEtagMatches: stagedEtag,
					});
				} catch (error) {
					if (error instanceof PreconditionFailedError) throw error;
					// A delayed publish may still win its CAS. Only expiry can fence the
					// staged head before reclaiming its name and config.
					canRemoveCreate = false;
					if (!(await this.findHead(scope, id))) throw error;
				}
			})
			.run();
		return this.toDetail(scope, head, version, config);
	}

	async update(
		scope: IntegrationScope,
		id: IntegrationId,
		input: UpdateIntegrationInput,
		actor: UserId,
		expectedVersion?: string,
		publication?: IntegrationPublication,
	): Promise<IntegrationDetail> {
		const head = await this.getHead(scope, id);
		assertVersionMatch(head.updated_at, expectedVersion);
		const headPath = scope.integration(id).head;
		// Re-checked at every CAS, not just the read above: a delete that commits its
		// tombstone underneath this PATCH must fail it (and compensate) rather than
		// write to a head that is already gone.
		const parseHead = (raw: unknown) => this.parseHead(scope, id, raw);
		const headNotFound = { notFound: () => new NotFoundError(`Integration ${id} not found`) };
		const newName = input.name !== undefined && input.name !== head.name ? input.name : undefined;
		if (newName !== undefined) {
			assertValidIntegrationName(newName);
		}

		// Validation + encryption run BEFORE any visible write, so the common
		// failure modes (invalid config, missing KEK, unknown kind) cannot leave a
		// half-applied PATCH — e.g. a committed rename with a rejected config.
		const { sealed, heads } = await all({
			heads: async () => (newName === undefined ? undefined : this.assertNameFree(scope, newName)),
			sealed: async () => {
				if (input.config === undefined) return;
				const previous = await this.loadCurrent(scope, head);
				return {
					def: previous.def,
					config: await this.seal(scope, id, previous.def, input.config, previous.config),
				};
			},
		});

		if (scope.projectId && newName !== undefined && heads) {
			const proposed = { ...head, name: newName, enabled: input.enabled ?? head.enabled };
			await this.checkReactivatedSkills(scope, heads, head.name, proposed, sealed?.config);
		}

		let appended: number | undefined;
		let updated: IntegrationRecord | undefined;
		let attempted: IntegrationRecord | undefined;
		let previousRevision: string | undefined;
		let canRollback = true;
		// The version each head CAS must still observe. The early check above only
		// covers the read; a CAS attempt (including a retry after a lost race) can
		// see a newer head, and applying its mutation there would silently overwrite
		// an edit the caller never read. It advances past this PATCH's own rename.
		let expected = expectedVersion;
		const transaction = saga(metricsObserver(this.metrics, 'saga.integration_update'));
		const renameToken = newName === undefined ? undefined : crypto.randomUUID();
		if (newName !== undefined) {
			transaction
				.step('rename_head', {
					do: async () => {
						let revision: string | undefined;
						await mutateObject(
							this.bucket,
							headPath,
							parseHead,
							(current) => {
								assertVersionMatch(current.updated_at, expected);
								if (current.name !== head.name) throw new ConflictError('Integration name changed');
								revision = nextIsoTimestamp(current.updated_at, this.now());
								return {
									...current,
									name: newName,
									// The old name remains reserved until the final CAS rules out rollback.
									rename_from: current.name,
									rename_token: renameToken,
									updated_at: revision,
								};
							},
							headNotFound,
						).catch(async (error: unknown) => {
							if (!revision || (await this.getHead(scope, id)).rename_token !== renameToken)
								throw error;
						});
						// Only under a precondition: adopting it unguarded would turn an
						// ordinary PATCH's later CAS into a 412 on any concurrent write.
						if (expected !== undefined) expected = revision;
					},
					compensate: async () => {
						if (canRollback) await this.revertRename(scope, id, renameToken!, head.name);
					},
				})
				.step('claim_name', {
					do: () => this.claimName(scope, newName, id),
					compensate: async () => {
						if (canRollback) await this.releaseName(scope, newName, id);
					},
				});
		}
		if (sealed) {
			transaction.step('append_version', {
				do: async () => {
					appended = await this.appendVersion(scope, head, {
						schema_version: CURRENT_INTEGRATION_CONFIG_VERSION,
						kind: sealed.def.kind,
						kind_schema_version: sealed.def.schemaVersion,
						config: sealed.config,
						created_by: actor,
						created_at: this.now(),
						...(input.change_note ? { change_note: input.change_note } : {}),
					});
				},
				compensate: async () => {
					if (canRollback && appended !== undefined) {
						await this.bucket.delete(scope.integration(id).version(appended));
					}
				},
			});
		}
		transaction.step('commit_head', async () => {
			try {
				updated = await mutateObject(
					this.bucket,
					headPath,
					parseHead,
					(current) => {
						previousRevision = current.updated_at;
						attempted = {
							...current,
							...(appended !== undefined
								? { unpublished_versions: unpublishedVersions(current, appended) }
								: {}),
							...(renameToken ? { rename_from: undefined, rename_token: undefined } : {}),
							...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
							// Two concurrent config edits both land in history; the higher version
							// number wins the pointer regardless of head-commit order, and the
							// denormalised `ambient_env` follows the pointer.
							...(appended !== undefined && appended >= current.current_version
								? {
										current_version: appended,
										...this.ambientEnvField(sealed!.def.kind, sealed!.config),
									}
								: {}),
							updated_at: nextIsoTimestamp(current.updated_at, this.now()),
						};
						return attempted;
					},
					{
						...headNotFound,
						beforeApply: async ({ value: current, etag }) => {
							assertVersionMatch(current.updated_at, expected);
							if (renameToken && current.rename_token !== renameToken)
								throw new ConflictError('Integration name changed');
							if (
								current.kind !== 'agent_context' ||
								!(input.enabled ?? current.enabled) ||
								!(sealed || input.enabled)
							)
								return publication?.beforePublish();
							const proposed = { ...current, enabled: true };
							const config =
								appended !== undefined && appended >= current.current_version
									? sealed?.config
									: undefined;
							const reserved = await this.reservePublication(scope, current, config, etag, 'edit');
							try {
								await this.checkActiveSkills(scope, proposed, config);
								await publication?.beforePublish();
							} catch (error) {
								if (reserved) await this.releaseSkillEdit(scope, id, etag);
								throw error;
							}
						},
						// A known CAS loss cannot require ambiguous-write recovery if the next guard fails.
						onConflict: () => {
							attempted = undefined;
						},
					},
				);
			} catch (error) {
				if (
					!attempted ||
					error instanceof PreconditionFailedError ||
					error instanceof NotFoundError ||
					error instanceof ConflictError
				)
					throw error;
				// A failed readback leaves the outcome unknown. Retain all dependencies
				// until a matching head or a fence proves which side committed.
				canRollback = false;
				const desired = attempted;
				await withCasRetry(this.bucket, async (cas) => {
					const body = await this.bucket.get(headPath);
					if (!body) {
						canRollback = true;
						return;
					}
					const raw = await readStoredJson(body, headPath);
					if (isTombstoned(raw)) {
						canRollback = true;
						return;
					}
					const current = parseHead(raw);
					if (JSON.stringify(current) === JSON.stringify(parseHead(desired))) {
						updated = current;
						return;
					}
					if (current.updated_at === previousRevision) {
						await cas.put(
							headPath,
							JSON.stringify({
								...current,
								updated_at: nextIsoTimestamp(desired.updated_at, this.now()),
							}),
							{ onlyIfEtagMatches: body.etag },
						);
						canRollback = true;
					} else if (appended !== undefined && current.current_version < appended) {
						canRollback = true;
					}
				});
				if (updated) return;
				throw error;
			}
		});
		try {
			await transaction.run();
			if (newName !== undefined) await this.releaseName(scope, head.name, id);
			const { version, config } = await this.loadCurrent(scope, updated!);
			return this.toDetail(scope, updated!, version, config);
		} catch (error) {
			if (!canRollback || updated) publication?.onUncertain?.();
			throw error;
		}
	}

	/**
	 * Undo a head rename — a no-op if a third writer renamed again in between, or
	 * if a delete tombstoned the head: that CAS is the commit point, so writing a
	 * name back onto it would edit an integration already gone.
	 *
	 * The revert advances `updated_at` rather than restoring the pre-rename one:
	 * the rename was a committed, readable state, so a token minted from it must
	 * stop matching once the name moves back. Rewinding the token instead would
	 * both validate that stale read and discard the version of any writer that
	 * committed between the two CASes.
	 */
	private async revertRename(
		scope: IntegrationScope,
		id: IntegrationId,
		renameToken: string,
		toName: string,
	): Promise<void> {
		await mutateObject(
			this.bucket,
			scope.integration(id).head,
			(raw) => parseStored(IntegrationRecordSchema, raw, `integration ${id}`),
			(current) =>
				current.rename_token === renameToken && !isTombstoned(current)
					? {
							...current,
							name: toName,
							rename_from: undefined,
							rename_token: undefined,
							updated_at: nextIsoTimestamp(current.updated_at, this.now()),
						}
					: null,
			{ notFound: () => new NotFoundError(`Integration ${id} not found`) },
		);
	}

	/**
	 * Commits by CAS'ing the head to a tombstone, then sweeps the objects. The CAS,
	 * not the read that precedes it, is what enforces `expectedVersion`: an update
	 * committing in that window takes the head's ETag with it, and the retry
	 * re-checks the token against the winner, so a stale `If-Match` answers 412
	 * instead of erasing an edit the caller never saw.
	 */
	async delete(
		scope: IntegrationScope,
		id: IntegrationId,
		expectedVersion?: string,
	): Promise<boolean> {
		const integrationPaths = scope.integration(id);
		let name: string | undefined;
		// Whether a head was actually removed (or an interrupted removal resumed) —
		// an absent id (deleted earlier, or living in the OTHER tier) still succeeds
		// but must not read as a deletion, e.g. in the audit trail.
		let existed = false;
		try {
			name = await this.tombstoneHead(scope, id, expectedVersion);
			existed = name !== undefined;
		} catch (err) {
			// A head that cannot be parsed has no version to check and nothing to
			// tombstone, but must still be removable — sweep its objects unguarded.
			if (!(err instanceof ValidationError || err instanceof StoredObjectError)) throw err;
			logOperationalError(
				'corrupt_integration_head_deleted',
				{ operation: 'integration.delete', object: integrationPaths.head },
				err,
			);
			existed = true;
		}
		const strays = (await listAllObjects(this.bucket, integrationPaths.base))
			.map((o) => o.key)
			.filter((key) => key !== integrationPaths.head);
		if (strays.length > 0) await this.bucket.delete(strays);
		// The tombstone goes LAST: while it stands, the integration reads as gone and
		// a delete interrupted mid-sweep still resumes. Dropping it first would leave
		// the surviving objects in a directory no listing reports, so nothing would
		// ever reclaim them.
		await this.bucket.delete(integrationPaths.head);
		if (name !== undefined) await this.releaseName(scope, name, id);
		return existed;
	}

	/**
	 * Returns the name whose claim the delete must release, or undefined when there
	 * is no head left to tombstone.
	 */
	private async tombstoneHead(
		scope: IntegrationScope,
		id: IntegrationId,
		expectedVersion: string | undefined,
	): Promise<string | undefined> {
		const headPath = scope.integration(id).head;
		return withCasRetry(this.bucket, async (cas) => {
			const existing = await this.bucket.get(headPath);
			if (!existing) return;
			const raw = await readStoredJson(existing, headPath);
			// Already committed by an interrupted delete: resume its sweep (and its
			// name release) rather than answer 412 on a token no live head can match.
			if (isTombstoned(raw)) {
				return parseStored(IntegrationRecordSchema, raw, `integration ${id}`).name;
			}
			const head = this.parseHead(scope, id, raw);
			assertVersionMatch(head.updated_at, expectedVersion);
			await cas.put(headPath, JSON.stringify({ ...head, deleted_at: this.now() }), {
				onlyIfEtagMatches: existing.etag,
			});
			return head.name;
		});
	}

	private async revision(scope: IntegrationScope, id: IntegrationId, version: number) {
		const head = await this.getHead(scope, id);
		if (
			!Number.isSafeInteger(version) ||
			version < 1 ||
			version >= head.current_version ||
			head.unpublished_versions?.includes(version)
		)
			throw new NotFoundError('Previous integration version not found.');
		const current = await this.loadCurrent(scope, head);
		const record = await this.getVersion(scope, head, version, false);
		try {
			const config = maskHistoricalSecrets(record.config);
			if (!isRecord(config)) throw new ValidationError('Invalid revision.');
			const selected = this.migrated(head.name, current.def, { ...record, config });
			const revision = await prepareRevision(
				version,
				head,
				current.def,
				this.registry.secretPathsOf(head.kind),
				current.config,
				selected,
				this.secretSources(),
			);
			return { ...revision, head };
		} catch {
			// Migration and schema errors can quote the historical input.
			throw new ValidationError(
				'This revision is incompatible with the current integration schema.',
			);
		}
	}

	async compareVersion(scope: IntegrationScope, id: IntegrationId, version: number) {
		return (await this.revision(scope, id, version)).comparison;
	}

	async restoreVersion(
		scope: IntegrationScope,
		id: IntegrationId,
		version: number,
		credentials: RestoreCredentials,
		actor: UserId,
		expected: string,
		publication?: IntegrationPublication,
	) {
		if (!expected) throw new BadRequestError('Restore requires the comparison ETag.');
		const revision = await this.revision(scope, id, version);
		assertVersionMatch(revision.comparison.etag, expected);
		const config = revision.authoring(credentials);
		const { head } = revision;
		return this.update(
			scope,
			id,
			{ config, change_note: `Restored settings from v${version}` },
			actor,
			head.updated_at,
			publication,
		);
	}

	async listVersions(
		scope: IntegrationScope,
		id: IntegrationId,
		page: IntegrationVersionPageRequest = { limit: DEFAULT_VERSION_PAGE_SIZE },
	): Promise<IntegrationVersionPage> {
		const head = await this.getHead(scope, id);
		const integrationPaths = scope.integration(id);
		const indexSkills = page.canManage && head.kind === 'agent_context';
		const after = decodeVersionCursor(page.cursor);
		// `current_version` only ever grows, so every cursor this store mints is at
		// or below the head it is read against; one above it is forged (or belongs
		// to another integration). Paging from there would return empty pages WITH a
		// cursor — no progress toward version 1, and `VERSION_PROBE_SLACK` wasted
		// reads per round-trip — so it is as malformed as an undecodable cursor.
		if (after !== undefined && after > head.current_version) {
			throw new BadRequestError('Invalid pagination cursor');
		}
		// Bound validation and hashing work for integrations with large supporting files.
		const limit = Math.max(indexSkills ? Math.min(page.limit, 20) : page.limit, 1);
		// Version numbers are dense and monotonic (1…current_version, see
		// `appendVersion`), so the page's KEYS are computed from the head or the
		// cursor and only those records are read. History is append-only and
		// unbounded — listing it to find a page would make every page cost grow
		// with the history it is paging over.
		let next = after === undefined ? head.current_version : after - 1;
		let probes = limit + VERSION_PROBE_SLACK;
		const items: IntegrationVersionMeta[] = [];
		while (items.length < limit && next >= 1 && probes > 0) {
			const size = Math.min(limit - items.length, probes, next);
			const versions = Array.from({ length: size }, (_, i) => next - i);
			next -= size;
			probes -= size;
			const records = await mapWithConcurrency(
				versions,
				BUCKET_SCAN_CONCURRENCY,
				async (version) => {
					if (head.unpublished_versions?.includes(version)) return null;
					const key = integrationPaths.version(version);
					const body = await this.bucket.get(key);
					if (!body) return null;
					const record = await readStored(IntegrationVersionRecordSchema, body, key);
					this.assertVersionIdentity(head, version, record, key);
					const item: IntegrationVersionMeta = {
						version: record.version,
						kind_schema_version: record.kind_schema_version,
						created_by: record.created_by,
						created_at: record.created_at,
						...(record.change_note ? { change_note: record.change_note } : {}),
					};
					if (indexSkills) {
						item.skill_index =
							record.schema_version === CURRENT_INTEGRATION_CONFIG_VERSION &&
							record.kind_schema_version === agentContext.schemaVersion
								? await skillIndex(record.config.skills)
								: null;
					}
					return item;
				},
			);
			for (const record of records) if (record !== null) items.push(record);
		}
		return {
			items,
			// Keyed off the last version NUMBER examined, not the last record
			// returned, so a version deleted underneath us cannot truncate the
			// history early.
			next_cursor: next >= 1 ? encodeVersionCursor(next + 1) : null,
		};
	}

	async copy(
		source: IntegrationScope,
		id: IntegrationId,
		target: IntegrationScope,
		options: CopyIntegrationOptions,
		actor: UserId,
		beforePublish?: () => Promise<void>,
	): Promise<IntegrationDetail> {
		const head = await this.getHead(source, id);
		const { def, config } = await this.loadCurrent(source, head);
		const codec = this.codec;
		const contextFor = this.secretContext(source, head.id);
		const resolved = await configForCopy({
			stored: config,
			paths: this.registry.secretPathsOf(def.kind),
			decrypt: (envelope, at) => {
				if (!codec) {
					throw new ValidationError(
						'Cannot copy inline secret fields: MARIMOHUB_SECRETS_KEK is not configured.',
					);
				}
				return codec.decrypt(envelope, { path: contextFor(at) });
			},
		});
		if (head.kind === 'agent_context') delete resolved.allow_skill_updates_from_chat;
		const name = options.name ?? head.name;
		return this.create(
			target,
			{
				kind: head.kind,
				name,
				config: resolved,
				change_note: `Copied "${head.name}" from project ${source.projectId ?? 'org'}`,
			},
			actor,
			{
				beforePublish: async (candidate) => {
					if (head.kind === 'agent_context') {
						await this.checkActiveSkills(
							target,
							{ ...head, id: candidate, project_id: target.projectId, name, enabled: true },
							resolved,
						);
					}
					await beforePublish?.();
				},
			},
		);
	}

	async test(
		scope: IntegrationScope,
		request: TestIntegrationRequest,
		objectContext?: ObjectBrowseContext,
		{ expectedVersion, ...options }: IntegrationTestOptions = {},
	): Promise<TestResult> {
		let def: IntegrationDefinition;
		let resolved: Record<string, unknown>;
		if (request.source === 'stored') {
			const head = await this.getHead(scope, request.id);
			assertVersionMatch(head.updated_at, expectedVersion);
			const current = await this.loadCurrent(scope, head);
			def = current.def;
			resolved = await this.open(scope, head.id, def, current.config);
		} else {
			def = this.registry.get(request.kind);
			if (request.id !== undefined) {
				const head = await this.getHead(scope, request.id);
				assertVersionMatch(head.updated_at, expectedVersion);
				if (head.kind !== request.kind) {
					throw new ValidationError(
						'Draft integration kind does not match the stored integration.',
					);
				}
				if (
					expectedVersion === undefined &&
					hasKeepMarker(request.config, this.registry.secretPathsOf(head.kind))
				) {
					throw new PreconditionFailedError(
						'Testing a draft with retained secrets requires the integration ETag in If-Match.',
					);
				}
				// Resolve retained credentials from the immutable version named by the checked head.
				const current = await this.loadCurrent(scope, head);
				const stored = await this.seal(scope, head.id, def, request.config, current.config);
				resolved = await this.open(scope, head.id, def, stored);
			} else {
				// New drafts use an in-memory codec so testing does not require persistence.
				const resolutionContext = this.secretResolutionContext(scope);
				const transient = transientSealer(
					(ref) => this.storeReference(ref, resolutionContext),
					(ref, at) => this.resolveReference(ref, at, resolutionContext),
				);
				const stored = await sealConfig({
					schema: def.configSchema,
					paths: this.registry.secretPathsOf(def.kind),
					authoring: request.config,
					seal: transient,
					check: def.validate?.bind(def),
				});
				resolved = await openConfig({
					stored,
					paths: this.registry.secretPathsOf(def.kind),
					open: transient,
				});
			}
		}
		if (!def.testConnection && !def.databaseBrowse && !def.objectBrowse) {
			throw new ValidationError(`Integration kind "${def.kind}" does not support testing.`);
		}
		const probe = this.probe;
		if (!probe) {
			throw new ValidationError('Connection testing is not enabled on this deployment.');
		}
		// Never surface the Zod issues here — the resolved config is plaintext.
		const parsed = def.configSchema.safeParse(resolved);
		if (!parsed.success) {
			throw new ValidationError(
				`Stored config no longer matches kind "${def.kind}" — edit and re-save it.`,
			);
		}
		if (def.packageRegistry && def.testConnection) {
			let packageRegistryCredentials: PackageRegistryCredentials;
			try {
				packageRegistryCredentials = await this.resolvePackageCredentials(
					def.packageRegistry.source(parsed.data),
					async () => objectContext?.federation?.credentials,
					options.signal,
				);
			} catch (err) {
				if (options.signal?.aborted) {
					throw new DOMException('The connection test was cancelled.', 'AbortError');
				}
				if (err instanceof UnavailableError) return { ok: false, details: err.message };
				const timedOut = err instanceof DOMException && err.name === 'TimeoutError';
				return {
					ok: false,
					details: timedOut
						? 'Package registry authentication timed out.'
						: 'Package registry authentication failed.',
				};
			}
			if (options.signal?.aborted) {
				throw new DOMException('The connection test was cancelled.', 'AbortError');
			}
			return def.testConnection(parsed.data, probe, { ...options, packageRegistryCredentials });
		}
		if (def.testConnection) return def.testConnection(parsed.data, probe, options);
		if (def.databaseBrowse) {
			const blocker = this.databaseTestGate?.({ kind: def.kind, config: parsed.data });
			if (blocker?.ready === false) return { ok: false, details: blocker.reason };
			const verdict = def.databaseBrowse.available(parsed.data);
			if (!verdict.ok) return { ok: false, details: verdict.reason };
			const source = def.databaseBrowse.source(parsed.data);
			const tester = this.databaseTesters[source.provider];
			if (!tester || tester.provider !== source.provider) {
				throw new ValidationError('Database connection testing is not enabled on this deployment.');
			}
			if (!this.databaseTestBudget.consume('test')) {
				throw new ResourceExhaustedError('Too many integration requests — try again in a minute.');
			}
			try {
				return await tester.testConnection(source, { signal: options.signal });
			} catch {
				return { ok: false, details: 'Database connection test failed.' };
			}
		}
		if (!objectContext) {
			throw new ValidationError('Object-store connection testing requires a user context.');
		}
		const objectBrowse = def.objectBrowse!;
		const source = objectBrowse.source(parsed.data);
		const browser = this.browserFor(source.provider);
		if (!browser) {
			throw new ValidationError(
				'Object-store connection testing is not enabled on this deployment.',
			);
		}
		const startedAt = performance.now();
		const metadata = OBJECT_BROWSE_PROVIDER_METADATA[source.provider];
		try {
			const capability = await browser.capability(source, objectContext);
			if (!capability.available) {
				return {
					ok: false,
					latency_ms: Math.round(performance.now() - startedAt),
					details: capability.reason ?? 'object-store access is unavailable',
				};
			}
			if (source.configured_bucket) {
				await browser.listObjects(source, objectContext, {
					bucket: source.configured_bucket,
					limit: 1,
				});
			} else {
				await browser.listBuckets(source, objectContext, { limit: 1 });
			}
			return {
				ok: true,
				latency_ms: Math.round(performance.now() - startedAt),
				details: source.configured_bucket
					? `${metadata.root_kind} reachable`
					: `${metadata.root_kind} discovery succeeded`,
			};
		} catch (error) {
			return {
				ok: false,
				latency_ms: Math.round(performance.now() - startedAt),
				details: objectTestFailure(error, metadata.root_kind),
			};
		}
	}

	queryReadiness(request: QueryReadinessRequest): QueryReadinessCheck[] {
		const def = this.registry.get(request.kind);
		const readiness = def.query?.readiness;
		if (!readiness) {
			throw new ValidationError(
				`Integration kind "${request.kind}" does not expose SQL readiness checks.`,
			);
		}
		const parsed = parseAuthoringWithPlaceholders({
			schema: def.configSchema,
			paths: this.registry.secretPathsOf(def.kind),
			authoring: request.config,
			check: def.validate?.bind(def),
		});
		const gate = this.queryGateBlocker(request.kind, parsed);
		return [...(gate ? [gate] : []), ...readiness(parsed)];
	}

	// Auth method and TLS settings are enough to decide availability without opening secrets.
	async browseCapability(
		scope: IntegrationScope,
		id: IntegrationId,
		objectContext?: ObjectBrowseContext,
		profiles?: PersonalOAuthProfiles,
	): Promise<BrowseCapabilityResult> {
		const head = await this.getHead(scope, id);
		const state = { current_version: head.current_version, updated_at: head.updated_at };
		const def = this.registry.get(head.kind);
		const surfaces: BrowseCapabilityResult['surfaces'] = {};
		const tableAdapter = def.browse
			? this.browseProbe
			: def.databaseBrowse && this.databaseBrowsers[def.databaseBrowse.provider];
		if (def.browse || def.databaseBrowse) {
			surfaces.tables = tableAdapter
				? { available: false, preview: false }
				: unavailableTableCapability('Data browsing is not enabled on this deployment.');
		}
		if (def.objectBrowse) {
			surfaces.objects = unavailableObjectCapability(
				def.objectBrowse.provider,
				objectContext
					? 'Object browsing is not enabled on this deployment.'
					: 'Object browsing requires a user credential context.',
			);
		}
		const dialect = def.query?.dialect ?? 'duckdb';
		if (def.query) {
			surfaces.query = {
				available: false,
				dialect,
				...(!this.dataQuery ? { reason: 'Run SQL is not enabled on this deployment.' } : {}),
			};
		}
		const details: Pick<
			BrowseCapabilityResult,
			'preview_blocked' | 'personal_oauth_approved' | 'can_retry_with_federation'
		> = {};
		const compatibility = (reason?: string): BrowseCapabilityResult => ({
			...details,
			integration_kind: head.kind,
			metadata: surfaces.tables?.available ?? false,
			hub_preview: surfaces.tables?.preview ?? false,
			surfaces,
			...state,
			...(reason ? { reason } : {}),
		});
		const blocked = (
			code: NonNullable<BrowseCapabilityResult['blocked']>,
			reason: string,
		): BrowseCapabilityResult => {
			if (surfaces.tables) surfaces.tables = unavailableTableCapability(reason);
			if (surfaces.objects)
				surfaces.objects = unavailableObjectCapability(surfaces.objects.provider, reason);
			if (surfaces.query) surfaces.query = { available: false, dialect, reason };
			return { ...compatibility(reason), blocked: code };
		};
		if (!head.enabled) return blocked('disabled', `Integration "${head.name}" is disabled.`);
		const supportsBrowse = surfaces.tables || surfaces.objects || surfaces.query;
		const unsupported = `Integration kind "${head.kind}" does not support browsing.`;
		if (!supportsBrowse && !def.personalOAuthStatus && !def.resolveRequirements) {
			return compatibility(unsupported);
		}
		const { config } = await this.loadCurrent(scope, head);
		const parsed = parseStoredWithPlaceholders({
			schema: def.configSchema,
			paths: this.registry.secretPathsOf(head.kind),
			stored: config,
		});
		if (parsed === undefined) {
			return blocked(
				'invalid_connection',
				`The stored config no longer matches kind "${head.kind}" — edit and re-save it.`,
			);
		}
		const personal = def.personalOAuthStatus?.(parsed, profiles);
		if (personal) {
			surfaces.personal_sign_in = true;
			details.personal_oauth_approved = personal === 'approved';
		}
		if (def.resolveRequirements) surfaces.notebook_requirements = def.resolveRequirements(parsed);
		if (!supportsBrowse) return compatibility(unsupported);
		if (def.browse && this.browseProbe) {
			const verdict = def.browse.available(parsed);
			let preview = verdict.ok && verdict.preview !== false && def.browse.previewRows !== undefined;
			const runtime = verdict.ok && !preview ? def.preview?.available(parsed) : undefined;
			if (runtime?.ok) {
				const status = this.dataPreview?.availability(runtime.programs) ?? 'missing';
				preview = status === 'ready';
				if (!preview)
					details.preview_blocked =
						status === 'missing' ? 'missing_preview_runtime' : 'preview_runtime_unavailable';
			}
			surfaces.tables = verdict.ok
				? { available: true, preview }
				: unavailableTableCapability(verdict.reason);
		}
		if (def.databaseBrowse) {
			const browser = this.databaseBrowsers[def.databaseBrowse.provider];
			if (browser) {
				const gate = this.queryGateBlocker(head.kind, parsed);
				const verdict = gate
					? { ok: false as const, reason: gate.reason }
					: def.databaseBrowse.available(parsed);
				surfaces.tables = verdict.ok
					? { available: true, preview: browser.preview }
					: unavailableTableCapability(verdict.reason);
			}
		}
		if (def.objectBrowse && objectContext) {
			const source = def.objectBrowse.source(parsed);
			const browser = this.browserFor(source.provider);
			if (browser) {
				surfaces.objects = await this.guardObjectBrowse(() =>
					browser.capability(source, objectContext),
				);
				if (
					!surfaces.objects.available &&
					source.provider === 's3' &&
					source.auth.method === 'ambient' &&
					!objectContext.federation
				)
					details.can_retry_with_federation = true;
			}
		}
		if (def.query && this.dataQuery) {
			const gate = this.queryGateBlocker(head.kind, parsed);
			const verdict = gate
				? { ok: false as const, reason: gate.reason }
				: def.query.available(parsed);
			surfaces.query =
				verdict.ok && this.dataQuery.supports(def.query.engine ?? 'duckdb-wasm')
					? { available: true, dialect }
					: {
							available: false,
							dialect,
							reason: verdict.ok ? 'The required query engine is not installed.' : verdict.reason,
						};
		}
		const anySurfaceAvailable =
			(surfaces.tables?.available ?? false) ||
			(surfaces.objects?.available ?? false) ||
			(surfaces.query?.available ?? false);
		return compatibility(
			anySurfaceAvailable
				? undefined
				: (surfaces.tables?.reason ?? surfaces.objects?.reason ?? surfaces.query?.reason),
		);
	}

	async browseNamespaces(
		scope: IntegrationScope,
		id: IntegrationId,
		request: BrowseNamespacesRequest,
	): Promise<BrowsePage<string[]>> {
		const { browse, config, probe } = await this.openBrowse(scope, id);
		return browse.listNamespaces(config, probe, request);
	}

	async browseTables(
		scope: IntegrationScope,
		id: IntegrationId,
		namespace: string[],
		request: BrowsePageRequest,
	): Promise<BrowsePage<string>> {
		const { browse, config, probe } = await this.openBrowse(scope, id);
		return browse.listTables(config, probe, namespace, request);
	}

	async browseTableSchema(
		scope: IntegrationScope,
		id: IntegrationId,
		namespace: string[],
		table: string,
		request?: Pick<TablePreviewRequest, 'query_user' | 'signal'>,
	): Promise<TableSchema> {
		const { head, browse, config, probe } = await this.openBrowse(scope, id);
		const schema = await browse.getTableSchema(config, probe, namespace, table, request);
		return { ...schema, snippet: browse.snippet(head.name, namespace, table) };
	}

	async browseTablePreview(
		scope: IntegrationScope,
		id: IntegrationId,
		projectId: ProjectId,
		principal: { userId: UserId; email: string },
		sessionId: SessionId,
		namespace: string[],
		table: string,
		request: TablePreviewRequest,
		credentialVars?: PreviewCredentialVars,
	): Promise<TablePreview> {
		const { head, def, version, browse, config, probe } = await this.openBrowse(scope, id);
		request.signal?.throwIfAborted();
		if (browse.previewRows) return browse.previewRows(config, probe, namespace, table, request);
		if (!def.preview || !this.dataPreview) {
			throw new ValidationError(
				'This integration does not support row preview on this deployment.',
			);
		}
		const verdict = def.preview.available(config);
		if (!verdict.ok) {
			throw new ValidationError(
				`Integration "${head.name}" cannot preview rows: ${verdict.reason}.`,
			);
		}
		if (!this.dataPreview.available(verdict.programs)) {
			throw new ValidationError(
				'This integration does not support row preview on this deployment.',
			);
		}
		const programs = def.preview.programs({
			config,
			integration: {
				id: head.id,
				name: head.name,
				kind: head.kind,
				version: version.version,
			},
			projectId,
			principal,
			sessionId,
			namespace,
			table,
			limit: request.limit,
			credentialVars,
		});
		if (!this.dataPreview.available(availabilityForPrograms(programs))) {
			throw new ValidationError(
				'This integration does not support row preview on this deployment.',
			);
		}
		return this.dataPreview.preview(principal.userId, programs, request.signal);
	}

	async runDataQuery(
		scope: IntegrationScope,
		id: IntegrationId,
		projectId: ProjectId,
		principal: { userId: UserId; email: string },
		sessionId: SessionId,
		sql: string,
		signal?: AbortSignal,
	): Promise<DataQueryResult> {
		if (!this.dataQuery) {
			throw new ValidationError('Run SQL is not enabled on this deployment.');
		}
		const head = await this.getHead(scope, id);
		assertValidDataQuerySql(sql, head.kind);
		if (!head.enabled) throw new ValidationError(`Integration "${head.name}" is disabled.`);
		if (this.queryGate) {
			const { config } = await this.loadCurrent(scope, head);
			const parsed = parseStoredWithPlaceholders({
				schema: this.registry.get(head.kind).configSchema,
				paths: this.registry.secretPathsOf(head.kind),
				stored: config,
			});
			if (parsed === undefined) {
				throw new ValidationError(
					`The stored config no longer matches kind "${head.kind}" — edit and re-save it.`,
				);
			}
			const gate = this.queryGateBlocker(head.kind, parsed);
			if (gate) throw new ValidationError(gate.reason);
		}
		const workload = { kind: 'session', id: sessionId } as const;
		const rendered = await this.renderOne(scope, head, projectId, { workload, principal });
		const bundled = bundleIntegrations([rendered], workload);
		const opened = await this.openResolvedBrowse(scope, id);
		const query = opened.def.query;
		if (!query) {
			throw new ValidationError(`Integration kind "${head.kind}" does not support SQL queries.`);
		}
		const resolvedGate = this.queryGateBlocker(head.kind, opened.config);
		if (resolvedGate) throw new ValidationError(resolvedGate.reason);
		const verdict = query.available(opened.config);
		if (!verdict.ok) {
			throw new ValidationError(`Integration "${head.name}" cannot run SQL: ${verdict.reason}.`);
		}
		const integration = Object.freeze({ ...bundled.attachments[0] });
		const connection = Object.freeze({
			files: Object.freeze(bundled.files.map((file) => Object.freeze({ ...file }))),
			vars: Object.freeze({ ...bundled.vars }),
			integration,
			plan: Object.freeze(query.plan({ config: opened.config, integration })),
		});
		return this.dataQuery.query(
			principal.userId,
			{
				sql,
				connection,
			},
			signal,
		);
	}

	async browseObjectBuckets(
		scope: IntegrationScope,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectPageRequest,
	): Promise<ObjectPage<ObjectBucket>> {
		return this.runObjectBrowse(scope, id, context, (browser, source) =>
			browser.listBuckets(source, context, request),
		);
	}

	async browseObjects(
		scope: IntegrationScope,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectListRequest,
	): Promise<ObjectPage<ObjectEntry>> {
		return this.runObjectBrowse(scope, id, context, (browser, source) =>
			browser.listObjects(source, context, request),
		);
	}

	async searchObjects(
		scope: IntegrationScope,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectSearchRequest,
	): Promise<ObjectSearchPage> {
		return this.runObjectBrowse(scope, id, context, (browser, source) =>
			browser.searchObjects(source, context, request),
		);
	}

	async browseObjectDetail(
		scope: IntegrationScope,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectIdentity,
	): Promise<ObjectDetail> {
		return this.runObjectBrowse(scope, id, context, async (browser, source, name, snippet) => ({
			...(await browser.headObject(source, context, request)),
			snippet: snippet(name, request.bucket, request.key),
		}));
	}

	async browseObjectVersions(
		scope: IntegrationScope,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectVersionRequest,
	): Promise<ObjectPage<ObjectVersion>> {
		return this.runObjectBrowse(scope, id, context, (browser, source) =>
			browser.listVersions(source, context, request),
		);
	}

	async browseObjectPreview(
		scope: IntegrationScope,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectPreviewRequest,
	): Promise<ObjectPreview> {
		return this.runObjectBrowse(scope, id, context, (browser, source) =>
			browser.previewObject(source, context, request),
		);
	}

	putObject(
		scope: IntegrationScope,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectUploadRequest,
	): Promise<void> {
		return this.runObjectBrowse(scope, id, context, async (browser, source) => {
			if (
				!objectWriteAllowed(source, context) ||
				!browser.putObject ||
				!(await browser.capability(source, context)).write
			)
				throw new ForbiddenError('Object uploads are not enabled for this integration');
			await browser.putObject(source, context, request);
		});
	}

	async openObject(
		scope: IntegrationScope,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectOpenRequest,
	): Promise<ObjectBody> {
		return this.runObjectBrowse(scope, id, context, (browser, source) =>
			browser.openObject(source, context, request),
		);
	}

	private async runObjectBrowse<T>(
		scope: IntegrationScope,
		id: IntegrationId,
		context: ObjectBrowseContext,
		run: (
			browser: ObjectBrowser,
			source: ObjectStoreSource,
			name: string,
			snippet: (instanceName: string, bucket: string, key: string) => string,
		) => Promise<T>,
	): Promise<T> {
		const { head, def, config } = await this.openResolvedBrowse(scope, id);
		if (
			context.expected_integration_state &&
			context.expected_integration_state !== `${head.current_version}:${head.updated_at}`
		)
			throw new ConflictError('The integration changed; start a new upload');
		const objectBrowse = def.objectBrowse;
		if (!objectBrowse) {
			throw new ValidationError(
				`Integration kind "${head.kind}" does not support object browsing.`,
			);
		}
		const source = objectBrowse.source(config);
		const browser = this.browserFor(source.provider);
		if (!browser) throw new ValidationError('Object browsing is not enabled on this deployment.');
		return this.guardObjectBrowse(async () => {
			const capability = await browser.capability(source, context);
			if (!capability.available) {
				throw new ValidationError(
					capability.reason ?? 'This integration cannot be browsed as an object store.',
				);
			}
			return run(browser, source, head.name, objectBrowse.snippet);
		});
	}

	private browserFor<P extends ObjectStoreProvider>(provider: P): ObjectBrowser<P> | undefined {
		const browser = this.objectBrowsers[provider];
		return browser?.provider === provider ? browser : undefined;
	}

	private databaseBrowserFor(source: DatabaseSource): DatabaseBrowser | undefined {
		const browser = this.databaseBrowsers[source.provider];
		return browser?.provider === source.provider ? browser : undefined;
	}

	private async guardObjectBrowse<T>(run: () => Promise<T> | T): Promise<T> {
		try {
			return await run();
		} catch (err) {
			if (err instanceof ObjectBrowseError || err instanceof DomainError) throw err;
			throw new UnavailableError('The object-store request failed.');
		}
	}

	/**
	 * Shared preamble of every browse op: load, migrate, decrypt, re-validate,
	 * and gate — the same path `test('stored')` walks. Read-only throughout;
	 * browsing writes nothing to the bucket.
	 */
	private async openBrowse(scope: IntegrationScope, id: IntegrationId) {
		const preflightHead = await this.getHead(scope, id);
		const definition = this.registry.get(preflightHead.kind);
		if (definition.databaseBrowse) {
			const browser = this.databaseBrowsers[definition.databaseBrowse.provider];
			if (!browser) throw new ValidationError('Data browsing is not enabled on this deployment.');
			const { config } = await this.loadCurrent(scope, preflightHead);
			const placeholder = parseStoredWithPlaceholders({
				schema: definition.configSchema,
				paths: this.registry.secretPathsOf(preflightHead.kind),
				stored: config,
			});
			if (placeholder === undefined) {
				throw new ValidationError(
					`Integration kind "${preflightHead.kind}" has an invalid stored config.`,
				);
			}
			const gate = this.queryGateBlocker(preflightHead.kind, placeholder);
			if (gate) throw new ValidationError(gate.reason);
			const availability = definition.databaseBrowse.available(placeholder);
			if (!availability.ok) throw new ValidationError(availability.reason);
		}
		const { head, def, version, config: parsed } = await this.openResolvedBrowse(scope, id);
		if (def.databaseBrowse) {
			const verdict = def.databaseBrowse.available(parsed);
			if (!verdict.ok) {
				throw new ValidationError(
					`Integration "${head.name}" cannot be browsed: ${verdict.reason}.`,
				);
			}
			const source = def.databaseBrowse.source(parsed);
			const browser = this.databaseBrowserFor(source);
			if (!browser) throw new ValidationError('Data browsing is not enabled on this deployment.');
			const browse = {
				available: () => ({ ok: true as const }),
				listNamespaces: (
					_config: unknown,
					_probe: IntegrationProbe,
					request: BrowseNamespacesRequest,
				) => browser.listNamespaces(source, request),
				listTables: (
					_config: unknown,
					_probe: IntegrationProbe,
					namespace: string[],
					request: BrowsePageRequest,
				) => browser.listTables(source, namespace, request),
				getTableSchema: (
					_config: unknown,
					_probe: IntegrationProbe,
					namespace: string[],
					table: string,
					request?: Pick<TablePreviewRequest, 'signal'>,
				) => browser.getTableSchema(source, namespace, table, request),
				...(browser.preview
					? {
							previewRows: (
								_config: unknown,
								_probe: IntegrationProbe,
								namespace: string[],
								table: string,
								request: TablePreviewRequest,
							) => browser.previewRows(source, namespace, table, request),
						}
					: {}),
				snippet: def.databaseBrowse.snippet,
			};
			return { head, def, version, browse, config: parsed, probe: DATABASE_BROWSE_PROBE };
		}
		const probe = this.browseProbe;
		if (!probe) {
			throw new ValidationError('Data browsing is not enabled on this deployment.');
		}
		if (!def.browse) {
			throw new ValidationError(`Integration kind "${head.kind}" does not support browsing.`);
		}
		const verdict = def.browse.available(parsed);
		if (!verdict.ok) {
			throw new ValidationError(`Integration "${head.name}" cannot be browsed: ${verdict.reason}.`);
		}
		return { head, def, version, browse: def.browse, config: parsed, probe };
	}

	async assertChatIntegrationCurrent(
		scope: IntegrationScope,
		expected: IntegrationRecord,
		kind: 'mcp_server' | 'otlp_traces',
	) {
		const head = await this.getHead(scope, expected.id);
		if (
			head.kind !== kind ||
			!head.enabled ||
			head.updated_at !== expected.updated_at ||
			head.current_version !== expected.current_version
		) {
			throw new ValidationError(
				kind === 'mcp_server'
					? 'The MCP server configuration changed.'
					: 'The trace destination changed.',
			);
		}
	}

	async openChatTrace(
		scope: IntegrationScope,
		head: IntegrationRecord,
		endpoints: readonly string[],
	) {
		await this.assertChatIntegrationCurrent(scope, head, 'otlp_traces');
		const current = await this.loadCurrent(scope, head);
		const settings = parseStoredWithPlaceholders({
			schema: chatTraceConfig,
			paths: this.registry.secretPathsOf(head.kind),
			stored: current.config,
		});
		if (!settings) throw new ValidationError('Invalid stored trace destination.');
		if (!endpoints.includes(settings.destination.url))
			throw new ValidationError('Trace endpoint is unavailable.');
		return traceDestination(
			chatTraceConfig.parse(await this.open(scope, head.id, current.def, current.config)),
		);
	}

	async openChatServer(
		scope: IntegrationScope,
		head: IntegrationRecord,
		allowedEndpoints: readonly string[],
	) {
		await this.assertChatIntegrationCurrent(scope, head, 'mcp_server');
		const current = await this.loadCurrent(scope, head);
		const settings = mcpServerConfig.parse({ ...current.config, bearer_token: undefined });
		if (!settings.allowed_tools?.length) return settings;
		if (!allowedEndpoints.includes(settings.url))
			throw new ValidationError('MCP endpoint is unavailable.');
		const config = await this.open(scope, head.id, current.def, current.config);
		return mcpServerConfig.parse(config);
	}

	private async openResolvedBrowse(scope: IntegrationScope, id: IntegrationId) {
		const head = await this.getHead(scope, id);
		if (!head.enabled) throw new ValidationError(`Integration "${head.name}" is disabled.`);
		const { def, config, version } = await this.loadCurrent(scope, head);
		const resolved = await this.open(scope, head.id, def, config);
		const parsed = def.configSchema.safeParse(resolved);
		if (!parsed.success) {
			throw new ValidationError(
				`Stored config no longer matches kind "${def.kind}" — edit and re-save it.`,
			);
		}
		return { head, def, version, config: parsed.data };
	}

	/** `getHead`, but absence (or a tombstone) reads as undefined instead of a 404. */
	async findHead(
		scope: IntegrationScope,
		id: IntegrationId,
	): Promise<IntegrationRecord | undefined> {
		try {
			return await this.getHead(scope, id);
		} catch (err) {
			if (err instanceof NotFoundError) return undefined;
			throw err;
		}
	}

	/**
	 * Loads, decrypts, validates, and renders one enabled head into the given
	 * project's session. The storage scope and the render target are independent:
	 * an org-scoped instance still renders with the session's project id.
	 */
	async renderOne(
		scope: IntegrationScope,
		head: IntegrationRecord,
		renderProjectId: ProjectId,
		context: SessionRenderContext,
		resolutionOperation?: SecretResolutionContext['operation'],
	): Promise<RenderedIntegration> {
		const { def, version, config } = await this.loadCurrent(scope, head);
		const resolved = await this.open(scope, head.id, def, config, resolutionOperation);
		const parsed = def.configSchema.safeParse(resolved);
		if (!parsed.success) {
			// Never surface the Zod issues here — the resolved config is plaintext.
			throw new ValidationError(
				`Integration "${head.name}" has a stored config that no longer matches ` +
					`kind "${head.kind}" — edit and re-save it.`,
			);
		}
		// Outside the render try: credential errors are curated `UnavailableError`s
		// (or cancellations) whose status and message must reach the caller.
		const packageRegistryCredentials = def.packageRegistry
			? await this.resolvePackageCredentials(
					def.packageRegistry.source(parsed.data),
					context.resolveFederatedCredentials,
				)
			: undefined;
		let output: ReturnType<typeof def.render>;
		try {
			output = def.render({
				...(packageRegistryCredentials ? { packageRegistryCredentials } : {}),
				config: parsed.data,
				instanceName: head.name,
				projectId: renderProjectId,
				principal: context.principal,
				workload: context.workload,
				personalOAuth: context.workload.kind === 'session' ? context.personalOAuth : undefined,
			});
		} catch {
			throw new ValidationError(`Integration "${head.name}" could not be rendered.`);
		}
		return {
			id: head.id,
			name: head.name,
			kind: head.kind,
			version: version.version,
			scope: scope.projectId ? 'project' : 'org',
			requirements: def.resolveRequirements?.(parsed.data) ?? def.requirements,
			...(def.sharedEnvironment
				? {
						sharedEnvironment: {
							title: def.sharedEnvironment.title ?? def.title,
							ambientEnvToggle: hasAmbientEnv(parsed.data),
						},
					}
				: {}),
			output,
		};
	}

	private async resolvePackageCredentials(
		source: PackageRegistrySource,
		resolveFederatedCredentials?: SessionRenderContext['resolveFederatedCredentials'],
		signal?: AbortSignal,
	): Promise<PackageRegistryCredentials> {
		signal?.throwIfAborted();
		const probe = this.packageRegistryProbe;
		const provider = this.packageRegistryCredentials;
		if (!provider || !probe) {
			throw new UnavailableError(
				'Package registry authentication is unavailable on this deployment.',
			);
		}
		// Only `ambient` auth may trigger a workload-identity exchange.
		const federatedCredentials =
			source.auth.method === 'ambient'
				? await curatedCredentialError(
						async () => resolveFederatedCredentials?.(),
						'CodeArtifact could not obtain project AWS cloud access.',
					)
				: undefined;
		if (source.auth.method === 'ambient' && !federatedCredentials) {
			throw new UnavailableError('CodeArtifact requires project AWS cloud access.');
		}
		return curatedCredentialError(
			() =>
				provider.resolve(source, {
					probe,
					...(federatedCredentials
						? {
								federatedCredentials,
								federatedSourceIdentity: resolveFederatedCredentials?.sourceIdentity,
							}
						: {}),
					...(signal ? { signal } : {}),
				}),
			'Package registry authentication failed.',
		);
	}

	async listHeads(
		scope: IntegrationScope,
		options?: IntegrationListOptions,
		reapExpiredStages = false,
	): Promise<IntegrationRecord[]> {
		if (
			options?.maxHeads !== undefined &&
			(!Number.isSafeInteger(options.maxHeads) ||
				options.maxHeads < 1 ||
				options.maxHeads > MAX_INTEGRATIONS_PER_SCOPE)
		)
			throw new ValidationError('Invalid integration discovery budget');
		const prefix = scope.prefix;
		const instanceDirs: string[] = [];
		const limit = (options?.maxHeads ?? MAX_INTEGRATIONS_PER_SCOPE) + 2;
		for await (const page of iterateBucketPages(
			this.bucket,
			{ prefix, delimiter: '/', limit },
			options?.signal,
		)) {
			for (const dir of page.delimitedPrefixes) {
				if (dir.endsWith('/_names/')) continue;
				instanceDirs.push(dir);
				if (options?.maxHeads !== undefined && instanceDirs.length > options.maxHeads)
					throw new ResourceExhaustedError('Integration discovery budget exceeded');
			}
		}

		options?.reserveHeads?.(instanceDirs.length);
		const heads = await mapWithConcurrency(instanceDirs, BUCKET_SCAN_CONCURRENCY, async (dir) => {
			options?.signal?.throwIfAborted();
			const body = await this.bucket.get(`${dir}integration.json`);
			if (!body) return null; // deleted between list and get — skip
			const raw = await readStoredJson(body, `${dir}integration.json`);
			const rawId = dir.slice(prefix.length, -1);
			if (!IntegrationId.is(rawId)) throw new ValidationError(`Invalid integration path "${dir}".`);
			if (isTombstoned(raw)) {
				return reapExpiredStages ? this.reapExpiredStage(scope, rawId, body, raw) : null;
			}
			const head = parseStored(IntegrationRecordSchema, raw, body.key);
			this.assertHeadIdentity(scope, rawId, head);
			return head;
		});
		const liveHeads = heads.filter((h) => h !== null);
		if (liveHeads.length > MAX_INTEGRATIONS_PER_SCOPE) {
			throw new ResourceExhaustedError(
				`Integration limit exceeded ${scope.where} (${MAX_INTEGRATIONS_PER_SCOPE}).`,
			);
		}
		return liveHeads;
	}

	private async reapExpiredStage(
		scope: IntegrationScope,
		id: IntegrationId,
		body: BucketObjectBody,
		raw: unknown,
	) {
		const expiry = asRecord(raw)?.admission_expires_at;
		if (typeof expiry !== 'number' || expiry > Date.parse(this.now())) return null;
		const stage = parseStored(IntegrationRecordSchema, raw, body.key);
		this.assertHeadIdentity(scope, id, stage);
		if (stage.admission_expired !== true) {
			try {
				await this.bucket.put(body.key, JSON.stringify({ ...stage, admission_expired: true }), {
					onlyIfEtagMatches: body.etag,
				});
			} catch (error) {
				if (!(error instanceof PreconditionFailedError)) throw error;
				// Publication may have won the fence after this scan read the stage.
				return (await this.findHead(scope, id)) ?? null;
			}
		}
		await this.bucket.delete(scope.integration(id).version(1));
		await this.bucket.delete(body.key);
		return null;
	}

	private async getHead(scope: IntegrationScope, id: IntegrationId): Promise<IntegrationRecord> {
		const body = await this.bucket.get(scope.integration(id).head);
		if (!body) throw new NotFoundError(`Integration ${id} not found`);
		return this.parseHead(scope, id, await readStoredJson(body, scope.integration(id).head));
	}

	/** A tombstoned head is gone as far as every reader and writer is concerned. */
	private parseHead(scope: IntegrationScope, id: IntegrationId, raw: unknown): IntegrationRecord {
		if (isTombstoned(raw)) throw new NotFoundError(`Integration ${id} not found`);
		const head = parseStored(IntegrationRecordSchema, raw, `integration ${id}`);
		this.assertHeadIdentity(scope, id, head);
		return head;
	}

	private async getVersion(
		scope: IntegrationScope,
		head: IntegrationRecord,
		version: number,
		cache = true,
	): Promise<IntegrationVersionRecord> {
		const key = scope.integration(head.id).version(version);
		const cached = cache && this.versions.get(key);
		if (cached) {
			this.assertVersionIdentity(head, version, cached.record, key);
			return structuredClone(cached.record);
		}
		const body = await this.bucket.get(key);
		if (!body) throw new NotFoundError(`Integration ${head.id} version ${version} not found`);
		const record = await readStored(IntegrationVersionRecordSchema, body, key);
		// The record ENVELOPE version (distinct from the kind's schemaVersion):
		// interpreting a newer envelope with these semantics could mis-handle
		// fields it added. Older envelopes route through an upgrade seam here once
		// a v2 exists; v1 is the only shape so far.
		if (record.schema_version > CURRENT_INTEGRATION_CONFIG_VERSION) {
			throw new ValidationError(
				`Integration "${head.name}" version ${version} was written by a newer deployment ` +
					`(record schema v${record.schema_version}) and cannot be read here.`,
			);
		}
		this.assertVersionIdentity(head, version, record, key);
		if (!cache || body.size > this.versionCacheMaxBytes) return record;
		this.versions.set(key, { record, bytes: body.size });
		return structuredClone(record);
	}

	/**
	 * A head must match both its id and its scope: a project head carries that
	 * project's id, an org head carries none. A record reached through the wrong
	 * tier's path fails here rather than leaking across scopes.
	 */
	private assertHeadIdentity(
		scope: IntegrationScope,
		id: IntegrationId,
		head: IntegrationRecord,
	): void {
		if (head.id !== id || head.project_id !== scope.projectId) {
			throw new ValidationError(`Integration ${id} metadata does not match its storage path.`);
		}
		assertValidIntegrationName(head.name);
	}

	private assertVersionIdentity(
		head: IntegrationRecord,
		expectedVersion: number,
		record: IntegrationVersionRecord,
		key: string,
	): void {
		if (record.version !== expectedVersion || record.kind !== head.kind) {
			throw new ValidationError(
				`Integration "${head.name}" version metadata does not match "${key}".`,
			);
		}
	}

	/** Appends create-if-absent; concurrent writers retry at the next version. */
	private async appendVersion(
		scope: IntegrationScope,
		head: IntegrationRecord,
		record: Omit<IntegrationVersionRecord, 'version'>,
	): Promise<number> {
		let version = head.current_version + 1;
		const integrationPaths = scope.integration(head.id);
		return withCasRetry(
			this.bucket,
			async (cas) => {
				await cas.put(integrationPaths.version(version), JSON.stringify({ ...record, version }), {
					onlyIfNotExists: true,
				});
				return version;
			},
			{
				onConflict: () => {
					version += 1;
				},
			},
		);
	}

	private async assertNameFree(
		scope: IntegrationScope,
		name: string,
		reconciliation = false,
	): Promise<IntegrationRecord[]> {
		const heads = await this.listHeads(scope);
		if (heads.some((h) => h.name === name || h.rename_from === name)) {
			throw new (reconciliation ? ConflictError : ValidationError)(
				`An integration named "${name}" already exists ${scope.where}.`,
			);
		}
		return heads;
	}

	private async checkActiveSkills(
		scope: IntegrationScope,
		target: IntegrationRecord,
		config?: Record<string, unknown>,
	) {
		const names = new Set(
			(await this.readSkills(scope, target, config)).map((skill) => skill.name),
		);
		if (names.size === 0) return;
		const [project, org] = await Promise.all([
			scope.projectId ? this.listHeads(scope) : [],
			this.listHeads(ORG_SCOPE),
		]);
		const proposed = scope.projectId
			? [...project.filter((head) => head.id !== target.id), target]
			: project;
		await this.checkSkillConflicts(activeHeads(scope, proposed, org), target, names);
	}

	private async readSkills(
		scope: IntegrationScope,
		head: IntegrationRecord,
		config?: Record<string, unknown>,
	) {
		// A project manager may not have access to the conflicting integration's settings.
		try {
			const effective = config ?? (await this.loadCurrent(scope, head)).config;
			return agentContextConfig.parse(effective).skills ?? [];
		} catch {
			throw new UnavailableError('Could not check inherited skills.');
		}
	}

	private async checkSkillConflicts(
		active: ReturnType<typeof activeHeads>,
		target: IntegrationRecord,
		names: Set<string>,
		rename?: { proposed: IntegrationRecord; config?: Record<string, unknown> },
	) {
		const peers = active.filter(
			({ head }) =>
				head.kind === 'agent_context' &&
				(head.project_id !== target.project_id || head.id !== target.id),
		);
		await mapWithConcurrency(peers, BUCKET_SCAN_CONCURRENCY, async ({ scope, head }) => {
			const skills = await this.readSkills(
				scope,
				head,
				head === rename?.proposed ? rename.config : undefined,
			);
			if (skills.some((skill) => names.has(skill.name))) {
				throw new ValidationError(
					rename
						? 'Renaming this integration would cause a skill name conflict.'
						: 'Saving this integration would cause a skill name conflict.',
				);
			}
		});
	}

	private async checkReactivatedSkills(
		scope: IntegrationScope,
		project: IntegrationRecord[],
		oldName: string,
		proposed: IntegrationRecord,
		config?: Record<string, unknown>,
	) {
		const org = await this.listHeads(ORG_SCOPE);
		const restored = org.find(
			(head) => head.name === oldName && head.enabled && head.kind === 'agent_context',
		);
		if (!restored) return;

		const next = project.map((head) => (head.id === proposed.id ? proposed : head));
		const active = activeHeads(scope, next, org);
		if (!active.some(({ head }) => head.kind === 'agent_context' && head !== restored)) return;
		const names = new Set((await this.readSkills(ORG_SCOPE, restored)).map((skill) => skill.name));
		if (names.size === 0) return;
		await this.checkSkillConflicts(active, restored, names, { proposed, config });
	}

	private nameClaimConfig(scope: IntegrationScope, name: string) {
		return {
			bucket: this.bucket,
			key: scope.nameClaim(name),
			serialize: (holder: string | null) =>
				JSON.stringify({ integration_id: holder, claimed_at: this.now() }),
			parseHolder: (raw: unknown): IntegrationId | null => {
				const holder = asRecord(raw)?.integration_id;
				return IntegrationId.is(holder) ? holder : null;
			},
		};
	}

	// The claim is the atomic name arbiter; the earlier listing check is only a fast path.
	private async claimName(
		scope: IntegrationScope,
		name: string,
		id: IntegrationId,
		reconciliation = false,
	): Promise<void> {
		const claim = await acquireSingletonClaim(
			{
				...this.nameClaimConfig(scope, name),
				isHolderLive: async (holder) => {
					const holderId = IntegrationId.parse(holder);
					const key = scope.integration(holderId).head;
					const body = await this.bucket.get(key);
					if (!body) return false;
					const raw = await readStoredJson(body, key);
					// Wall-clock expiry alone cannot stop a pending publication CAS.
					if (
						isTombstoned(raw) &&
						(typeof raw.admission_expires_at !== 'number' || raw.admission_expired)
					)
						return false;
					const head = parseStored(IntegrationRecordSchema, raw, key);
					this.assertHeadIdentity(scope, holderId, head);
					return head.name === name || head.rename_from === name;
				},
			},
			id,
		);
		if (!claim.acquired) {
			throw new (reconciliation ? ConflictError : ValidationError)(
				`An integration named "${name}" already exists ${scope.where}.`,
			);
		}
	}

	private async releaseName(
		scope: IntegrationScope,
		name: string,
		id: IntegrationId,
	): Promise<void> {
		await releaseSingletonClaim(this.nameClaimConfig(scope, name), id);
	}

	private async loadCurrent(
		scope: IntegrationScope,
		head: IntegrationRecord,
	): Promise<{
		def: IntegrationDefinition;
		version: IntegrationVersionRecord;
		config: Record<string, unknown>;
	}> {
		const def = this.registry.get(head.kind);
		const version = await this.getVersion(scope, head, head.current_version);
		const config = this.migrated(head.name, def, version);
		// A secret box outside the kind's registered paths (e.g. a migration that
		// left a renamed field behind) would dodge redaction and leak ciphertext —
		// refuse the whole config instead.
		const strays = findStraySecretBoxes(config, this.registry.secretPathsOf(head.kind));
		if (strays.length > 0) {
			throw new ValidationError(
				`Integration "${head.name}" holds secret data at unregistered path(s) ` +
					`${strays.join(', ')} — its stored config does not match kind "${head.kind}". ` +
					'Edit and re-save it.',
			);
		}
		try {
			validateStoredConfig({
				schema: def.configSchema,
				paths: this.registry.secretPathsOf(head.kind),
				stored: config,
				check: def.validate?.bind(def),
			});
		} catch (err) {
			if (!(err instanceof ValidationError)) throw err;
			throw new ValidationError(
				`Integration "${head.name}" has a stored config that no longer matches ` +
					`kind "${head.kind}" — edit and re-save it.`,
			);
		}
		return { def, version, config };
	}

	/** Migrates a stored config through each missing kind schema version. */
	private migrated(
		name: string,
		def: IntegrationDefinition,
		record: IntegrationVersionRecord,
	): Record<string, unknown> {
		if (record.kind_schema_version > def.schemaVersion) {
			// A newer deployment wrote this shape; guessing at its semantics (or
			// stripping fields it added) is worse than refusing.
			throw new ValidationError(
				`Integration "${name}" was saved with ${def.kind} schema ` +
					`v${record.kind_schema_version}, newer than this deployment's v${def.schemaVersion}.`,
			);
		}
		if (record.kind_schema_version === def.schemaVersion) return record.config;
		if (!def.migrate) {
			throw new ValidationError(
				`Integration "${name}" was saved with ${def.kind} schema v${record.kind_schema_version}, ` +
					`but this deployment's v${def.schemaVersion} has no migration path — re-save it.`,
			);
		}
		let config: unknown = record.config;
		for (let from = record.kind_schema_version; from < def.schemaVersion; from++) {
			config = def.migrate(config, from);
		}
		if (!isRecord(config))
			throw new ValidationError('Stored integration config must be an object.');
		return config;
	}

	private async seal(
		scope: IntegrationScope,
		id: IntegrationId,
		def: IntegrationDefinition,
		authoring: Record<string, unknown>,
		previous?: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		const codec = this.codec;
		const contextFor = this.secretContext(scope, id);
		return sealConfig({
			schema: def.configSchema,
			paths: this.registry.secretPathsOf(def.kind),
			authoring,
			previous,
			check: def.validate?.bind(def),
			seal: {
				encrypt: async (plaintext, at): Promise<StoredSecretValue> => {
					if (!codec) {
						throw new ValidationError(
							'This integration has secret fields, but managed secrets are not ' +
								'configured on this deployment (set MARIMOHUB_SECRETS_KEK).',
						);
					}
					const envelope = await codec.encrypt(plaintext, { path: contextFor(at) });
					return { $secret: { kind: 'managed', envelope } };
				},
				reference: (ref) => this.storeReference(ref, this.secretResolutionContext(scope, id)),
			},
		});
	}

	private async open(
		scope: IntegrationScope,
		id: IntegrationId,
		def: IntegrationDefinition,
		stored: Record<string, unknown>,
		resolutionOperation?: SecretResolutionContext['operation'],
	): Promise<Record<string, unknown>> {
		const codec = this.codec;
		const contextFor = this.secretContext(scope, id);
		const resolutionContext = this.secretResolutionContext(scope, id);
		if (resolutionOperation) resolutionContext.operation = resolutionOperation;
		return openConfig({
			stored,
			paths: this.registry.secretPathsOf(def.kind),
			open: {
				decrypt: (envelope, at) => {
					if (!codec) {
						throw new ValidationError(
							'Cannot resolve secret fields: managed secrets are not configured ' +
								'on this deployment (set MARIMOHUB_SECRETS_KEK).',
						);
					}
					return codec.decrypt(envelope, { path: contextFor(at) });
				},
				resolve: (ref, at) => this.resolveReference(ref, at, resolutionContext),
			},
		});
	}

	private storeReference(
		ref: SecretRef,
		context: SecretResolutionContext,
	): Promise<StoredSecretValue> {
		const resolver = this.resolvers.get(ref.backend);
		if (!resolver) {
			throw new ValidationError(
				`Unknown secret backend "${ref.backend}" — no resolver is configured for it.`,
			);
		}
		try {
			resolver.authorize?.(ref, context);
		} catch {
			throw new ValidationError('Secret reference is not allowed for this integration scope.');
		}
		return Promise.resolve({
			$secret: { kind: 'reference', backend: ref.backend, locator: ref.locator },
		});
	}

	private async resolveReference(
		ref: SecretRef,
		at: string,
		context: SecretResolutionContext,
	): Promise<string> {
		const resolver = this.resolvers.get(ref.backend);
		if (!resolver) {
			throw new ValidationError(
				`Cannot resolve secret field "${at}": backend "${ref.backend}" is not configured.`,
			);
		}
		try {
			return await resolver.resolve(ref, context);
		} catch (err) {
			if (err instanceof SecretResolutionError && err.reason === 'forbidden') {
				// Persistent permission gap, not an outage: 422 so nobody retries it,
				// plus an operator trail since the fix is backend-side (e.g. IAM).
				logOperationalError(
					'secret_resolution_forbidden',
					{ operation: 'integration.secret.resolve', backend: ref.backend, field: at },
					err,
				);
				throw new ValidationError(
					`Secret backend "${ref.backend}" denied access to the secret for field "${at}". Check the deployment permissions and secret policy.`,
				);
			}
			if (err instanceof SecretResolutionError && err.reason !== 'unavailable') {
				throw new ValidationError(
					`Cannot resolve secret field "${at}" with backend "${ref.backend}".`,
				);
			}
			logOperationalError(
				'secret_resolution_failed',
				{ operation: 'integration.secret.resolve', backend: ref.backend, field: at },
				err,
			);
			throw new UnavailableError(`Secret backend "${ref.backend}" is temporarily unavailable.`);
		}
	}

	private secretResolutionContext(
		scope: IntegrationScope,
		integrationId?: IntegrationId,
	): SecretResolutionContext {
		const integration = integrationId === undefined ? {} : { integrationId };
		return scope.projectId === undefined
			? { scope: 'org', ...integration }
			: { scope: 'project', projectId: scope.projectId, ...integration };
	}

	/**
	 * Encryption context: head path + wildcard field path. Stable across version
	 * bumps and array reorders (never a concrete index or version number), unique
	 * per integration + field class — a leaked envelope cannot be replayed
	 * elsewhere (including across scopes: org and project head paths differ).
	 */
	private secretContext(scope: IntegrationScope, id: IntegrationId): (at: string) => string {
		const base = scope.integration(id).head;
		return (at) => `${base}#${at}`;
	}

	/** `config` must be the MIGRATED stored config (see `loadCurrent`), so the
	 *  current kind's secret paths line up and redaction cannot miss a moved field. */
	private toDetail(
		scope: IntegrationScope,
		head: IntegrationRecord,
		version: IntegrationVersionRecord,
		config: Record<string, unknown>,
	): IntegrationDetail {
		return {
			...toEntry(scope, head),
			config: redactConfig(config, this.registry.secretPathsOf(head.kind)),
			...(version.change_note ? { change_note: version.change_note } : {}),
		};
	}
}

/**
 * Project-tier facade. Reads (`list`, `resolveForSession`) always merge the org
 * tier in: org instances are inherited by every project, and a same-name
 * project instance — enabled or not — shadows the org one, making it both the
 * per-project override and the opt-out.
 */
export class ProjectIntegrationsStore implements ProjectIntegrationsService {
	private readonly store: ScopedIntegrationsStore;

	constructor(options: IntegrationsStoreOptions) {
		this.store = new ScopedIntegrationsStore(options);
	}

	planReconciliation(
		projectId: ProjectId,
		input: ReconcileIntegrationInput,
	): Promise<IntegrationReconciliationPlan> {
		return this.store.planReconciliation(projectId, input);
	}

	applyReconciliation(
		projectId: ProjectId,
		input: ReconcileIntegrationInput,
		expected: IntegrationPrecondition,
		actor: UserId,
	): Promise<IntegrationReconciliationResult> {
		return this.store.applyReconciliation(projectId, input, expected, actor);
	}

	listKinds(): KindDescriptor[] {
		return this.store.listKinds();
	}

	secretSources(): IntegrationSecretSources {
		return this.store.secretSources();
	}

	async list(projectId: ProjectId, options?: IntegrationListOptions): Promise<IntegrationEntry[]> {
		const scope = projectScope(projectId);
		const [projectEntries, orgEntries] = await this.projectAndOrgSummaries(scope, options);
		const projectNames = new Set(projectEntries.map((entry) => entry.name));
		return [
			...projectEntries,
			...orgEntries.map((entry) => ({
				...entry,
				...(projectNames.has(entry.name) ? { shadowed: true } : {}),
			})),
		].sort(
			(a, b) =>
				a.name.localeCompare(b.name) || (a.scope === b.scope ? 0 : a.scope === 'org' ? 1 : -1),
		);
	}

	private async projectAndOrgSummaries(scope: IntegrationScope, options?: IntegrationListOptions) {
		if (!options?.readMemo) {
			return Promise.all([
				this.store.summaries(scope, options),
				this.store.summaries(ORG_SCOPE, options),
			]);
		}

		// PromiseMemo retries rejected reads. An exhausted org budget applies to the whole scan.
		const org = await orgSummaryReads(options.readMemo).read([this, options.maxHeads], async () => {
			try {
				return await this.store.summaries(ORG_SCOPE, options);
			} catch (error) {
				if (error instanceof ResourceExhaustedError) return error;
				throw error;
			}
		});
		if (org instanceof ResourceExhaustedError) throw org;
		return [await this.store.summaries(scope, options), org] as const;
	}

	get(projectId: ProjectId, id: IntegrationId): Promise<IntegrationDetail> {
		return this.store.get(projectScope(projectId), id);
	}

	async getInheritedAgentDetail(
		projectId: ProjectId,
		id: IntegrationId,
	): Promise<IntegrationDetail> {
		const head = await this.store.findHead(ORG_SCOPE, id);
		if (
			head &&
			hasInheritedSettings(head) &&
			!(await this.isShadowed(projectScope(projectId), head.name))
		) {
			return this.store.detailForHead(ORG_SCOPE, head);
		}
		throw new NotFoundError('Inherited settings unavailable');
	}

	create(
		projectId: ProjectId,
		input: CreateIntegrationInput,
		actor: UserId,
		beforePublish?: (id: IntegrationId) => Promise<void>,
	): Promise<IntegrationDetail> {
		return this.store.create(projectScope(projectId), input, actor, { beforePublish });
	}

	update(
		projectId: ProjectId,
		id: IntegrationId,
		input: UpdateIntegrationInput,
		actor: UserId,
		expectedVersion?: string,
		publication?: IntegrationPublication,
	): Promise<IntegrationDetail> {
		return this.store.update(
			projectScope(projectId),
			id,
			input,
			actor,
			expectedVersion,
			publication,
		);
	}

	delete(projectId: ProjectId, id: IntegrationId, expectedVersion?: string): Promise<boolean> {
		return this.store.delete(projectScope(projectId), id, expectedVersion);
	}

	compareVersion(
		projectId: ProjectId,
		id: IntegrationId,
		version: number,
	): Promise<IntegrationComparison> {
		return this.store.compareVersion(projectScope(projectId), id, version);
	}

	restoreVersion(
		projectId: ProjectId,
		id: IntegrationId,
		version: number,
		credentials: RestoreCredentials,
		actor: UserId,
		expectedVersion: string,
		publication?: IntegrationPublication,
	): Promise<IntegrationDetail> {
		return this.store.restoreVersion(
			projectScope(projectId),
			id,
			version,
			credentials,
			actor,
			expectedVersion,
			publication,
		);
	}

	listVersions(
		projectId: ProjectId,
		id: IntegrationId,
		page?: IntegrationVersionPageRequest,
	): Promise<IntegrationVersionPage> {
		return this.store.listVersions(projectScope(projectId), id, page);
	}

	test(
		projectId: ProjectId,
		request: TestIntegrationRequest,
		objectContext?: ObjectBrowseContext,
		options?: IntegrationTestOptions,
	): Promise<TestResult> {
		return this.store.test(projectScope(projectId), request, objectContext, options);
	}

	queryReadiness(request: QueryReadinessRequest): QueryReadinessCheck[] {
		return this.store.queryReadiness(request);
	}

	copy(
		sourceProjectId: ProjectId,
		id: IntegrationId,
		targetProjectId: ProjectId,
		options: CopyIntegrationOptions,
		actor: UserId,
		beforePublish?: () => Promise<void>,
	): Promise<IntegrationDetail> {
		return this.store.copy(
			projectScope(sourceProjectId),
			id,
			projectScope(targetProjectId),
			options,
			actor,
			beforePublish,
		);
	}

	browseCapability(
		projectId: ProjectId,
		id: IntegrationId,
		objectContext?: ObjectBrowseContext,
		profiles?: PersonalOAuthProfiles,
	): Promise<BrowseCapabilityResult> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.browseCapability(scope, id, objectContext, profiles),
		);
	}

	browseNamespaces(
		projectId: ProjectId,
		id: IntegrationId,
		request: BrowseNamespacesRequest,
	): Promise<BrowsePage<string[]>> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.browseNamespaces(scope, id, request),
		);
	}

	browseTables(
		projectId: ProjectId,
		id: IntegrationId,
		namespace: string[],
		request: BrowsePageRequest,
	): Promise<BrowsePage<string>> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.browseTables(scope, id, namespace, request),
		);
	}

	browseTableSchema(
		projectId: ProjectId,
		id: IntegrationId,
		namespace: string[],
		table: string,
		request?: Pick<TablePreviewRequest, 'query_user' | 'signal'>,
	): Promise<TableSchema> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.browseTableSchema(scope, id, namespace, table, request),
		);
	}

	browseTablePreview(
		projectId: ProjectId,
		id: IntegrationId,
		principal: { userId: UserId; email: string },
		sessionId: SessionId,
		namespace: string[],
		table: string,
		request: TablePreviewRequest,
		credentialVars?: PreviewCredentialVars,
	): Promise<TablePreview> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.browseTablePreview(
				scope,
				id,
				projectId,
				principal,
				sessionId,
				namespace,
				table,
				request,
				credentialVars,
			),
		);
	}

	runDataQuery(
		projectId: ProjectId,
		id: IntegrationId,
		principal: { userId: UserId; email: string },
		sessionId: SessionId,
		sql: string,
		signal?: AbortSignal,
	): Promise<DataQueryResult> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.runDataQuery(scope, id, projectId, principal, sessionId, sql, signal),
		);
	}

	browseObjectBuckets(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectPageRequest,
	): Promise<ObjectPage<ObjectBucket>> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.browseObjectBuckets(scope, id, context, request),
		);
	}

	browseObjects(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectListRequest,
	): Promise<ObjectPage<ObjectEntry>> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.browseObjects(scope, id, context, request),
		);
	}

	searchObjects(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectSearchRequest,
	): Promise<ObjectSearchPage> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.searchObjects(scope, id, context, request),
		);
	}

	browseObjectDetail(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectIdentity,
	): Promise<ObjectDetail> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.browseObjectDetail(scope, id, context, request),
		);
	}

	browseObjectVersions(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectVersionRequest,
	): Promise<ObjectPage<ObjectVersion>> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.browseObjectVersions(scope, id, context, request),
		);
	}

	browseObjectPreview(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectPreviewRequest,
	): Promise<ObjectPreview> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.browseObjectPreview(scope, id, context, request),
		);
	}

	async putObject(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectUploadRequest,
	): Promise<void> {
		try {
			await this.withBrowseScope(projectId, id, (scope) =>
				this.store.putObject(scope, id, context, request),
			);
		} finally {
			if (!(request.body instanceof Uint8Array) && !request.body.locked)
				await request.body.cancel().catch(() => {});
		}
	}

	openObject(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectOpenRequest,
	): Promise<ObjectBody> {
		return this.withBrowseScope(projectId, id, (scope) =>
			this.store.openObject(scope, id, context, request),
		);
	}

	private async isShadowed(scope: IntegrationScope, orgName: string) {
		return (await this.store.listHeads(scope)).some((head) => head.name === orgName);
	}

	private async withBrowseScope<T>(
		projectId: ProjectId,
		id: IntegrationId,
		run: (scope: IntegrationScope) => Promise<T>,
	): Promise<T> {
		const scope = projectScope(projectId);
		if (await this.store.findHead(scope, id)) return run(scope);
		const org = await this.store.findHead(ORG_SCOPE, id);
		if (org && !(await this.isShadowed(scope, org.name))) return run(ORG_SCOPE);
		throw new NotFoundError(`Integration ${id} not found`);
	}

	private async activeIntegrations(projectId: ProjectId) {
		const scope = projectScope(projectId);
		const [project, org] = await Promise.all([
			this.store.listHeads(scope),
			this.store.listHeads(ORG_SCOPE),
		]);
		return activeHeads(scope, project, org);
	}

	async listChatTraceDestinations(projectId: ProjectId) {
		const active = await this.activeIntegrations(projectId);
		return active
			.filter(({ head }) => head.kind === 'otlp_traces')
			.map(({ head }) => ({
				id: head.id,
				revision: head.updated_at,
				open: async (endpoints: readonly string[]) => {
					const destination = await this.withBrowseScope(projectId, head.id, (scope) =>
						this.store.openChatTrace(scope, head, endpoints),
					);
					// Resolving an external secret may outlive an override or credential rotation.
					await this.withBrowseScope(projectId, head.id, (scope) =>
						this.store.assertChatIntegrationCurrent(scope, head, 'otlp_traces'),
					);
					return destination;
				},
			}));
	}

	async listChatServers(projectId: ProjectId) {
		const active = await this.activeIntegrations(projectId);
		return active
			.filter(({ head }) => head.kind === 'mcp_server')
			.map(({ head, scope }) => {
				const assertCurrent = () =>
					this.withBrowseScope(projectId, head.id, (scope) =>
						this.store.assertChatIntegrationCurrent(scope, head, 'mcp_server'),
					);
				return {
					id: head.id,
					scope: scope.projectId ? ('project' as const) : ('org' as const),
					name: head.name,
					revision: head.updated_at,
					assertCurrent,
					open: async (allowedEndpoints: readonly string[]) => {
						const settings = await this.withBrowseScope(projectId, head.id, (scope) =>
							this.store.openChatServer(scope, head, allowedEndpoints),
						);
						await assertCurrent();
						return settings;
					},
				};
			});
	}

	async resolveAgentContext(projectId: ProjectId) {
		const active = await this.activeIntegrations(projectId);
		const sources = await mapWithConcurrency(
			active.filter(({ head }) => head.kind === 'agent_context'),
			BUCKET_SCAN_CONCURRENCY,
			async ({ scope, head }): Promise<AgentContextSource> => ({
				id: head.id,
				version: head.current_version,
				name: head.name,
				kind: head.kind,
				scope: scope.projectId ? 'project' : 'org',
				config: (await this.store.detailForHead(scope, head)).config,
			}),
		);
		const { instructions, skills } = resolveAgentContext(sources);
		return { instructions, skills };
	}

	async resolveForSession(
		projectId: ProjectId,
		context: SessionRenderContext,
	): Promise<SessionRender | undefined> {
		const active = (await this.activeIntegrations(projectId)).filter(
			({ head }) => head.kind !== 'mcp_server' && head.kind !== 'otlp_traces',
		);
		if (active.length === 0) return undefined;

		const resolutionOperation = {};
		const rendered = await mapWithConcurrency(active, BUCKET_SCAN_CONCURRENCY, (item) =>
			this.store.renderOne(item.scope, item.head, projectId, context, resolutionOperation),
		);
		return bundleIntegrations(rendered, context.workload);
	}
}

/**
 * Org-tier facade: deployment-wide instances under `_system/integrations/`.
 * CRUD only — session rendering goes through `ProjectIntegrationsStore`, which
 * merges this tier into every project.
 */
export class OrgIntegrationsStore implements OrgIntegrationsService {
	private readonly store: ScopedIntegrationsStore;

	constructor(options: IntegrationsStoreOptions) {
		this.store = new ScopedIntegrationsStore(options);
	}

	listKinds(): KindDescriptor[] {
		return this.store.listKinds();
	}

	secretSources(): IntegrationSecretSources {
		return this.store.secretSources();
	}

	async list(): Promise<IntegrationEntry[]> {
		const entries = await this.store.summaries(ORG_SCOPE);
		return entries.sort((a, b) => a.name.localeCompare(b.name));
	}

	get(id: IntegrationId): Promise<IntegrationDetail> {
		return this.store.get(ORG_SCOPE, id);
	}

	create(input: CreateIntegrationInput, actor: UserId): Promise<IntegrationDetail> {
		return this.store.create(ORG_SCOPE, input, actor);
	}

	update(
		id: IntegrationId,
		input: UpdateIntegrationInput,
		actor: UserId,
		expectedVersion?: string,
	): Promise<IntegrationDetail> {
		return this.store.update(ORG_SCOPE, id, input, actor, expectedVersion);
	}

	delete(id: IntegrationId, expectedVersion?: string): Promise<boolean> {
		return this.store.delete(ORG_SCOPE, id, expectedVersion);
	}

	compareVersion(id: IntegrationId, version: number): Promise<IntegrationComparison> {
		return this.store.compareVersion(ORG_SCOPE, id, version);
	}

	restoreVersion(
		id: IntegrationId,
		version: number,
		credentials: RestoreCredentials,
		actor: UserId,
		expectedVersion: string,
		publication?: IntegrationPublication,
	): Promise<IntegrationDetail> {
		return this.store.restoreVersion(
			ORG_SCOPE,
			id,
			version,
			credentials,
			actor,
			expectedVersion,
			publication,
		);
	}

	listVersions(
		id: IntegrationId,
		page?: IntegrationVersionPageRequest,
	): Promise<IntegrationVersionPage> {
		return this.store.listVersions(ORG_SCOPE, id, page);
	}

	test(
		request: TestIntegrationRequest,
		objectContext?: ObjectBrowseContext,
		options?: IntegrationTestOptions,
	): Promise<TestResult> {
		return this.store.test(ORG_SCOPE, request, objectContext, options);
	}

	queryReadiness(request: QueryReadinessRequest): QueryReadinessCheck[] {
		return this.store.queryReadiness(request);
	}
}

function objectTestFailure(error: unknown, rootKind: 'bucket' | 'container'): string {
	if (!(error instanceof ObjectBrowseError)) return 'object-store request failed';
	switch (error.code) {
		case 'access_denied':
			return 'access denied';
		case 'not_found':
			return `${rootKind} not found`;
		case 'aborted':
			return 'object-store request timed out';
		case 'invalid_cursor':
		case 'precondition_failed':
		case 'range_not_satisfiable':
		case 'unavailable':
		case 'unsupported':
			return 'object store unavailable';
	}
}

function hasAmbientEnv(config: unknown): boolean {
	return typeof asRecord(config)?.ambient_env === 'boolean';
}

function toEntry(scope: IntegrationScope, head: IntegrationRecord): IntegrationEntry {
	return {
		id: head.id,
		kind: head.kind,
		name: head.name,
		enabled: head.enabled,
		current_version: head.current_version,
		created_by: head.created_by,
		created_at: head.created_at,
		updated_at: head.updated_at,
		scope: scope.projectId === undefined ? 'org' : 'project',
	};
}

/** In-memory seal/open pair used to validate unsaved configs. */
function transientSealer(
	reference: (ref: SecretRef) => Promise<StoredSecretValue>,
	resolve: (ref: SecretRef, at: string) => Promise<string>,
) {
	const values = new Map<string, string>();
	return {
		encrypt: (plaintext: string): Promise<StoredSecretValue> => {
			const ref = `transient-${values.size}`;
			values.set(ref, plaintext);
			return Promise.resolve({
				$secret: {
					kind: 'managed' as const,
					envelope: { kek_id: ref, alg: 'A256GCM' as const, iv: '', ciphertext: '' },
				},
			});
		},
		decrypt: (envelope: { kek_id: string }): Promise<string> => {
			const value = values.get(envelope.kek_id);
			if (value === undefined) {
				return Promise.reject(new ValidationError('Unknown transient secret reference.'));
			}
			return Promise.resolve(value);
		},
		reference: (ref: SecretRef) => reference(ref),
		resolve: (ref: SecretRef, at: string) => resolve(ref, at),
	};
}
