import type { TableSelection } from '@/lib/integrationBrowse';
import type { IntegrationEntry } from '@/types';

export const appKeys = {
	all: ['apps'] as const,
	lists: () => [...appKeys.all, 'list'] as const,
	projectAccess: (projectId: string) =>
		[...appKeys.lists(), 'project-access', { projectId }] as const,
	list: (projectId?: string, search = '') => [...appKeys.lists(), projectId, search] as const,
	details: (projectId: string) => [...appKeys.all, 'detail', projectId] as const,
	detail: (projectId: string, notebookId: string) =>
		[...appKeys.details(projectId), notebookId] as const,
};

interface ListQueryFilters {
	q?: string;
	status?: string;
	tag?: string;
	tag_namespace?: string;
}

export const userKeys = {
	all: ['user'] as const,
	me: () => [...userKeys.all, 'me'] as const,
	// `ids` is pre-sorted+deduped by the hook so the key is stable regardless of
	// the caller's ordering.
	resolve: (ids: readonly string[]) => [...userKeys.all, 'resolve', ids] as const,
	search: (query: string) => [...userKeys.all, 'search', query] as const,
	tokens: () => [...userKeys.all, 'tokens'] as const,
};

export const projectKeys = {
	all: ['projects'] as const,
	list: () => [...projectKeys.all, 'list'] as const,
	filteredList: (filters: ListQueryFilters) => [...projectKeys.list(), filters] as const,
	/** Unfiltered roster for dialog pickers; nested under `list` so list invalidation reaches it. */
	pickerList: () => [...projectKeys.all, 'list', 'all'] as const,
	detail: (projectId: string) => [...projectKeys.all, 'detail', projectId] as const,
	members: (projectId: string) => [...projectKeys.all, 'members', projectId] as const,
	alerts: (projectId: string) => [...projectKeys.all, 'alerts', projectId] as const,
	integrations: (projectId: string) => [...projectKeys.all, 'integrations', projectId] as const,
	integration: (projectId: string, integrationId: string) =>
		[...projectKeys.all, 'integrations', projectId, integrationId] as const,
	inheritedSettings: (pid: string, iid: string) =>
		[...projectKeys.integration(pid, iid), 'inherited-settings'] as const,
};

export type CatalogIntegration = Pick<IntegrationEntry, 'id' | 'current_version' | 'updated_at'>;

export const browseKeys = {
	all: ['browse'] as const,
	capability: (projectId: string, integrationId: string) =>
		[...browseKeys.all, projectId, integrationId, 'capability'] as const,
	/** Colocated with the key shape above so a change cannot silently break it. */
	isCapability: (key: readonly unknown[]) => key[0] === 'browse' && key[3] === 'capability',
	tableNotebookPrefix: (projectId: string, integrationId: string) =>
		[...browseKeys.all, projectId, integrationId, 'table-notebooks'] as const,
	tableNotebooks: (
		projectId: string,
		integrationId: string,
		userId: string | undefined,
		selection: TableSelection,
	) => [...browseKeys.tableNotebookPrefix(projectId, integrationId), userId, selection] as const,
	isTableNotebooks: (key: readonly unknown[]) =>
		key[0] === 'browse' && key[3] === 'table-notebooks',
	catalog: (projectId: string, entry: CatalogIntegration) =>
		[...browseKeys.all, projectId, entry.id, entry.current_version, entry.updated_at] as const,
	namespaces: (projectId: string, entry: CatalogIntegration, parent: readonly string[]) =>
		[...browseKeys.catalog(projectId, entry), 'namespaces', parent] as const,
	tables: (projectId: string, entry: CatalogIntegration, namespace: readonly string[]) =>
		[...browseKeys.catalog(projectId, entry), 'tables', namespace] as const,
	schema: (
		projectId: string,
		entry: CatalogIntegration,
		namespace: readonly string[],
		table: string,
	) => [...browseKeys.catalog(projectId, entry), 'schema', namespace, table] as const,
	querySchema: (
		projectId: string,
		integrationId: string,
		focusNamespace: readonly string[],
		focusTable: string,
	) =>
		[
			...browseKeys.all,
			projectId,
			integrationId,
			'query-schema',
			focusNamespace,
			focusTable,
		] as const,
	objectBuckets: (projectId: string, integrationId: string) =>
		[...browseKeys.all, projectId, integrationId, 'object-buckets'] as const,
	objects: (projectId: string, integrationId: string, bucket: string, prefix: string) =>
		[...browseKeys.all, projectId, integrationId, 'objects', bucket, prefix] as const,
	objectSearch: (
		projectId: string,
		integrationId: string,
		bucket: string,
		prefix: string,
		query: string,
	) =>
		[...browseKeys.all, projectId, integrationId, 'object-search', bucket, prefix, query] as const,
	objectDetail: (
		projectId: string,
		integrationId: string,
		bucket: string,
		key: string,
		versionId?: string,
	) =>
		[
			...browseKeys.all,
			projectId,
			integrationId,
			'object-detail',
			bucket,
			key,
			versionId ?? null,
		] as const,
	objectVersions: (projectId: string, integrationId: string, bucket: string, key: string) =>
		[...browseKeys.all, projectId, integrationId, 'object-versions', bucket, key] as const,
};

export const integrationKeys = {
	/** Deployment-wide catalog; kind schemas are static for a deployment. */
	kinds: () => ['integration-kinds'] as const,
	/** Org-wide instances (super-admin managed, inherited by every project). */
	org: () => ['org-integrations'] as const,
	orgDetail: (integrationId: string) => ['org-integrations', integrationId] as const,
};

export const notebookKeys = {
	all: ['notebooks'] as const,
	templates: () => [...notebookKeys.all, 'templates'] as const,
	list: (projectId: string) => [...notebookKeys.all, 'list', { projectId }] as const,
	filteredList: (projectId: string, filters: ListQueryFilters) =>
		[...notebookKeys.list(projectId), filters] as const,
	jobNavigation: (projectId: string) =>
		[...notebookKeys.list(projectId), 'job-navigation'] as const,
	detail: (projectId: string, notebookId: string) =>
		[...notebookKeys.all, 'detail', { projectId, notebookId }] as const,
	browserSource: (projectId: string, notebookId: string) =>
		[...notebookKeys.all, 'browser-source', { projectId, notebookId }] as const,
	sourceDrift: (projectId: string, notebookId: string) =>
		[...notebookKeys.all, 'source-drift', { projectId, notebookId }] as const,
	versions: (projectId: string, notebookId: string) =>
		[...notebookKeys.all, 'versions', { projectId, notebookId }] as const,
	version: (projectId: string, notebookId: string, versionId: string) =>
		[...notebookKeys.all, 'version', { projectId, notebookId, versionId }] as const,
	html: (projectId: string, notebookId: string, versionId?: string) =>
		[...notebookKeys.all, 'html', { projectId, notebookId, versionId: versionId ?? null }] as const,
};

export const jobKeys = {
	all: ['jobs'] as const,
	project: (pid: string) => [...jobKeys.all, 'project', pid] as const,
	list: (projectId: string, notebookId: string) =>
		[...jobKeys.all, 'list', { projectId, notebookId }] as const,
	runs: (projectId: string, notebookId: string, jobId: string) =>
		[...jobKeys.all, 'runs', { projectId, notebookId, jobId }] as const,
	run: (projectId: string, notebookId: string, jobId: string, runId: string) =>
		[...jobKeys.all, 'run', { projectId, notebookId, jobId, runId }] as const,
	runHtml: (projectId: string, notebookId: string, jobId: string, runId: string) =>
		[...jobKeys.all, 'run-html', { projectId, notebookId, jobId, runId }] as const,
	runLogs: (projectId: string, notebookId: string, jobId: string, runId: string) =>
		[...jobKeys.all, 'run-logs', { projectId, notebookId, jobId, runId }] as const,
	runFollow: (projectId: string, notebookId: string, jobId: string, runId: string) =>
		[...jobKeys.all, 'run-follow', { projectId, notebookId, jobId, runId }] as const,
};

export const previewKeys = {
	all: ['previews'] as const,
	list: (projectId: string, notebookId: string) =>
		[...previewKeys.all, 'list', { projectId, notebookId }] as const,
	detail: (projectId: string, notebookId: string, previewId: string) =>
		[...previewKeys.all, 'detail', { projectId, notebookId, previewId }] as const,
	sourceRefs: (projectId: string, notebookId: string, type: 'branch' | 'commit', query: string) =>
		[...previewKeys.all, 'source-refs', { projectId, notebookId, type, query }] as const,
	sessions: () => [...previewKeys.all, 'session'] as const,
	session: (
		userId: string,
		projectId: string,
		previewId: string,
		runtime?: { notebookId: string; sessionId: string; visitId?: string },
	) =>
		[
			...previewKeys.sessions(),
			{
				userId,
				projectId,
				previewId,
				notebookId: runtime?.notebookId ?? null,
				sessionId: runtime?.sessionId ?? null,
				visitId: runtime?.visitId ?? null,
			},
		] as const,
};

export const systemKeys = {
	all: ['system'] as const,
	version: () => [...systemKeys.all, 'version'] as const,
	capabilities: () => [...systemKeys.all, 'capabilities'] as const,
};

export interface AuditLogFilters {
	from: string;
	to: string;
	event: string;
	actor: string;
	projectId: string;
}

export const auditKeys = {
	all: ['audit-events'] as const,
	list: (filters: AuditLogFilters) => [...auditKeys.all, 'list', filters] as const,
};

export const adminKeys = {
	all: ['admin'] as const,
	users: () => [...adminKeys.all, 'users'] as const,
	runtime: () => [...adminKeys.all, 'runtime'] as const,
	migrations: () => [...adminKeys.all, 'migrations'] as const,
	config: () => [...adminKeys.all, 'config'] as const,
	policyAnalyzer: () => [...adminKeys.all, 'policy-analyzer'] as const,
};

export const sessionKeys = {
	all: ['sessions'] as const,
	detail: (sid: string) => [...sessionKeys.all, 'detail', sid] as const,
	listByProject: (projectId: string) => [...sessionKeys.all, 'list', { projectId }] as const,
	editor: (projectId: string, notebookId: string) =>
		[...sessionKeys.all, 'editor', { projectId, notebookId }] as const,
};
