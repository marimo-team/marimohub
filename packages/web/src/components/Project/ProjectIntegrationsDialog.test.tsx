import type { ReactNode } from 'react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import { ducklake } from '../../../../core/src/services/integrations/kinds/ducklake';
import { duckdbHttp } from '../../../../core/src/services/integrations/kinds/duckdbHttp';
import { sqlserver } from '../../../../core/src/services/integrations/kinds/sqlserver';
import { KEEP_SECRET } from '@/components/form/schema-form';
import { IntegrationEditor } from './IntegrationEditor';
import { IntegrationEditorGuard } from './IntegrationEditorGuard';
import { otlpLogs } from '../../../../core/src/services/integrations/kinds/logging';
import { snowflake } from '../../../../core/src/services/integrations/kinds/snowflake';
import { agentContext } from '../../../../core/src/services/integrations/kinds/agentContext';
import { icebergRest } from '../../../../core/src/services/integrations/kinds/icebergRest';
import { IntegrationRegistry } from '../../../../core/src/services/integrations/registry';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { toast, Toaster } from 'sonner';
import { OrgIntegrationsDialog, ProjectIntegrationsPanel } from './ProjectIntegrationsDialog';
import type { IntegrationDetail, IntegrationEntry, IntegrationKind, ProjectDetail } from '@/types';
import { inventoryKey } from '@/api/connectionInventory';
import { mcpServer } from '../../../../core/src/services/integrations/kinds/mcpServer';
import { chatTraces } from '../../../../core/src/services/integrations/kinds/chatTraces';
import { projectKeys, userKeys } from '@/api/queryKeys';
import { deferred } from '@/test/deferred';
import {
	createTestQueryClient,
	installRangeClientRects,
	jsonError,
	setupUser,
} from '@/test/render';

vi.mock('@/components/Notebook/VersionDiffView', () => ({
	default: ({ oldCode, newCode }: { oldCode: string; newCode: string }) => (
		<p>
			{oldCode} → {newCode}
		</p>
	),
}));

const PID = 'p_1';

const awsSecretSource = {
	backend: 'aws-sm',
	title: 'AWS Secrets Manager',
	locator_placeholder: 'Secret ID or ARN, optionally followed by #json-key',
	locator_help: 'Use secret-id-or-arn[#json-key].',
};

const project = (over: Partial<ProjectDetail> = {}): ProjectDetail =>
	({ id: PID, name: 'Demo', your_role: 'manager', ...over }) as ProjectDetail;

const postgresKind: IntegrationKind = {
	kind: 'postgres',
	title: 'Postgres',
	description: 'A postgres database',
	category: 'database',
	brand: { icon: 'postgresql', color: '#4169E1' },
	schema_version: 1,
	json_schema: {
		type: 'object',
		required: ['host'],
		properties: { host: { type: 'string' } },
	},
	ui_hints: {},
	supports_test: false,
	browse_surfaces: [],
	requirements: ['sqlalchemy>=2'],
	secret_sources: { inline: false, references: [] },
};

const customEnvKind: IntegrationKind = {
	kind: 'custom_env',
	title: 'Custom env vars',
	description: 'Arbitrary env vars injected into every session',
	category: 'other',
	brand: { color: '#64748B' },
	schema_version: 1,
	json_schema: { type: 'object', properties: {} },
	ui_hints: {},
	supports_test: true,
	browse_surfaces: [],
	requirements: [],
	secret_sources: { inline: false, references: [] },
};

const s3Kind = {
	...postgresKind,
	kind: 's3',
	title: 'S3',
	shared_environment: { group: 's3', title: 'S3', variables: 'shared AWS variables' },
};

const gcsKind = {
	...postgresKind,
	kind: 'gcs',
	shared_environment: {
		group: 'google',
		title: 'Google Cloud',
		variables: 'GOOGLE_APPLICATION_CREDENTIALS or GOOGLE_CLOUD_PROJECT',
	},
};

const secretKind: IntegrationKind = {
	...postgresKind,
	secret_sources: {
		inline: true,
		references: [awsSecretSource],
	},
	json_schema: {
		type: 'object',
		required: ['host', 'password'],
		properties: {
			host: { type: 'string' },
			password: {
				type: 'string',
				minLength: 1,
				'x-marimohub-secret': true,
			},
		},
	},
};

const clickhouseKind: IntegrationKind = {
	...postgresKind,
	kind: 'clickhouse',
	title: 'ClickHouse',
	secret_sources: { inline: false, references: [] },
	json_schema: {
		type: 'object',
		required: ['host'],
		properties: {
			host: { type: 'string' },
			port: { type: 'integer', default: 8443 },
			secure: { type: 'boolean', default: true },
			verify: { type: 'boolean', default: true },
			database: { type: 'string', default: 'default' },
			username: { type: 'string', default: 'default' },
			password: {
				type: 'string',
				minLength: 1,
				'x-marimohub-secret': true,
			},
		},
	},
};

const icebergRestKind: IntegrationKind = {
	...postgresKind,
	kind: 'iceberg_rest',
	title: 'Iceberg REST Catalog',
	category: 'catalog',
	json_schema: {
		type: 'object',
		properties: {
			headers: {
				type: 'object',
				additionalProperties: { type: 'string' },
				default: {},
			},
			extra_properties: {
				type: 'object',
				additionalProperties: { type: 'string' },
				default: {},
			},
		},
	},
};

const entry = (over: Partial<IntegrationEntry> = {}): IntegrationEntry => ({
	id: 'i_1',
	kind: 'postgres',
	name: 'prod-db',
	enabled: true,
	current_version: 1,
	created_by: 'u',
	created_at: '',
	updated_at: '',
	...over,
	scope: over.scope ?? 'project',
});

const s3Entry = (name: string, overrides: Partial<IntegrationEntry> = {}) => ({
	...entry({ id: name, kind: 's3', name, ...overrides }),
	ambient_env: true,
});

function ok(data: unknown, status = 200, headers: Record<string, string> = {}) {
	return Response.json(
		{ success: true, data },
		{
			status,
			headers: { 'content-type': 'application/json', ...headers },
		},
	);
}

function notFound() {
	return Response.json(
		{ success: false, error: { code: 'NOT_FOUND', message: 'disabled' } },
		{ status: 404 },
	);
}

function staleVersion() {
	return Response.json(
		{ success: false, error: { code: 'PRECONDITION_FAILED', message: 'Stale version' } },
		{ status: 412 },
	);
}

function rateLimited(retryAfter?: string) {
	return Response.json(
		{ success: false, error: { code: 'RESOURCE_EXHAUSTED', message: 'Too many requests' } },
		{ status: 429, headers: retryAfter ? { 'Retry-After': retryAfter } : {} },
	);
}

const denied = () =>
	Response.json(
		{ success: false, error: { code: 'FORBIDDEN', message: 'Access lost' } },
		{ status: 403 },
	);

function serverError() {
	return Response.json(
		{ success: false, error: { code: 'INTERNAL', message: 'boom' } },
		{ status: 500 },
	);
}

interface FetchOpts {
	probe?: () => Response | Promise<Response>;
	superAdmin?: boolean;
	dataAvailable?: boolean;
	versions?: (url: string) => Response;
	detailEtag?: string;
	skillRevision?: (version: number) => Response | Promise<Response>;
	inheritedSettings?: () => Promise<Response> | Response;
	kinds: IntegrationKind[] | null | 'error';
	entries: IntegrationEntry[] | null | 'error';
	details?: Record<string, IntegrationDetail>;
	patchError?: boolean | (() => Response);
	patch?: () => Promise<Response>;
	orgEntries?: IntegrationEntry[];
	inventory?: () => Response | Promise<Response>;
	/** A second project offered by the copy picker. */
	sourceProject?: { id: string; name: string; your_role: string; entries: IntegrationEntry[] };
	/** Serve the source project on a SECOND /projects page. */
	pagedProjects?: boolean;
	/** Every /projects page repeats the same next_cursor (a paging bug). */
	loopingProjects?: boolean;
	/** Delay the source project's detail (role) response. */
	slowRole?: boolean;
}

/** Routes the dialog's list, detail, and probe requests through one mock. */
function makeFetch({
	probe,
	superAdmin = false,
	dataAvailable = false,
	versions,
	detailEtag,
	skillRevision,
	inheritedSettings,
	kinds,
	entries,
	details = {},
	patchError = false,
	patch,
	orgEntries = [],
	inventory,
	sourceProject,
	pagedProjects = false,
	loopingProjects = false,
	slowRole = false,
}: FetchOpts) {
	let currentEntries = entries;
	const calls: {
		url: string;
		method: string;
		body: unknown;
		headers: Record<string, string>;
	}[] = [];
	const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? 'GET';
		const body = init?.body
			? (JSON.parse(init.body as string) as Record<string, unknown>)
			: undefined;
		const headers = Object.fromEntries(new Headers(init?.headers).entries());
		if (method !== 'GET') calls.push({ url, method, body, headers });

		if (url.endsWith('/api/v1/me')) return ok({ is_super_admin: superAdmin });
		if (url.endsWith('/api/v1/capabilities'))
			return ok({ data_browser: { available: dataAvailable, query: dataAvailable } });
		const revision = url.match(/\/versions\/(\d+)$/);
		if (revision && skillRevision) return skillRevision(Number(revision[1]));
		if (url.includes('/versions')) return versions?.(url) ?? notFound();
		if (url.includes('/api/v1/integrations/kinds')) {
			if (kinds === 'error') return serverError();
			return kinds === null ? notFound() : ok(kinds);
		}
		if (url.includes('/api/v1/integrations/inventory?')) return inventory?.() ?? notFound();
		if (url.includes('/api/v1/org/integrations')) {
			const detail = details[url.split('/').at(-1)!];
			if (method === 'GET' && detail)
				return ok(detail, 200, { ETag: JSON.stringify(detail.updated_at) });
			if (method === 'PATCH' || method === 'DELETE') return patch?.() ?? ok({ ...detail, ...body });
			if (method === 'POST' && url.includes('/query-readiness')) {
				return ok([
					{
						id: 'no-access-delegation',
						label: 'Set access delegation to none',
						ready: false,
						field: 'access_delegation',
						reason: 'delegation is unsupported',
					},
				]);
			}
			if (method === 'GET') return ok({ items: orgEntries, next_cursor: null });
			if (method === 'POST' && !url.includes('/test')) {
				return ok(
					{
						id: 'org_new',
						kind: body?.kind,
						name: body?.name,
						config: body?.config,
						enabled: true,
						current_version: 1,
						created_by: 'u',
						created_at: '',
						updated_at: '',
						scope: 'org',
					},
					201,
				);
			}
		}
		if (url.endsWith('/inherited-settings') && method === 'GET') {
			return inheritedSettings?.() ?? notFound();
		}
		if (url.includes(`/projects/${PID}/integrations/test`) && method === 'POST') {
			return probe?.() ?? ok({ ok: true, latency_ms: 5 });
		}
		if (url.includes(`/projects/${PID}/integrations/query-readiness`) && method === 'POST') {
			return ok([
				{
					id: 'no-access-delegation',
					label: 'Set access delegation to none',
					ready: false,
					field: 'access_delegation',
					reason: 'delegation is unsupported',
				},
				{
					id: 's3-storage',
					label: 'Switch Storage to the s3 scheme',
					ready: false,
					field: 'storage',
					reason: 's3 storage is required',
				},
				{
					id: 'guarded-s3-read-location',
					label: 'Add at least one guarded S3 read location',
					ready: false,
					field: 'storage',
					reason: 'a read location is required',
				},
			]);
		}
		if (
			(url.endsWith('/api/v1/projects') || url.includes('/api/v1/projects?')) &&
			method === 'GET'
		) {
			if (loopingProjects) {
				return ok({ items: [{ id: PID, name: 'Demo' }], next_cursor: 'stuck' });
			}
			if (pagedProjects && sourceProject) {
				return url.includes('cursor=')
					? ok({
							items: [{ id: sourceProject.id, name: sourceProject.name }],
							next_cursor: null,
						})
					: ok({ items: [{ id: PID, name: 'Demo' }], next_cursor: 'page-2' });
			}
			const items = [
				{ id: PID, name: 'Demo' },
				...(sourceProject ? [{ id: sourceProject.id, name: sourceProject.name }] : []),
			];
			return ok({ items, next_cursor: null });
		}
		if (sourceProject && url.endsWith(`/projects/${sourceProject.id}`) && method === 'GET') {
			if (slowRole) await new Promise((resolve) => setTimeout(resolve, 50));
			return ok({
				id: sourceProject.id,
				name: sourceProject.name,
				your_role: sourceProject.your_role,
			});
		}
		if (sourceProject && url.includes(`/projects/${sourceProject.id}/integrations`)) {
			return ok({ items: sourceProject.entries, next_cursor: null });
		}
		if (url.includes(`/projects/${PID}/integrations/copy`) && method === 'POST') {
			return ok(
				{
					id: 'copied_1',
					kind: 'postgres',
					name: body?.name,
					enabled: true,
					current_version: 1,
					created_by: 'u',
					created_at: '',
					updated_at: '',
					config: {},
				},
				201,
			);
		}
		if (url.includes(`/projects/${PID}/integrations/`)) {
			const iid = url.split(`/projects/${PID}/integrations/`)[1];
			const detail = details[iid];
			if (method === 'GET') {
				return detail
					? ok(detail, 200, { ETag: detailEtag ?? JSON.stringify(String(detail.current_version)) })
					: notFound();
			}
			if (method === 'PATCH') {
				if (patch) return patch();
				if (patchError) return typeof patchError === 'function' ? patchError() : serverError();
				const enabled = body?.enabled;
				if (typeof enabled === 'boolean' && Array.isArray(currentEntries)) {
					currentEntries = currentEntries.map((entry) =>
						entry.id === iid ? { ...entry, enabled } : entry,
					);
				}
				return ok({ ...detail, ...body });
			}
			if (method === 'DELETE') return ok(null);
		}
		if (url.includes(`/projects/${PID}/integrations`)) {
			if (method === 'GET') {
				if (currentEntries === 'error') return serverError();
				return currentEntries === null
					? notFound()
					: ok({ items: currentEntries, next_cursor: null });
			}
			if (method === 'POST') {
				return ok(
					{
						id: 'new_1',
						kind: body?.kind,
						name: body?.name,
						config: body?.config,
						enabled: true,
						current_version: 1,
						created_by: 'u',
						created_at: '',
						updated_at: '',
					},
					201,
				);
			}
		}
		throw new Error(`unexpected fetch: ${method} ${url}`);
	});
	vi.stubGlobal('fetch', impl);
	return calls;
}

function setup(
	overrides: Partial<React.ComponentProps<typeof ProjectIntegrationsPanel>> = {},
	fetchOpts: FetchOpts = { kinds: [postgresKind, customEnvKind], entries: [] },
	path = `/projects/${PID}/integrations`,
) {
	const calls = makeFetch(fetchOpts);
	const client = createTestQueryClient();
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>
			<MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
			<Toaster />
		</QueryClientProvider>
	);
	render(<ProjectIntegrationsPanel project={project()} {...overrides} />, { wrapper });
	return { calls, client };
}

beforeEach(() => {
	// jsdom has no matchMedia; Tooltip's mobile check needs it.
	vi.stubGlobal('matchMedia', (query: string) => ({
		matches: false,
		media: query,
		onchange: null,
		addEventListener: () => {},
		removeEventListener: () => {},
		addListener: () => {},
		removeListener: () => {},
		dispatchEvent: () => false,
	}));
	return installRangeClientRects();
});

afterEach(() => vi.unstubAllGlobals());

describe('integration validation findings', () => {
	it.each([false, true])(
		'keeps the advisory accurate after disabling a connection (failure=%s)',
		async (patchError) => {
			const user = setupUser();
			const { calls } = setup(
				{},
				{
					kinds: [s3Kind],
					entries: [s3Entry('notebooks'), s3Entry('metrics')],
					patchError,
				},
			);
			await screen.findByRole('status');
			const row = screen.getByText('metrics').closest('li')!;
			await user.click(within(row).getByRole('button', { name: 'Disable' }));
			await waitFor(() =>
				expect(calls).toContainEqual(
					expect.objectContaining({
						method: 'PATCH',
						body: { enabled: false },
					}),
				),
			);
			if (patchError) {
				await screen.findByText('boom');
				expect(screen.getByRole('status')).toHaveTextContent('notebooks, metrics');
				expect(within(row).getByRole('button', { name: 'Disable' })).toBeEnabled();
			} else {
				await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
				expect(within(row).getByRole('button', { name: 'Enable' })).toBeEnabled();
			}
		},
	);

	it('clears an unavailable-kind error after the integration is disabled', async () => {
		const user = setupUser();
		setup({}, { kinds: [], entries: [entry({ kind: 'removed', name: 'legacy' })] });
		expect(await screen.findByRole('alert')).toHaveTextContent('legacy (removed)');
		await user.click(screen.getByRole('button', { name: 'Disable' }));
		await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
		expect(screen.getByRole('button', { name: 'Enable' })).toBeEnabled();
	});

	it('renders warnings and errors from different rules without blocking management', async () => {
		setup(
			{},
			{
				kinds: [gcsKind],
				entries: [
					entry({ id: 'gcs_1', kind: 'gcs', name: 'lake' }),
					entry({ id: 'gcs_2', kind: 'gcs', name: 'archive' }),
					entry({ id: 'custom_1', kind: 'custom', name: 'legacy' }),
				],
			},
		);
		expect(await screen.findByRole('status')).toHaveTextContent(
			'Multiple Google Cloud connections',
		);
		expect(screen.getByRole('alert')).toHaveTextContent('legacy (custom)');
		expect(screen.getByRole('button', { name: 'Add integration' })).toBeEnabled();
		const row = screen.getByText('legacy').closest('li')!;
		expect(within(row).getByRole('button', { name: 'Disable' })).toBeEnabled();
	});

	it('includes inherited connections and stays visible when the list is filtered', async () => {
		const user = setupUser();
		setup(
			{},
			{
				kinds: [s3Kind],
				entries: [s3Entry('notebooks'), s3Entry('metrics', { scope: 'org' })],
			},
		);
		const note = await screen.findByRole('status');
		expect(note).toHaveTextContent('notebooks, metrics');
		expect(note).toHaveTextContent('Disable "Ambient env"');
		await user.type(screen.getByRole('searchbox'), 'notebooks');
		expect(screen.getAllByTestId('integration-row')).toHaveLength(1);
		expect(note).toBeVisible();
	});

	it('shows the ambient-env remedy only to managers', async () => {
		setup(
			{ project: project({ your_role: 'viewer' }) },
			{ kinds: [s3Kind], entries: [s3Entry('notebooks'), s3Entry('metrics')] },
		);
		const note = await screen.findByRole('status');
		expect(note).toHaveTextContent('notebooks, metrics');
		expect(note).not.toHaveTextContent('Disable "Ambient env"');
	});

	it.each([{ enabled: false }, { scope: 'org' as const, shadowed: true }])(
		'does not count inactive connections: %j',
		async (overrides) => {
			setup(
				{},
				{
					kinds: [s3Kind],
					entries: [s3Entry('notebooks'), s3Entry('metrics', overrides)],
				},
			);
			await screen.findByText('notebooks');
			expect(screen.queryByRole('status')).not.toBeInTheDocument();
		},
	);
});

describe('Project integrations page editor', () => {
	it('creates in a modal and returns focus to the page action', async () => {
		const user = setupUser();
		const { calls } = setup({ modalEditor: true }, { kinds: [postgresKind], entries: [] });
		const trigger = await screen.findByRole('button', { name: 'Add integration' });
		await user.click(trigger);
		const catalog = await screen.findByRole('dialog', { name: 'Add integration' });
		await user.click(within(catalog).getByText('Postgres'));
		const editor = await screen.findByRole('dialog', { name: 'Add Postgres' });
		await user.type(within(editor).getByLabelText('Name'), 'prod');
		await user.type(within(editor).getByLabelText('Host'), 'db.internal');
		await user.click(within(editor).getByRole('button', { name: 'Add integration' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
		expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
			kind: 'postgres',
			name: 'prod',
			config: { host: 'db.internal' },
		});
		await waitFor(() => expect(trigger).toHaveFocus());
		expect(screen.getByText('No integrations yet.')).toBeVisible();
	});
});

describe('ambient env editor hint', () => {
	const ambientKind = (kind: string, ambientDefault: boolean): IntegrationKind => ({
		...postgresKind,
		kind,
		title: kind.toUpperCase(),
		json_schema: {
			type: 'object',
			required: ['host'],
			properties: {
				host: { type: 'string' },
				ambient_env: { type: 'boolean', default: ambientDefault },
			},
		},
	});

	it.each([
		['gcs', true, true],
		['bigquery', false, false],
		['postgres', null, false],
	] as const)(
		'for %s (ambient_env default %s) shows the hint: %s',
		async (kind, ambient, shown) => {
			const user = setupUser();
			setup(
				{},
				{
					kinds: [ambient === null ? { ...postgresKind, kind } : ambientKind(kind, ambient)],
					entries: [],
				},
			);
			await user.click(await screen.findByRole('button', { name: 'Add integration' }));
			await user.click(await screen.findByText(ambient === null ? 'Postgres' : kind.toUpperCase()));
			await screen.findByLabelText('Name');
			const hint = screen.queryByText(/If other connections export the same variables/);
			if (shown) expect(hint).toHaveTextContent('Disable "Ambient env"');
			else expect(hint).not.toBeInTheDocument();
		},
	);
});

describe('ProjectIntegrationsPanel — disabled deployment', () => {
	it('shows a disabled message when the kinds/list routes 404', async () => {
		setup({}, { kinds: null, entries: null });
		expect(
			await screen.findByText('Integrations are not enabled on this deployment.'),
		).toBeInTheDocument();
	});
});

describe('ProjectIntegrationsPanel — query failures', () => {
	it('a failed kinds query shows an error instead of a permanent skeleton', async () => {
		setup({}, { kinds: 'error', entries: [entry({ kind: 'custom' })] });
		expect(await screen.findByText(/Could not load integrations/)).toBeInTheDocument();
		expect(screen.queryByText('Integration kinds unavailable')).not.toBeInTheDocument();
		expect(screen.queryByRole('status')).not.toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Retry integrations' })).toBeEnabled();
	});

	it('a failed list query shows an error instead of a permanent skeleton', async () => {
		setup({}, { kinds: [postgresKind], entries: 'error' });
		expect(await screen.findByText(/Could not load integrations/)).toBeInTheDocument();
	});
});

describe('ProjectIntegrationsPanel — kind catalog', () => {
	it("shows each kind's declared notebook packages on its card", async () => {
		setup({}, { kinds: [postgresKind, customEnvKind], entries: [] });
		await setupUser().click(await screen.findByRole('button', { name: /Add integration/ }));
		expect(await screen.findByText(/Notebook packages:/)).toBeInTheDocument();
		expect(screen.getByText('sqlalchemy>=2')).toBeInTheDocument();
	});

	it('searches a catalog of 30 kinds by title', async () => {
		const user = setupUser();
		const kinds = Array.from({ length: 30 }, (_, index) => ({
			...postgresKind,
			kind: `warehouse_${index}`,
			title: `Warehouse ${index}`,
		}));
		setup({}, { kinds, entries: [] });

		await user.click(await screen.findByRole('button', { name: /Add integration/i }));
		expect(await screen.findAllByTestId('kind-card')).toHaveLength(30);
		await user.type(screen.getByRole('searchbox', { name: 'Search integration catalog' }), '29');

		expect(screen.getAllByTestId('kind-card')).toHaveLength(1);
		expect(screen.getByText('Warehouse 29')).toBeInTheDocument();
	});

	it('filters the catalog by category and clears empty results', async () => {
		const user = setupUser();
		setup({}, { kinds: [postgresKind, customEnvKind], entries: [] });

		await user.click(await screen.findByRole('button', { name: /Add integration/i }));
		await user.click(await screen.findByRole('button', { name: 'Other 1' }));
		expect(screen.getAllByTestId('kind-card')).toHaveLength(1);
		expect(screen.getByText('Custom env vars')).toBeInTheDocument();
		expect(screen.queryByText('Postgres')).not.toBeInTheDocument();

		await user.type(
			screen.getByRole('searchbox', { name: 'Search integration catalog' }),
			'missing',
		);
		expect(await screen.findByText('No matching integration types')).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Clear Filters' }));
		expect(screen.getAllByTestId('kind-card')).toHaveLength(2);
	});
});

describe('ProjectIntegrationsPanel — list view', () => {
	it('renders rows with name, kind title, and a disabled badge', async () => {
		setup(
			{},
			{
				kinds: [postgresKind, customEnvKind],
				entries: [
					entry(),
					entry({ id: 'i_2', kind: 'custom_env', name: 'extra-env', enabled: false }),
				],
			},
		);
		const rows = await screen.findAllByTestId('integration-row');
		expect(rows).toHaveLength(2);

		expect(screen.getByText('prod-db')).toBeInTheDocument();
		expect(screen.getByText(/Postgres/)).toBeInTheDocument();
		expect(screen.getByText('extra-env')).toBeInTheDocument();
		expect(screen.getByText(/Custom env vars/)).toBeInTheDocument();
		expect(screen.getByText('disabled')).toBeInTheDocument();
	});

	it('hides Add/Edit/Delete controls for a non-manager viewer', async () => {
		setup(
			{ project: project({ your_role: 'viewer' }) },
			{ kinds: [postgresKind], entries: [entry()] },
		);
		await screen.findByTestId('integration-row');
		expect(screen.queryByRole('button', { name: /add integration/i })).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /edit prod-db/i })).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /delete prod-db/i })).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /disable/i })).not.toBeInTheDocument();
	});

	it('searches configured integrations by name and kind metadata', async () => {
		const user = setupUser();
		const entries = Array.from({ length: 30 }, (_, index) =>
			entry({
				id: `i_${index}`,
				kind: index % 2 === 0 ? 'postgres' : 'custom_env',
				name: `connection-${index}`,
			}),
		);
		setup({}, { kinds: [postgresKind, customEnvKind], entries });

		expect(await screen.findAllByTestId('integration-row')).toHaveLength(30);
		// Paste rather than `type`: filtering is synchronous, so per-keystroke typing
		// just re-renders all 30 rows 13 times and can blow the test timeout in CI.
		await user.click(screen.getByRole('searchbox', { name: 'Search configured integrations' }));
		await user.paste('connection-29');

		expect(screen.getAllByTestId('integration-row')).toHaveLength(1);
		expect(screen.getByText('connection-29')).toBeInTheDocument();
		expect(screen.getByText('1 of 30 integrations')).toBeInTheDocument();
	});
});

describe('ProjectIntegrationsPanel — create flow', () => {
	it('shows the SQL-ready preflight for Iceberg REST', async () => {
		const user = setupUser();
		setup({}, { kinds: [icebergRestKind], entries: [] });

		await user.click(await screen.findByRole('button', { name: /add integration/i }));
		await user.click(screen.getByText('Iceberg REST Catalog'));

		expect(screen.getByRole('heading', { name: 'Run SQL readiness' })).toBeInTheDocument();
		expect(await screen.findByText('Set access delegation to none')).toBeInTheDocument();
		expect(screen.getByText('Switch Storage to the s3 scheme')).toBeInTheDocument();
		expect(screen.getByText('Add at least one guarded S3 read location')).toBeInTheDocument();
	});

	it('picks a kind from the catalog, fills the form, and POSTs the pruned config', async () => {
		const user = setupUser();
		const { calls } = setup({}, { kinds: [postgresKind, customEnvKind], entries: [] });

		await user.click(await screen.findByRole('button', { name: /add integration/i }));
		const cards = await screen.findAllByTestId('kind-card');
		expect(cards).toHaveLength(2);
		await user.click(screen.getByText('Postgres'));

		await user.type(screen.getByLabelText('Name'), 'prod');
		await user.type(screen.getByLabelText('Host'), 'db.internal');
		await user.click(screen.getByRole('button', { name: /add integration/i }));

		await waitFor(() => {
			const post = calls.find((c) => c.method === 'POST');
			expect(post).toBeTruthy();
			expect(post!.url).toContain(`/projects/${PID}/integrations`);
			expect(post!.body).toEqual({
				kind: 'postgres',
				name: 'prod',
				config: { host: 'db.internal' },
			});
		});

		expect(await screen.findByText('No integrations yet.')).toBeInTheDocument();
	});

	it('shows a validation error and does not POST when the name is empty', async () => {
		const user = setupUser();
		const { calls } = setup({}, { kinds: [postgresKind], entries: [] });

		await user.click(await screen.findByRole('button', { name: /add integration/i }));
		await user.click(screen.getByText('Postgres'));
		await user.type(screen.getByLabelText('Host'), 'db.internal');
		await user.click(screen.getByRole('button', { name: /add integration/i }));

		expect(
			await screen.findByText('Lowercase letters, digits, and hyphens; starting with a letter.'),
		).toBeInTheDocument();
		expect(calls.find((c) => c.method === 'POST')).toBeUndefined();
	});

	// Regression: react-aria's default validationBehavior="native" mirrored the
	// error into the input's native validity, which blocked every later form
	// submit — so submit-time validation could never re-run and clear the error.
	it('lets a corrected field submit after a failed validation', async () => {
		const user = setupUser();
		const { calls } = setup({}, { kinds: [postgresKind], entries: [] });

		await user.click(await screen.findByRole('button', { name: /add integration/i }));
		await user.click(screen.getByText('Postgres'));
		await user.type(screen.getByLabelText('Name'), 'prod');
		await user.click(screen.getByRole('button', { name: /add integration/i }));
		expect(await screen.findByText('Required')).toBeInTheDocument();

		await user.type(screen.getByLabelText('Host'), 'db.internal');
		await user.click(screen.getByRole('button', { name: /add integration/i }));

		await waitFor(() => {
			expect(calls.find((c) => c.method === 'POST')).toBeTruthy();
		});
		expect(screen.queryByText('Required')).not.toBeInTheDocument();
	});

	it('creates a passwordless ClickHouse integration without a configured secret source', async () => {
		const user = setupUser();
		const { calls } = setup({}, { kinds: [clickhouseKind], entries: [] });

		await user.click(await screen.findByRole('button', { name: /add integration/i }));
		await user.click(screen.getByText('ClickHouse'));
		expect(screen.queryByText(/no integration secret source/i)).not.toBeInTheDocument();
		await user.type(screen.getByLabelText('Name'), 'analytics');
		await user.type(screen.getByLabelText('Host'), 'clickhouse.internal');
		await user.click(screen.getByRole('button', { name: /add integration/i }));

		await waitFor(() => {
			const post = calls.find((call) => call.method === 'POST');
			expect(post?.body).toEqual({
				kind: 'clickhouse',
				name: 'analytics',
				config: {
					host: 'clickhouse.internal',
					port: 8443,
					secure: true,
					verify: true,
					database: 'default',
					username: 'default',
				},
			});
		});
	});
});

describe('ProjectIntegrationsPanel — edit flow', () => {
	const detail: IntegrationDetail = {
		...entry(),
		config: {
			host: 'db.internal',
			password: { $secret: { kind: 'managed', set: true } },
		},
	};

	async function openEditor(
		options: Partial<Pick<FetchOpts, 'kinds' | 'patchError' | 'probe'>> = {},
		via: 'link' | 'button' = 'button',
	) {
		const user = setupUser();
		const details = { i_1: detail };
		const result = setup(
			{ modalEditor: via === 'link' },
			{ kinds: [secretKind], entries: [entry()], details, ...options },
			via === 'link' ? '/projects/p_1/integrations?iid=i_1' : undefined,
		);
		if (via === 'button')
			await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
		return { ...result, user, details };
	}

	it.each(['stale save', 'lost access', 'changed comparison', 'missing etag'] as const)(
		'discards credential choices on %s',
		async (failure) => {
			let etag = failure === 'missing etag' ? undefined : '"comparison"';
			const user = setupUser();
			const current = { ...detail, current_version: 2, updated_at: '2026-10-01T00:00:00.000Z' };
			const { calls, client } = setup(
				{},
				{
					kinds: [secretKind],
					entries: [current],
					details: { i_1: current },
					versions: (url) => {
						if (url.endsWith('/restore'))
							return failure === 'lost access' ? denied() : staleVersion();
						if (url.endsWith('/versions/1'))
							return ok({
								etag,
								updated_at: current.updated_at,
								current_version: 2,
								current: { host: 'db.internal', password: null },
								selected: { host: 'old.internal', password: null },
								credentials: [
									{ path: 'password', can_clear: false, can_keep: false, remove_only: false },
								],
							});
						return ok({
							items: [
								{
									version: 1,
									created_at: current.updated_at,
									created_by: 'manager',
									kind_schema_version: 1,
								},
							],
							next_cursor: null,
						});
					},
				},
			);
			await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
			await user.click(await screen.findByRole('button', { name: 'Revision history' }));
			await user.click(await screen.findByRole('button', { name: 'Compare v1' }));
			if (failure === 'missing etag') {
				expect(await screen.findByText(/Cannot compare this revision/)).toBeVisible();
				expect(screen.queryByRole('button', { name: 'Restore v1 as new revision' })).toBeNull();
				return;
			}
			const restore = await screen.findByRole('button', { name: 'Restore v1 as new revision' });
			expect(screen.queryByRole('option', { name: 'Keep current value' })).not.toBeInTheDocument();
			expect(screen.queryByRole('option', { name: /Leave unset/ })).not.toBeInTheDocument();
			await user.selectOptions(screen.getByRole('combobox', { name: 'password' }), 'replace');
			expect(restore).toBeDisabled();
			await user.type(screen.getByLabelText('Replacement'), 'issued');
			if (failure === 'changed comparison') {
				etag = '"different"';
				await act(async () => {
					await client.invalidateQueries({
						queryKey: [...projectKeys.integrations(PID), 'comparison'],
					});
				});
				expect(await screen.findByText(/Nothing was restored/)).toBeVisible();
				expect(screen.queryByDisplayValue('issued')).not.toBeInTheDocument();
				expect(calls).toHaveLength(0);
				return;
			}
			await user.click(restore);
			if (failure === 'lost access') {
				expect(await screen.findByText(/no longer have access/)).toBeVisible();
				expect(
					screen.queryByRole('button', { name: 'Back to revision history' }),
				).not.toBeInTheDocument();
			} else
				expect(
					await screen.findByText(/Reopen settings to review the latest revision/),
				).toBeVisible();
			expect(screen.queryByText(/old.internal/)).not.toBeInTheDocument();
			expect(calls).toEqual([
				expect.objectContaining({
					method: 'POST',
					body: { credentials: { password: { value: 'issued' } } },
					headers: expect.objectContaining({ 'if-match': '"comparison"' }),
				}),
			]);
		},
	);

	it.each([200, 401])(
		'keeps test passwords out of the mutation cache before and after HTTP %i',
		async (status) => {
			const pending = deferred<Response>();
			const { user, client, calls } = await openEditor({
				kinds: [{ ...secretKind, supports_test: true }],
				probe: () => pending.promise,
			});
			await user.click(await screen.findByRole('button', { name: 'Replace' }));
			await user.type(screen.getByLabelText('Password'), 'draft-password');
			await user.click(screen.getByRole('button', { name: 'Test connection' }));
			await screen.findByText('Testing…');
			expect(calls[0].body).toMatchObject({ config: { password: 'draft-password' } });
			const cached = () =>
				JSON.stringify(
					client
						.getMutationCache()
						.getAll()
						.map((m) => m.state),
				);
			expect(cached()).not.toContain('draft-password');
			if (status === 401) {
				client.setQueryData(userKeys.me(), { id: 'user' });
				pending.resolve(jsonError('UNAUTHORIZED', 'Sign in', 401));
				expect(await screen.findByText('Connection test failed')).toBeVisible();
				expect(client.getQueryData(userKeys.me())).toBeNull();
			} else {
				pending.resolve(ok({ ok: true }));
				expect(await screen.findByText('Connection test passed')).toBeVisible();
			}
			expect(calls).toHaveLength(1);
			expect(screen.getByLabelText('Password')).toHaveValue('draft-password');
			expect(cached()).not.toContain('draft-password');
		},
	);

	it('retains edits and stored secrets after a failed probe and a stale save', async () => {
		const { user, calls } = await openEditor({
			kinds: [{ ...secretKind, supports_test: true }],
			probe: () => ok({ ok: false, details: 'Host unreachable' }),
			patchError: staleVersion,
		});
		const host = await screen.findByLabelText('Host');
		await user.type(host, '-draft');
		await user.click(screen.getByRole('button', { name: 'Test connection' }));
		expect(await screen.findByRole('alert')).toHaveTextContent('Host unreachable');
		expect(host).toHaveValue('db.internal-draft');
		expect(screen.getByText(/\(set\)/)).toBeVisible();
		await user.click(screen.getByRole('button', { name: 'Save changes' }));
		expect(await screen.findByText(/integration changed while/)).toBeVisible();
		expect(host).toHaveValue('db.internal-draft');
		expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
		expect(screen.queryByText(/Host unreachable/)).toBeNull();
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			expect(call.headers['if-match']).toBe('"1"');
			expect(call.body).toMatchObject({ config: { ...detail.config, host: 'db.internal-draft' } });
		}
	});

	it('keeps the draft and blocks stale retries when a probe detects a concurrent edit', async () => {
		const { user, calls } = await openEditor({
			kinds: [{ ...secretKind, supports_test: true }],
			probe: staleVersion,
		});
		const host = await screen.findByLabelText('Host');
		await user.type(host, '-edited');
		await user.click(screen.getByRole('button', { name: 'Test connection' }));
		expect(await screen.findByText(/integration changed while/)).toBeVisible();
		await user.type(host, 'x');
		expect(host).toHaveValue('db.internal-editedx');
		expect(screen.getByText(/\(set\)/)).toBeVisible();
		expect(screen.queryByRole('button', { name: 'Test connection' })).toBeNull();
		expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
		expect(calls[0].headers['if-match']).toBe('"1"');
	});

	it.each([500, 429])(
		'ignores a late HTTP %i after editing and retrying successfully',
		async (status) => {
			using errorToast = vi.spyOn(toast, 'error');
			const pending = deferred<Response>();
			const { user, client, calls } = await openEditor({
				kinds: [{ ...secretKind, supports_test: true }],
				probe: () => (calls.length === 1 ? pending.promise : ok({ ok: true })),
			});
			const host = await screen.findByLabelText('Host');
			const test = () => user.click(screen.getByRole('button', { name: 'Test connection' }));
			await test();
			await screen.findByText('Testing…');
			await user.type(host, 'x');
			await test();
			await screen.findByText('Connection test passed');
			pending.resolve(status === 429 ? rateLimited() : serverError());
			await waitFor(() => expect(client.isMutating()).toBe(0));
			expect(errorToast).not.toHaveBeenCalled();
			expect(screen.queryByText('Connection test failed')).toBeNull();
			expect(screen.getByText('Connection test passed')).toBeVisible();
		},
	);

	it('discards late results even after reverting the edit and clears completed tests on rename', async () => {
		const pending = deferred<Response>();
		const { user, calls } = await openEditor({
			kinds: [{ ...secretKind, supports_test: true }],
			probe: () => (calls.length === 1 ? pending.promise : ok({ ok: true, latency_ms: 12 })),
		});
		const host = await screen.findByLabelText('Host');
		await user.click(screen.getByRole('button', { name: 'Test connection' }));
		await screen.findByText('Testing…');
		await user.type(host, 'x{Backspace}');
		await act(async () => pending.resolve(ok({ ok: true, details: 'Stale result' })));
		expect(screen.queryByText(/Stale result/)).toBeNull();
		await user.click(screen.getByRole('button', { name: 'Test connection' }));
		expect(await screen.findByText('Connection test passed')).toBeVisible();
		expect(screen.getByText(/Hub server/)).toHaveTextContent(
			/does not verify notebook access or permission to query/,
		);
		await user.type(screen.getByLabelText('Name'), '-new');
		expect(screen.queryByText('Connection test passed')).toBeNull();
	});

	it('preserves an untouched secret when editing a non-secret field', async () => {
		const { user, calls } = await openEditor();
		const host = await screen.findByLabelText('Host');
		expect(screen.getByText(/\(set\)/)).toBeInTheDocument();
		await user.clear(host);
		await user.type(host, 'db2.internal');
		await user.click(screen.getByRole('button', { name: 'Save changes' }));

		await waitFor(() => {
			const patch = calls.find((call) => call.method === 'PATCH');
			expect(patch?.body).toEqual({
				name: 'prod-db',
				config: {
					host: 'db2.internal',
					password: { $secret: { kind: 'managed', set: true } },
				},
			});
		});
	});

	it.each(['updated', 'unavailable'] as const)(
		'waits for an %s detail when reopening a cached integration',
		async (outcome) => {
			const { user, calls } = await openEditor();
			expect(await screen.findByLabelText('Host')).toHaveValue('db.internal');
			await user.click(screen.getByRole('button', { name: 'Back' }));
			const response = deferred<Response>();
			vi.mocked(fetch).mockReturnValueOnce(response.promise);
			await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
			expect(screen.queryByLabelText('Host')).not.toBeInTheDocument();
			await act(async () =>
				response.resolve(
					outcome === 'updated'
						? ok({ ...detail, config: { ...detail.config, host: 'updated.internal' } }, 200, {
								etag: '"2"',
							})
						: serverError(),
				),
			);
			if (outcome === 'unavailable') {
				expect(await screen.findByText(/Could not load this integration/)).toBeInTheDocument();
				expect(screen.queryByLabelText('Host')).not.toBeInTheDocument();
				return;
			}
			expect(await screen.findByLabelText('Host')).toHaveValue('updated.internal');
			await user.click(screen.getByRole('button', { name: 'Save changes' }));
			await waitFor(() =>
				expect(calls.find((call) => call.method === 'PATCH')?.headers['if-match']).toBe('"2"'),
			);
		},
	);

	it('saves against the version opened even after a background detail refresh', async () => {
		const { user, calls, client, details } = await openEditor({
			kinds: [{ ...secretKind, supports_test: true }],
		});
		const host = await screen.findByLabelText('Host');
		await user.clear(host);
		await user.type(host, 'my-draft.internal');
		await user.click(screen.getByRole('button', { name: 'Test connection' }));
		expect(await screen.findByText('Connection test passed')).toBeVisible();
		details.i_1 = {
			...detail,
			current_version: 2,
			config: { ...detail.config, host: 'theirs.internal' },
		};
		await act(() => client.refetchQueries({ queryKey: projectKeys.integration(PID, 'i_1') }));
		expect(client.getQueryData(projectKeys.integration(PID, 'i_1'))).toMatchObject({ etag: '"2"' });
		expect(await screen.findByText(/newer version is available/)).toBeVisible();
		expect(screen.queryByText('Connection test passed')).toBeNull();
		await user.type(host, '-more');
		expect(host).toHaveValue('my-draft.internal-more');
		await user.click(screen.getByRole('button', { name: 'Save changes' }));
		await waitFor(() =>
			expect(calls.find((call) => call.method === 'PATCH')?.headers['if-match']).toBe('"1"'),
		);
	});

	it.each(['list', 'detail'] as const)(
		'keeps a dirty draft through a failed %s refresh',
		async (scope) => {
			const { user, client } = await openEditor();
			await user.type(await screen.findByLabelText('Host'), '-draft');
			const queryKey =
				scope === 'list' ? projectKeys.integrations(PID) : projectKeys.integration(PID, 'i_1');
			await vi.mocked(fetch).withImplementation(
				async () => serverError(),
				async () => {
					await act(() => client.refetchQueries({ queryKey, exact: true }));
				},
			);
			expect(client.getQueryState(queryKey)?.status).toBe('error');
			await user.tab();
			expect(screen.getByLabelText('Host')).toHaveValue('db.internal-draft');
			await act(() => client.refetchQueries({ queryKey, exact: true }));
			expect(await screen.findByLabelText('Host')).toHaveValue('db.internal-draft');
		},
	);

	it('keeps the linked draft and its original If-Match through list errors, removal and a newer detail', async () => {
		const { user, details, calls, client } = await openEditor({ patchError: staleVersion }, 'link');
		await user.type(await screen.findByLabelText('Host'), '-draft');
		const key = projectKeys.integrations(PID);
		const refreshList = () => act(() => client.refetchQueries({ queryKey: key, exact: true }));
		await vi.mocked(fetch).withImplementation(
			async () => serverError(),
			async () => {
				await refreshList();
			},
		);
		expect(client.getQueryState(key)?.status).toBe('error');
		expect(screen.getByLabelText('Host')).toHaveValue('db.internal-draft');
		vi.mocked(fetch).mockResolvedValueOnce(ok({ items: [], next_cursor: null }));
		await refreshList();
		expect(client.getQueryData(key)).toEqual([]);
		details.i_1 = {
			...detail,
			current_version: 2,
			config: { ...detail.config, host: 'new.internal' },
		};
		await act(() => client.refetchQueries({ queryKey: projectKeys.integration(PID, 'i_1') }));
		expect(await screen.findByText(/newer version is available/)).toBeVisible();
		expect(screen.getByLabelText('Host')).toHaveValue('db.internal-draft');
		await user.click(screen.getByRole('button', { name: 'Save changes' }));
		expect(await screen.findByText(/integration changed while/)).toBeVisible();
		expect(calls.find((call) => call.method === 'PATCH')?.headers['if-match']).toBe('"1"');
	});

	it.each(['link', 'button'] as const)(
		'closes the draft opened by %s when a detail refresh finds the integration gone',
		async (via) => {
			const { user, details, client } = await openEditor({}, via);
			await user.type(await screen.findByLabelText('Host'), '-draft');
			const refresh = () =>
				act(() => client.refetchQueries({ queryKey: projectKeys.integration(PID, 'i_1') }));
			for (const response of [notFound(), serverError()]) {
				vi.mocked(fetch).mockResolvedValueOnce(response);
				await refresh();
				expect(await screen.findByText(/Could not load this integration/)).toBeInTheDocument();
				expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
			}

			details.i_1 = {
				...detail,
				current_version: 2,
				config: { ...detail.config, host: 'restored.internal' },
			};
			await refresh();
			expect(await screen.findByLabelText('Host')).toHaveValue('restored.internal');
		},
	);

	it('omits absent vended S3 settings from R2 readiness, connection tests, and saves', async () => {
		const user = setupUser();
		const registry = new IntegrationRegistry();
		registry.register(icebergRest);
		const kind = {
			...registry.describe('iceberg_rest'),
			secret_sources: { inline: true, references: [] },
		};
		const icebergEntry = entry({ id: 'i_iceberg', kind: 'iceberg_rest', name: 'lake' });
		const { calls } = setup(
			{},
			{
				kinds: [kind],
				entries: [icebergEntry],
				details: {
					i_iceberg: {
						...icebergEntry,
						config: {
							uri: 'https://catalog.cloudflarestorage.com/account-id/warehouse',
							auth: { method: 'bearer_token', token: { $secret: { kind: 'managed', set: true } } },
							storage: { scheme: 'catalog' },
						},
					},
				},
			},
		);

		await user.click(await screen.findByRole('button', { name: 'Edit lake' }));
		await user.click(await screen.findByRole('button', { name: 'Test connection' }));
		await waitFor(() => expect(calls.some((call) => call.url.endsWith('/test'))).toBe(true));
		await user.click(screen.getByRole('button', { name: 'Save changes' }));
		await waitFor(() => expect(calls.some((call) => call.method === 'PATCH')).toBe(true));
		for (const request of [
			calls.find((call) => call.url.includes('/query-readiness')),
			calls.find((call) => call.url.endsWith('/test')),
			calls.find((call) => call.method === 'PATCH'),
		]) {
			expect(request?.body).toHaveProperty('config.storage', { scheme: 'catalog' });
		}
	});

	it('redacts arbitrary record values from automatic readiness requests', async () => {
		const user = setupUser();
		const icebergEntry = entry({ id: 'i_iceberg', kind: 'iceberg_rest', name: 'lake' });
		const { calls } = setup(
			{},
			{
				kinds: [icebergRestKind],
				entries: [icebergEntry],
				details: {
					i_iceberg: {
						...icebergEntry,
						config: {
							headers: { 'X-Custom': 'header-credential' },
							extra_properties: { option: 'property-credential' },
						},
					},
				},
			},
		);

		await user.click(await screen.findByRole('button', { name: 'Edit lake' }));
		await waitFor(() => {
			const readiness = calls.find((call) => call.url.includes('/query-readiness'));
			expect(readiness?.body).toEqual({
				kind: 'iceberg_rest',
				config: {
					headers: { 'X-Custom': '' },
					extra_properties: { option: '' },
				},
			});
		});
		expect(JSON.stringify(calls)).not.toMatch(/header-credential|property-credential/);
	});

	it('does not PATCH after Replace is selected but the required secret is left blank', async () => {
		const { user, calls } = await openEditor();
		await user.click(await screen.findByRole('button', { name: 'Replace' }));
		await user.click(screen.getByRole('button', { name: 'Save changes' }));

		expect(await screen.findByText('Required')).toBeInTheDocument();
		expect(calls.find((call) => call.method === 'PATCH')).toBeUndefined();
	});

	it('carries the detail ETag into PATCH as If-Match', async () => {
		const { user, calls } = await openEditor();
		await user.click(await screen.findByRole('button', { name: 'Save changes' }));

		await waitFor(() => {
			const patch = calls.find((call) => call.method === 'PATCH');
			expect(patch?.headers['if-match']).toBe('"1"');
		});
	});

	it('tests unsaved edits while identifying the stored integration for keep-markers', async () => {
		const { user, calls } = await openEditor({ kinds: [{ ...secretKind, supports_test: true }] });
		const host = await screen.findByLabelText('Host');
		await user.clear(host);
		await user.type(host, 'edited.internal');
		await user.click(screen.getByRole('button', { name: 'Test connection' }));

		await waitFor(() => {
			const test = calls.find((call) => call.url.includes('/integrations/test'));
			expect(test?.body).toEqual({
				source: 'draft',
				id: 'i_1',
				kind: 'postgres',
				config: {
					host: 'edited.internal',
					password: { $secret: { kind: 'managed', set: true } },
				},
			});
		});
	});

	it('keeps the editor and its values open when PATCH fails', async () => {
		const { user } = await openEditor({ patchError: true });
		const host = await screen.findByLabelText('Host');
		await user.clear(host);
		await user.type(host, 'retry.internal');
		await user.click(screen.getByRole('button', { name: 'Save changes' }));

		expect(await screen.findByText(/boom/)).toBeInTheDocument();
		expect(screen.getByRole('heading', { name: 'Edit prod-db' })).toBeInTheDocument();
		expect(screen.getByLabelText('Host')).toHaveValue('retry.internal');
		expect(screen.getByRole('button', { name: 'Save changes' })).toHaveFocus();
	});
});

async function openIntegrationConfirmation(user: ReturnType<typeof setupUser>, action: string) {
	await user.click(
		await screen.findByRole('button', { name: action === 'Delete' ? 'Delete prod-db' : action }),
	);
	return within(await screen.findByRole('dialog', { name: `${action} integration` }));
}

describe('ProjectIntegrationsPanel — delete flow', () => {
	it.each(['Disable', 'Delete'])(
		'explains inheritance before %s on a project override',
		async (action) => {
			const user = setupUser();
			const local = entry({
				updated_at: '2026-10-01T00:00:00.000Z',
				enabled: action === 'Disable',
			});
			const { calls } = setup(
				{},
				{
					kinds: [postgresKind],
					entries: [local, entry({ scope: 'org', id: 'shared', shadowed: true })],
				},
			);
			const dialog = await openIntegrationConfirmation(user, action);
			expect(dialog.getByText(/blocks inheritance/)).toHaveTextContent(
				'restores inheritance if an enabled org default has the same name',
			);
			expect(calls).toHaveLength(0);
			await user.click(dialog.getByRole('button', { name: action }));
			await waitFor(() =>
				expect(calls[0]?.headers['if-match']).toBe(JSON.stringify(local.updated_at)),
			);
			expect(calls[0].method).toBe(action === 'Delete' ? 'DELETE' : 'PATCH');
		},
	);

	it('warns about a matching default created after the project list loaded', async () => {
		const user = setupUser();
		const local = entry({ updated_at: '2026-10-01T00:00:00.000Z' });
		const entries = [local];
		const { calls } = setup({}, { kinds: [postgresKind, customEnvKind], entries });
		const remove = await screen.findByRole('button', { name: 'Delete prod-db' });
		entries.push(entry({ id: 'other', kind: 'custom_env', scope: 'org', shadowed: true }));
		await user.click(remove);
		const dialog = within(await screen.findByRole('dialog', { name: 'Delete integration' }));
		expect(dialog.getByText(/permanently removes all revision history/)).toBeVisible();
		expect(
			dialog.getByText(/restores inheritance if an enabled org default has the same name/),
		).toBeVisible();
		expect(calls).toHaveLength(0);
		await user.click(dialog.getByRole('button', { name: 'Delete' }));
		await waitFor(() =>
			expect(calls[0]).toMatchObject({
				method: 'DELETE',
				url: expect.stringContaining(`/projects/${PID}/integrations/i_1`),
				headers: { 'if-match': JSON.stringify(local.updated_at) },
			}),
		);
	});
});

describe('ProjectIntegrationsPanel — enable/disable', () => {
	it('PATCHes {enabled: false} when disabling an enabled integration', async () => {
		const user = setupUser();
		const { calls } = setup({}, { kinds: [postgresKind], entries: [entry({ enabled: true })] });

		await user.click(await screen.findByRole('button', { name: 'Disable' }));

		await waitFor(() => {
			const patch = calls.find((c) => c.method === 'PATCH');
			expect(patch).toBeTruthy();
			expect(patch!.url).toContain(`/projects/${PID}/integrations/i_1`);
			expect(patch!.body).toEqual({ enabled: false });
		});
	});
});

const agentRegistry = new IntegrationRegistry();
agentRegistry.register(agentContext);
const agentKind = {
	...agentRegistry.describe('agent_context'),
	secret_sources: { inline: true, references: [] },
};

const original = { name: 'legacy', content: 'Original guide' };
function snapshot(version: number, skills: (typeof original)[]) {
	return {
		version,
		skill_index: skills.map((skill) => ({ name: skill.name, digest: JSON.stringify(skill) })),
		created_by: 'alex',
		created_at: '2026-10-01T00:00:00Z',
	};
}

function skillComparison(current_version: number, skills = [original], updated_at = '') {
	return ok({
		etag: '"comparison"',
		current_version,
		updated_at,
		selected: { skills, instructions: 'Old settings' },
	});
}

async function returnToTab() {
	await act(async () => {
		focusManager.setFocused(false);
		focusManager.setFocused(true);
		focusManager.setFocused(undefined);
	});
}

async function openSkillChange(user: ReturnType<typeof setupUser>, change: RegExp) {
	await user.click(await screen.findByRole('button', { name: 'History' }, { timeout: 4000 }));
	await user.click(await screen.findByRole('button', { name: change }));
}

async function previewOriginal(user: ReturnType<typeof setupUser>) {
	await openSkillChange(user, /v1 · Added/);
	await user.click(await screen.findByRole('button', { name: 'Preview restore' }));
	expect(screen.getByLabelText('Full SKILL.md')).toHaveTextContent(original.content);
}

describe('Agent context skills', () => {
	const chatOptInLabel = { name: 'Allow skill updates from chat' };
	const chatOptIn = () => screen.getByRole('checkbox', chatOptInLabel);
	const integration = entry({ name: 'team', kind: 'agent_context' });
	const config = {
		instructions: 'Shared instructions',
		skills: [
			{ name: 'legacy', content: 'No metadata' },
			{
				name: 'report',
				content: '---\nname: report\ndescription: Weekly summary\n---\n# Overview',
			},
		],
		opencode_json: '{ "custom": [1,2] }',
		claude_settings_json: '{"env":{"USER_SETTING":"test"}}',
	};
	const button = (name: string | RegExp) => screen.getByRole('button', { name });

	async function openAgentContext(options: Partial<FetchOpts> = {}) {
		const user = setupUser();
		const { calls } = setup(
			{},
			{
				kinds: [agentKind],
				entries: [integration],
				details: { i_1: { ...integration, config } },
				...options,
			},
		);
		await user.click(await screen.findByRole('button', { name: 'Edit team' }));
		return { user, calls };
	}

	async function edit(options: Partial<FetchOpts> = {}) {
		const { user, calls } = await openAgentContext(options);
		const search = await screen.findByRole(
			'searchbox',
			{ name: 'Search skills' },
			{ timeout: 4000 },
		);
		return { user, calls, search };
	}

	it.each([true, false])(
		'routes new skill names to settings and protects peer details (requires edit: %s)',
		async (requiresEdit) => {
			const current = {
				...integration,
				current_version: 2,
				updated_at: '2026-10-01T00:00:00.000Z',
			};
			const active = requiresEdit ? { instructions: 'Current' } : { skills: config.skills };
			const { user, calls } = await openAgentContext({
				entries: [current],
				details: { i_1: { ...current, config: active } },
				versions: (url) => {
					if (url.endsWith('/restore'))
						return Response.json(
							{
								success: false,
								error: { code: 'VALIDATION_ERROR', message: 'private peer details' },
							},
							{ status: 422 },
						);
					if (url.endsWith('/versions/1'))
						return ok({
							etag: '"comparison"',
							updated_at: current.updated_at,
							current_version: 2,
							current: active,
							requires_skill_edit: requiresEdit,
							selected: config,
							credentials: [],
						});
					return ok({
						items: [
							{
								version: 1,
								created_at: current.updated_at,
								created_by: 'manager',
								kind_schema_version: 1,
							},
						],
						next_cursor: null,
					});
				},
			});
			for (const name of ['Revision history', 'Compare v1'])
				await user.click(await screen.findByRole('button', { name }));
			const restore = await screen.findByRole('button', { name: 'Restore v1 as new revision' });
			if (requiresEdit) {
				expect(restore).toBeDisabled();
				await user.click(button('Edit skills in settings'));
				expect(
					await screen.findByRole('button', { name: 'New skill' }, { timeout: 4000 }),
				).toBeVisible();
				expect(calls).toHaveLength(0);
				return;
			}
			await user.click(restore);
			expect(await screen.findByText(/check for duplicate skill names/i)).toBeVisible();
			expect(screen.queryByText(/private peer details/)).toBeNull();
		},
	);

	it('returns to a clean legacy draft when the chat checkbox is toggled twice', async () => {
		const { user, calls } = await openAgentContext();
		const checkbox = await screen.findByRole('checkbox', chatOptInLabel);
		await user.click(checkbox);
		expect(checkbox).toBeChecked();
		await user.click(checkbox);
		expect(checkbox).not.toBeChecked();
		await user.click(button('Back'));
		expect(screen.queryByText('Discard unsaved changes?')).toBeNull();
		expect(button('Edit team')).toBeVisible();
		expect(calls).toHaveLength(0);
	});

	it.each([false, true])('saves the chat opt-in only on submit (initially %s)', async (enabled) => {
		const initial = enabled ? { ...config, allow_skill_updates_from_chat: true } : config;
		const { user, calls } = await edit({ details: { i_1: { ...integration, config: initial } } });
		const checkbox = chatOptIn();
		expect(checkbox).toHaveProperty('checked', enabled);
		expect(checkbox).toHaveAccessibleDescription(/requires review/);
		await user.click(checkbox);
		expect(calls).toHaveLength(0);
		await user.click(button('Save changes'));
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0]).toMatchObject({
			method: 'PATCH',
			body: { config: { ...config, allow_skill_updates_from_chat: !enabled } },
		});
	});

	const latest = { ...config, policy: { review: true } };

	it('shows a file-only edit and previews removals when restoring the full bundle', async () => {
		const file = { path: 'references/notes.md', base64: btoa('before') };
		const before = { ...original, files: [file] };
		const after = {
			...original,
			files: [
				{ ...file, base64: btoa('after') },
				{ path: 'assets/logo', base64: 'AA==' },
			],
		};
		const { user, calls } = await edit({
			details: {
				i_1: { ...integration, current_version: 2, config: { ...latest, skills: [after] } },
			},
			skillRevision: () => skillComparison(2, [before]),
			versions: () =>
				ok({ items: [snapshot(2, [after]), snapshot(1, [before])], next_cursor: null }),
		});
		await openSkillChange(user, /v2 · Edited/);
		expect(await screen.findByText('SKILL.md is unchanged.')).toBeVisible();
		expect(screen.getByText('Changed')).toBeVisible();
		await user.click(button(/v1 · Added/));
		await user.click(await screen.findByRole('button', { name: 'Preview restore' }));
		expect(screen.getByText('Removed')).toHaveTextContent('assets/logo');
		await user.click(button('Restore skill'));
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0].body).toMatchObject({ config: { ...latest, skills: [before] } });
	});

	const firstHistoryPage = () =>
		ok({ items: [snapshot(3, config.skills), snapshot(2, [original])], next_cursor: 'more' });

	function historyOptions(removed = false) {
		const skills = removed ? [] : latest.skills;
		const versions = [snapshot(3, skills), snapshot(2, skills), snapshot(1, [original])];
		return {
			details: { i_1: { ...integration, current_version: 3, config: { ...latest, skills } } },
			skillRevision: () => skillComparison(3),
			versions: () => ok({ items: versions, next_cursor: null }),
		};
	}

	it('hides loaded snapshots when the next page denies access', async () => {
		const versions = vi.fn().mockImplementationOnce(firstHistoryPage).mockImplementation(denied);
		const { user, calls } = await edit({ ...historyOptions(), versions });
		await user.click(button('History'));
		await user.click(await screen.findByRole('button', { name: 'Load older versions' }));
		expect(await screen.findByText(/Could not load skill history/)).toBeVisible();
		expect(screen.queryByRole('button', { name: /v3 · Edited/ })).toBeNull();
		expect(screen.queryByText(/Original guide/)).toBeNull();
		expect(calls).toHaveLength(0);
	});

	it.each(['owners', 'restore'] as const)(
		'hides history after a 403 during %s and requires a fresh read',
		async (stage) => {
			const versions = vi
				.fn()
				.mockImplementationOnce(historyOptions().versions)
				.mockImplementation(denied);
			const entries = [integration];
			const { user, calls } = await edit({
				...historyOptions(),
				entries,
				versions,
				inheritedSettings: denied,
				patchError: denied,
			});
			await previewOriginal(user);
			if (stage === 'owners')
				entries.push({ ...integration, scope: 'org', id: 'other', name: 'other' });
			await user.click(button('Restore skill'));
			expect(await screen.findByText(/no longer have access/)).toBeVisible();
			expect(calls).toHaveLength(stage === 'restore' ? 1 : 0);
			expect(screen.queryByText(/Original guide/)).toBeNull();
			expect(screen.queryByRole('button', { name: /^(Back|Restore skill)$/ })).toBeNull();
			await user.click(button('Close'));
			await user.click(await screen.findByRole('button', { name: 'History' }));
			expect(await screen.findByText(/Could not load skill history/)).toBeVisible();
			expect(versions).toHaveBeenCalledTimes(2);
			expect(screen.queryByText(/Original guide/)).toBeNull();
		},
	);

	it('hides history when a later page is reader-only', async () => {
		const versions = vi
			.fn()
			.mockImplementationOnce(firstHistoryPage)
			.mockImplementation(() => ok({ items: [{ version: 1 }], next_cursor: null }));
		const { user } = await edit({ ...historyOptions(), versions });
		await user.click(button('History'));
		await user.click(await screen.findByRole('button', { name: 'Load older versions' }));
		expect(await screen.findByText(/no longer have access/)).toBeVisible();
		expect(screen.queryByLabelText('Skill history name')).toBeNull();
	});

	it('hides history when comparison access is denied', async () => {
		const { user } = await edit({ ...historyOptions(), skillRevision: denied });
		await openSkillChange(user, /v1 · Added/);
		expect(await screen.findByText(/no longer have access/)).toBeVisible();
		expect(screen.queryByLabelText('Skill history name')).toBeNull();
	});

	const validEdit = { ...original, content: 'Valid edit' };
	const incompatible = () =>
		Response.json(
			{ success: false, error: { code: 'VALIDATION_ERROR', message: 'Incompatible revision' } },
			{ status: 422 },
		);
	const editedHistory = {
		...historyOptions(),
		versions: () =>
			ok({
				items: [snapshot(3, config.skills), snapshot(2, [validEdit]), snapshot(1, [original])],
				next_cursor: null,
			}),
	};

	it('restores a verified snapshot without attributing an edit across an incompatible predecessor', async () => {
		const { user, calls } = await edit({
			...editedHistory,
			skillRevision: (v) => (v === 1 ? incompatible() : skillComparison(3, [validEdit])),
		});
		await openSkillChange(user, /v2 · Edited/);
		expect(await screen.findByText(/Snapshot only/)).toBeVisible();
		expect(button(/v2 · Snapshot/)).toHaveTextContent('Unknown author');
		expect(screen.getByText(validEdit.content)).toBeVisible();
		expect(screen.queryByText(/v1 → v2/)).toBeNull();
		await user.click(button('Preview restore'));
		expect(screen.getByLabelText('Full SKILL.md')).toHaveTextContent(validEdit.content);
		await user.click(button('Restore skill'));
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0].body).toEqual({
			config: { ...latest, skills: [validEdit, config.skills[1]] },
			change_note: 'Restored skill from v2',
		});
	});

	it.each([401, 403, 404, 500])(
		'does not fall back when a predecessor returns %s',
		async (status) => {
			const { user, calls } = await edit({
				...editedHistory,
				skillRevision: (v) =>
					v === 1
						? Response.json(
								{ success: false, error: { code: 'INTERNAL', message: 'Unavailable' } },
								{ status },
							)
						: skillComparison(3, [validEdit]),
			});
			await openSkillChange(user, /v2 · Edited/);
			expect(
				await screen.findByText(
					status === 500 ? /Could not load this change/ : /no longer have access/,
				),
			).toBeVisible();
			expect(screen.queryByText(/Snapshot only/)).toBeNull();
			expect(screen.queryByText(validEdit.content)).toBeNull();
			expect(screen.queryByRole('button', { name: 'Preview restore' })).toBeNull();
			expect(calls).toHaveLength(0);
		},
	);

	it('does not fall back when the selected revision is incompatible', async () => {
		const { user } = await edit({
			...editedHistory,
			skillRevision: (v) => (v === 2 ? incompatible() : skillComparison(3)),
		});
		await openSkillChange(user, /v2 · Edited/);
		expect(await screen.findByText(/Could not load this change/)).toBeVisible();
		expect(screen.queryByRole('button', { name: 'Preview restore' })).toBeNull();
	});

	it.each([true, false])(
		'keeps reuse protections on a fallback snapshot (gap: %s)',
		async (gap) => {
			const { user, calls } = await edit({
				details: { i_1: { ...integration, current_version: 4, config: latest } },
				versions: () =>
					ok({
						items: [
							snapshot(4, config.skills),
							...(gap ? [] : [snapshot(3, [])]),
							snapshot(2, [validEdit]),
							snapshot(1, [original]),
						],
						next_cursor: null,
					}),
				skillRevision: (v) => (v === 1 ? incompatible() : skillComparison(4, [validEdit])),
			});
			await openSkillChange(user, /v2 · Edited/);
			expect(await screen.findByText(/Snapshot only/)).toBeVisible();
			expect(
				screen.getByText(gap ? /Missing versions prevent/ : /This name was reused/),
			).toBeVisible();
			expect(button('Preview restore')).toBeDisabled();
			expect(calls).toHaveLength(0);
		},
	);

	it('fails closed if one side of an edit fails and can still show a different change', async () => {
		const { user, calls } = await edit({
			...historyOptions(),
			skillRevision: (v) => (v === 2 ? serverError() : skillComparison(3)),
		});
		await openSkillChange(user, /v2 · Edited/);
		expect(await screen.findByText(/Could not load this change/)).toBeVisible();
		expect(screen.queryByText(/Original guide/)).toBeNull();
		expect(screen.queryByRole('button', { name: 'Preview restore' })).toBeNull();
		await user.click(button(/v1 · Added/));
		expect(await screen.findByRole('button', { name: 'Preview restore' })).toBeEnabled();
		expect(calls).toHaveLength(0);
	});

	const refreshedComparison = {
		changed: () => skillComparison(3, [{ ...original, content: 'Different content' }]),
		missing: () => skillComparison(3, []),
		failed: serverError,
		denied,
		'new head': () => skillComparison(4),
		unchanged: () => skillComparison(3),
	};

	it.each(['missing', 'changed', 'unchanged'] as const)(
		'revalidates a pending restore after the ownership check (%s historical skill)',
		async (result) => {
			const owners = deferred<Response>();
			const inheritedSettings = vi.fn(() => owners.promise);
			const entries = [integration];
			const skillRevision = vi
				.fn()
				.mockImplementationOnce(refreshedComparison.unchanged)
				.mockImplementation(refreshedComparison[result]);
			const { user, calls } = await edit({
				...historyOptions(),
				entries,
				inheritedSettings,
				skillRevision,
			});
			await previewOriginal(user);
			entries.push({ ...integration, scope: 'org', id: 'other', name: 'other' });
			await user.click(button('Restore skill'));
			await waitFor(() => expect(inheritedSettings).toHaveBeenCalledOnce());
			await returnToTab();
			await waitFor(() => expect(skillRevision).toHaveBeenCalledTimes(2));
			if (result !== 'unchanged')
				expect(await screen.findByText(/Could not verify this version/)).toBeVisible();
			owners.resolve(ok({ kind: 'agent_context', skills: [] }));
			if (result === 'unchanged') {
				await waitFor(() => expect(calls).toHaveLength(1));
			} else {
				expect(await screen.findByRole('button', { name: 'Restore skill' })).toBeDisabled();
				expect(calls).toHaveLength(0);
			}
		},
	);

	it.each(['changed', 'missing', 'failed', 'denied', 'new head', 'unchanged'] as const)(
		'rechecks a preview on returning to the tab (%s)',
		async (result) => {
			const pending = deferred<Response>();
			const skillRevision = vi
				.fn()
				.mockImplementationOnce(() => skillComparison(3))
				.mockImplementation(() => pending.promise);
			const { user, calls } = await edit({ ...historyOptions(), skillRevision });
			await previewOriginal(user);
			await returnToTab();
			await waitFor(() => expect(skillRevision).toHaveBeenCalledTimes(2));
			expect(button('Restore skill')).toBeDisabled();
			pending.resolve(refreshedComparison[result]());
			if (result === 'denied') {
				expect(await screen.findByText(/no longer have access/)).toBeVisible();
				expect(screen.queryByLabelText('Full SKILL.md')).toBeNull();
				expect(screen.queryByRole('button', { name: 'Restore skill' })).toBeNull();
			} else if (result === 'unchanged') {
				await waitFor(() => expect(button('Restore skill')).toBeEnabled());
			} else {
				expect(
					await screen.findByText(
						result === 'new head' ? /This integration changed/ : /Could not verify this version/,
					),
				).toBeVisible();
				expect(button('Restore skill')).toBeDisabled();
			}
			expect(calls).toHaveLength(0);
		},
	);

	it('shows removed files and recreates only the old name after a rename across pages', async () => {
		const renamed = { ...original, name: 'renamed' };
		const old = { ...original, files: [{ path: 'assets/chart', base64: 'YQ==' }] };
		const versions = vi.fn((url: string) =>
			url.includes('cursor=older')
				? ok({ items: [snapshot(1, [old])], next_cursor: null })
				: ok({ items: [snapshot(3, [renamed]), snapshot(2, [renamed])], next_cursor: 'older' }),
		);
		const skillRevision = vi.fn(() => skillComparison(3, [old]));
		const { user, calls } = await edit({
			details: {
				i_1: { ...integration, current_version: 3, config: { ...latest, skills: [renamed] } },
			},
			versions,
			skillRevision,
		});
		await user.click(button('History'));
		await user.click(await screen.findByRole('button', { name: 'Load older versions' }));
		await user.selectOptions(await screen.findByLabelText('Skill history name'), 'legacy');
		expect(versions).toHaveBeenCalledTimes(2);
		expect(skillRevision).not.toHaveBeenCalled();
		await user.click(button(/v2 · Removed/));
		expect(await screen.findByText(/Removed or renamed/)).toBeVisible();
		expect(screen.getByText('Removed')).toHaveTextContent('assets/chart');
		expect(screen.queryByRole('button', { name: 'Preview restore' })).toBeNull();
		await user.click(button(/v1 · Added/));
		await user.click(await screen.findByRole('button', { name: 'Preview restore' }));
		expect(skillRevision.mock.calls).toEqual([[1]]);
		await user.click(button('Restore skill'));
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0].body).toMatchObject({ config: { ...latest, skills: [renamed, old] } });
	});

	it('blocks an older same-name preview if a version disappears during refresh', async () => {
		const versions = vi
			.fn()
			.mockImplementationOnce(historyOptions().versions)
			.mockImplementation(() =>
				ok({ items: [snapshot(3, config.skills), snapshot(1, [original])], next_cursor: null }),
			);
		const { user, calls } = await edit({ ...historyOptions(), versions });
		await previewOriginal(user);
		await returnToTab();
		expect(await screen.findByText(/Missing versions prevent/)).toBeVisible();
		expect(button('Restore skill')).toBeDisabled();
		expect(calls).toHaveLength(0);
	});

	it('blocks restore if a comparison sees a newer head with the same version', async () => {
		const { user } = await edit({
			...historyOptions(),
			skillRevision: () => skillComparison(3, [original], 'changed'),
		});
		await openSkillChange(user, /v1 · Added/);
		expect(await screen.findByText(/This integration changed/)).toBeVisible();
		expect(button('Preview restore')).toBeDisabled();
	});

	it('explains a deployment conflict reported at restore time', async () => {
		const { user, calls } = await edit({
			...historyOptions(),
			patchError: () =>
				Response.json(
					{
						success: false,
						error: {
							code: 'VALIDATION_ERROR',
							message: 'The deployment already provides skill “legacy”.',
						},
					},
					{ status: 422 },
				),
		});
		await previewOriginal(user);
		await user.click(button('Restore skill'));
		expect(await screen.findByText(/deployment already provides/)).toBeVisible();
		expect(button('Restore skill')).toBeDisabled();
		expect(calls).toHaveLength(1);
	});

	it('blocks recreating a removed skill when the integration is full', async () => {
		const skills = Array.from({ length: 16 }, (_, i) => ({ name: `guide-${i}`, content: 'Guide' }));
		const { user, calls } = await edit({
			details: { i_1: { ...integration, current_version: 2, config: { skills } } },
			skillRevision: () => skillComparison(2),
			versions: () =>
				ok({ items: [snapshot(2, skills), snapshot(1, [original])], next_cursor: null }),
		});
		await user.click(button('History'));
		await user.selectOptions(await screen.findByLabelText('Skill history name'), 'legacy');
		await user.click(button(/v1 · Added/));
		expect(await screen.findByRole('button', { name: 'Preview restore' })).toBeDisabled();
		expect(screen.getByText(/limit of 16/)).toBeVisible();
		expect(calls).toHaveLength(0);
	});

	it('retains loaded changes and retries an older page after a transient error', async () => {
		const versions = vi
			.fn()
			.mockImplementationOnce(firstHistoryPage)
			.mockImplementationOnce(serverError)
			.mockImplementation(() => ok({ items: [snapshot(1, [original])], next_cursor: null }));
		const { user } = await edit({ ...historyOptions(), versions });
		await user.click(button('History'));
		await user.click(await screen.findByRole('button', { name: 'Load older versions' }));
		expect(await screen.findByText(/Could not load older/)).toBeVisible();
		expect(button(/v3 · Edited/)).toBeVisible();
		await user.click(button('Load older versions'));
		expect(await screen.findByRole('button', { name: /v1 · Added/ })).toBeVisible();
		expect(screen.queryByText(/Could not load older/)).toBeNull();
		expect(versions).toHaveBeenCalledTimes(3);
	});

	it.each([false, true])(
		'prevents overwriting a reused name even when removal history is missing (%s)',
		async (missing) => {
			const { user, calls } = await edit({
				...historyOptions(),
				versions: () =>
					ok({
						items: [
							snapshot(3, config.skills),
							...(missing ? [] : [snapshot(2, [])]),
							snapshot(1, [original]),
						],
						next_cursor: null,
					}),
			});
			await openSkillChange(user, /v1 · Added/);
			expect(
				screen.getByText(missing ? /Missing versions prevent/ : /This name was reused/),
			).toBeVisible();
			if (missing) expect(screen.getByText('Unknown author')).toBeVisible();
			expect(await screen.findByRole('button', { name: 'Preview restore' })).toBeDisabled();
			expect(calls).toHaveLength(0);
		},
	);

	it('rechecks peers after preview and clears the conflict when reviewing another skill', async () => {
		const peer = { ...integration, id: 'other', name: 'peer' };
		const entries = [integration];
		const { user, calls } = await edit({
			entries,
			details: {
				i_1: { ...integration, current_version: 3, config: { skills: [config.skills[1]] } },
				other: { ...peer, config: { skills: [original] } },
			},
			skillRevision: () =>
				skillComparison(3, [original, { name: 'report', content: 'Earlier report' }]),
			versions: () =>
				ok({
					items: [
						snapshot(3, [config.skills[1]]),
						snapshot(2, [config.skills[1]]),
						snapshot(1, [original, { name: 'report', content: 'Earlier report' }]),
					],
					next_cursor: null,
				}),
		});
		await user.click(button('History'));
		await user.selectOptions(await screen.findByLabelText('Skill history name'), 'legacy');
		await user.click(button(/v1 · Added/));
		await user.click(await screen.findByRole('button', { name: 'Preview restore' }));
		entries.push(peer);
		await user.click(button('Restore skill'));
		expect(await screen.findByText(/“peer” integration already uses/)).toBeVisible();
		expect(calls).toHaveLength(0);

		await user.click(button('Back'));
		await user.selectOptions(screen.getByLabelText('Skill history name'), 'report');
		await user.click(button(/v1 · Added/));
		await user.click(await screen.findByRole('button', { name: 'Preview restore' }));
		expect(screen.getByLabelText('Full SKILL.md')).toHaveTextContent('Earlier report');
		expect(button('Restore skill')).toBeEnabled();
		expect(calls).toHaveLength(0);
	});

	it.each(['"2026-10-01T00:00:00Z"', 'W/"2026-10-01T00:00:00Z"'])(
		'previews and restores only the selected skill over unrelated changes using the opened ETag %s',
		async (detailEtag) => {
			const updatedAt = '2026-10-01T00:00:00Z';
			const skillRevision = vi.fn((v: number) =>
				skillComparison(3, v === 1 ? [original] : config.skills, updatedAt),
			);
			const { user, calls, search } = await edit({
				...historyOptions(),
				skillRevision,
				detailEtag,
				details: {
					i_1: { ...integration, current_version: 3, updated_at: updatedAt, config: latest },
				},
			});
			await user.type(search, 'legacy{Enter}');
			await user.click(button('History'));
			const edited = await screen.findByRole('button', { name: /v2 · Edited/ });
			expect(skillRevision).not.toHaveBeenCalled();
			await user.click(edited);
			expect(await screen.findByText('Original guide → No metadata')).toBeVisible();
			await user.click(await screen.findByRole('button', { name: /v1 · Added/ }));
			expect(skillRevision.mock.calls).toEqual([[1], [2]]);
			expect(screen.queryByRole('button', { name: /v3 ·/ })).toBeNull();
			await user.click(await screen.findByRole('button', { name: 'Preview restore' }));
			expect(screen.getByLabelText('Full SKILL.md')).toHaveTextContent(original.content);
			expect(calls).toHaveLength(0);
			await user.click(button('Restore skill'));
			await waitFor(() => expect(calls).toHaveLength(1));
			expect(calls[0].headers['if-match']).toBe(detailEtag);
			expect(calls[0].body).toEqual({
				config: { ...latest, skills: [original, config.skills[1]] },
				change_note: 'Restored skill from v1',
			});
		},
	);

	it('can recreate a removed skill and stops on a concurrent update', async () => {
		const user = setupUser();
		const versions = vi
			.fn()
			.mockImplementationOnce(historyOptions(true).versions)
			.mockImplementation(() =>
				ok({ items: [snapshot(4, []), snapshot(3, []), snapshot(2, [])], next_cursor: 'older' }),
			);
		const { calls } = setup(
			{},
			{
				kinds: [agentKind],
				entries: [integration],
				...historyOptions(true),
				versions,
				patchError: () =>
					Response.json(
						{ success: false, error: { code: 'PRECONDITION_FAILED', message: 'Stale' } },
						{ status: 412 },
					),
			},
		);
		await user.click(await screen.findByRole('button', { name: 'Edit team' }));
		await user.click(await screen.findByRole('button', { name: 'History' }));
		expect(await screen.findByRole('button', { name: /v2 · Removed/ })).toBeVisible();
		await user.click(button(/v1 · Added/));
		await user.click(await screen.findByRole('button', { name: 'Preview restore' }));
		expect(screen.getByText(/Recreate/)).toBeVisible();
		await user.click(button('Restore skill'));
		expect(await screen.findByText(/This integration changed/)).toBeVisible();
		await waitFor(() => expect(versions).toHaveBeenCalledTimes(2));
		expect(screen.getByLabelText('Full SKILL.md')).toHaveTextContent(original.content);
		expect(button('Restore skill')).toBeDisabled();
		expect(calls).toHaveLength(1);
		expect(calls[0].body).toMatchObject({ config: { ...latest, skills: [original] } });
	});

	it('does not restore over an unsaved draft', async () => {
		const { user, calls } = await edit(historyOptions());
		await user.type(screen.getByLabelText('Instructions'), '!');
		await openSkillChange(user, /v1 · Added/);
		expect(await screen.findByRole('button', { name: 'Preview restore' })).toBeDisabled();
		expect(screen.getByText(/Save or discard your draft/)).toBeVisible();
		expect(calls).toHaveLength(0);
	});

	it('searches by description, previews and edits by keyboard without dropping settings or other drafts', async () => {
		const { user, calls, search } = await edit();
		await user.type(screen.getByLabelText('Instructions'), '!');
		await user.type(search, 'SUMMARY{Enter}');
		expect(screen.getByLabelText('Skill name')).toHaveFocus();
		expect(calls).toHaveLength(0);
		await user.type(screen.getByLabelText('SKILL.md'), '!');
		await user.click(button('Preview'));
		expect(screen.getByRole('heading', { name: 'Overview!' })).toBeVisible();
		await user.click(button('All skills'));
		expect(screen.getByRole('searchbox')).toHaveFocus();
		await user.keyboard('{Escape}leg{Tab}{Enter}');
		expect(screen.getByLabelText('Skill name')).toHaveValue('legacy');
		expect(screen.getByText(/Missing YAML/)).toBeVisible();
		await user.type(screen.getByLabelText('Skill name'), '-guide');
		await user.click(button('Save changes'));
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0]).toMatchObject({
			method: 'PATCH',
			headers: { 'if-match': '"1"' },
			body: {
				config: {
					...config,
					instructions: `${config.instructions}!`,
					skills: [
						{ name: 'legacy-guide', content: 'No metadata' },
						{ ...config.skills[1], content: `${config.skills[1].content}!` },
					],
				},
			},
		});
	});

	it('creates, duplicates and removes drafts and blocks invalid hidden entries', async () => {
		const { user, calls } = await edit();
		await user.click(button('New skill'));
		const field = screen.getByLabelText('Skill name');
		await user.clear(field);
		await user.type(field, 'marimo-pair');
		expect(screen.getByText(/reserved by the sandbox/)).toBeVisible();
		await user.clear(field);
		await user.type(field, 'report');
		await user.click(button('All skills'));
		await user.click(button('Save changes'));
		expect(calls).toHaveLength(0);
		expect(screen.getAllByText(/Another skill already/).length).toBeGreaterThan(0);
		await user.click(screen.getAllByRole('button', { name: /^report/ })[1]);
		await user.clear(screen.getByLabelText('Skill name'));
		await user.type(screen.getByLabelText('Skill name'), 'guide');
		await user.click(button('Duplicate'));
		expect(screen.getByLabelText('Skill name')).toHaveValue('guide-copy');
		await user.click(button('Remove skill'));
		await user.click(button('Remove'));
		await user.click(button('Save changes'));
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0].body).toMatchObject({
			config: {
				skills: [
					...config.skills,
					{ name: 'guide', content: expect.stringContaining('name: "guide"') },
				],
			},
		});
	});

	it('can save after briefly matching an inherited name and returning to the original peers', async () => {
		const user = setupUser();
		const inheritedSettings = vi.fn(() =>
			ok({ kind: 'agent_context', skills: [{ name: 'new-skill', content: 'Inherited' }] }),
		);
		const { calls } = setup(
			{},
			{ kinds: [agentKind], entries: [{ ...integration, scope: 'org' }], inheritedSettings },
		);
		await user.click(await screen.findByRole('button', { name: 'Add integration' }));
		await user.click(await screen.findByTestId('kind-card'));
		await user.click(await screen.findByRole('button', { name: 'New skill' }, { timeout: 4000 }));
		expect(chatOptIn()).not.toBeChecked();
		await waitFor(() => expect(inheritedSettings).toHaveBeenCalled());
		const field = screen.getByLabelText('Skill name');
		await user.clear(field);
		await user.type(field, 'new-skill');
		await screen.findByText(/“team” integration already uses/);
		const name = screen.getByLabelText('Name');
		await user.type(name, 'team');
		await waitFor(() => expect(screen.queryByText(/“team” integration already uses/)).toBeNull());
		await user.type(name, '-local');
		await waitFor(() => expect(button('Add integration')).toBeEnabled());
		expect(screen.getByText(/“team” integration already uses/)).toBeVisible();
		await user.type(field, '-local');
		await user.click(button('Add integration'));
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0].body).toMatchObject({
			name: 'team-local',
			config: { skills: [{ name: 'new-skill-local' }] },
		});
	});

	it.each(['existing', 'new'])(
		'rechecks the %s peer at submit and preserves the draft on a collision',
		async (state) => {
			const other = { ...integration, id: 'other', name: 'other' };
			const entries = [integration];
			if (state === 'existing') entries.push(other);
			const details: Record<string, IntegrationDetail> = {
				i_1: { ...integration, config },
				other: { ...other, config: {} },
			};
			const { user, calls, search } = await edit({ entries, details });
			await user.type(search, 'report{Enter}');
			await user.type(screen.getByLabelText('SKILL.md'), ' draft');
			await waitFor(() => expect(button('Save changes')).toBeEnabled());
			if (state === 'new') entries.push(other);
			details.other = {
				...other,
				current_version: 2,
				config: { skills: [{ name: 'report', content: 'Other changes' }] },
			};
			await user.click(button('Save changes'));
			expect(
				await screen.findByRole('button', { name: /“other” integration already uses/ }),
			).toBeVisible();
			expect(calls).toHaveLength(0);
			expect(screen.getByLabelText('SKILL.md')).toHaveValue(`${config.skills[1].content} draft`);
			await user.type(screen.getByLabelText('Skill name'), '-local');
			await user.click(button('Save changes'));
			await waitFor(() => expect(calls).toHaveLength(1));
			expect(calls[0]).toMatchObject({
				headers: { 'if-match': '"1"' },
				body: { config: { skills: [config.skills[0], { name: 'report-local' }] } },
			});
		},
	);

	it('does not save with cached names if refreshing the integration list fails', async () => {
		const { user, calls, search } = await edit();
		await user.type(search, 'report{Enter}');
		await user.type(screen.getByLabelText('SKILL.md'), ' draft');
		await waitFor(() => expect(button('Save changes')).toBeEnabled());
		vi.mocked(fetch).mockResolvedValueOnce(serverError());
		await user.click(button('Save changes'));
		await screen.findByText(/Could not check for conflicting/);
		expect(calls).toHaveLength(0);
		expect(screen.getByLabelText('SKILL.md')).toHaveValue(`${config.skills[1].content} draft`);
		await user.click(button('Retry'));
		await waitFor(() => expect(button('Save changes')).toBeEnabled());
		await user.click(button('Save changes'));
		await waitFor(() => expect(calls).toHaveLength(1));
	});

	it('waits for inherited settings on submit and handles access loss without saving', async () => {
		const pending = deferred<Response>();
		const inheritedSettings = vi.fn(() => Promise.resolve(ok({ kind: 'agent_context' })));
		const { user, calls } = await edit({
			entries: [integration, { ...integration, id: 'org', scope: 'org', name: 'org' }],
			inheritedSettings,
		});
		await waitFor(() => expect(button('Save changes')).toBeEnabled());
		inheritedSettings.mockImplementationOnce(() => pending.promise);
		await user.click(button('Save changes'));
		await screen.findByText('Checking skill names…');
		expect(calls).toHaveLength(0);
		await act(async () => pending.resolve(notFound()));
		await screen.findByText(/Could not check for conflicting/);
		expect(button('Save changes')).toBeDisabled();
		expect(calls).toHaveLength(0);
	});

	it('leaves hidden overrides to the server and keeps the draft after a rejected rename', async () => {
		const inheritedSettings = vi.fn(notFound);
		const message = 'Renaming this integration would cause a skill name conflict.';
		const { user, calls } = await edit({
			entries: [integration, { ...integration, id: 'org', scope: 'org', shadowed: true }],
			inheritedSettings,
			patchError: () =>
				Response.json(
					{ success: false, error: { code: 'VALIDATION_ERROR', message } },
					{ status: 422 },
				),
		});
		const name = screen.getByLabelText('Name');
		await user.clear(name);
		await user.type(name, 'local');
		await user.click(button('Save changes'));
		await screen.findByText(message);
		expect(inheritedSettings).not.toHaveBeenCalled();
		expect(calls).toHaveLength(1);
		expect(name).toHaveValue('local');
		expect(button('Save changes')).toBeEnabled();
	});

	it('checks active project and inherited names, skips overrides, and opens filtered errors', async () => {
		const other = { ...integration, id: 'other', name: 'other' };
		const org = { ...integration, scope: 'org' as const, id: 'org', name: 'shared' };
		const inheritedSettings = vi.fn(() =>
			ok({ kind: 'agent_context', skills: [{ name: 'report', content: '' }] }),
		);
		const { user, calls, search } = await edit({
			entries: [
				integration,
				other,
				org,
				{ ...org, id: 'off', enabled: false },
				{ ...org, id: 'hidden', shadowed: true },
			],
			details: {
				i_1: { ...integration, config },
				other: { ...other, config: { skills: [{ name: 'legacy', content: '' }] } },
			},
			inheritedSettings,
		});
		await user.type(search, 'no results{Enter}');
		expect(screen.getByText('No matching skills.')).toBeVisible();
		await user.click(button('Save changes'));
		expect(calls).toHaveLength(0);
		expect(inheritedSettings).toHaveBeenCalledTimes(2);
		expect(button(/“other” integration/)).toBeVisible();
		await user.click(button(/“shared” integration/));
		expect(screen.getByLabelText('Skill name')).toHaveFocus();
		expect(screen.getByLabelText('Skill name')).toHaveValue('report');
	});

	it('keeps the draft when name checks fail and retries on request', async () => {
		const inheritedSettings = vi
			.fn(() => ok({ kind: 'agent_context' }))
			.mockImplementationOnce(serverError);
		const { user, calls, search } = await edit({
			entries: [integration, { ...integration, id: 'org', name: 'shared', scope: 'org' }],
			inheritedSettings,
		});
		await user.click(chatOptIn());
		await user.type(search, 'legacy{Enter}');
		await user.type(screen.getByLabelText('SKILL.md'), ' draft');
		expect(button('Save changes')).toBeDisabled();
		await user.click(button('Retry'));
		await waitFor(() => expect(button('Save changes')).toBeEnabled());
		await user.click(button('Save changes'));
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0].body).toMatchObject({
			config: {
				allow_skill_updates_from_chat: true,
				skills: [{ content: 'No metadata draft' }, config.skills[1]],
			},
		});
	});

	it('blocks oversized content in preview and accepts the exact UTF-8 limit', async () => {
		const { user, search, calls } = await edit();
		await user.type(search, 'legacy{Enter}');
		const limit = 'é'.repeat(32768);
		fireEvent.change(screen.getByLabelText('SKILL.md'), { target: { value: `${limit}x` } });
		await user.click(button('Preview'));
		await user.click(button('Save changes'));
		expect(calls).toHaveLength(0);
		await user.click(button(/exceeds 64 KiB/));
		expect(screen.getByLabelText('SKILL.md')).toHaveFocus();
		fireEvent.change(screen.getByLabelText('SKILL.md'), { target: { value: limit } });
		await user.click(button('Save changes'));
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0].body).toMatchObject({
			config: { skills: [{ content: limit }, config.skills[1]] },
		});
	});

	it('prevents both add paths at capacity and requires confirmation to free a slot', async () => {
		const skills = Array.from({ length: 16 }, (_, index) => ({
			name: `sample-${index}`,
			content: 'Text',
		}));
		const { user } = await edit({ details: { i_1: { ...integration, config: { skills } } } });
		expect(button('New skill')).toBeDisabled();
		await user.click(button(/^sample-0/));
		expect(button('Duplicate')).toBeDisabled();
		await user.click(button('Remove skill'));
		await user.click(button('Cancel'));
		expect(button('Remove skill')).toHaveFocus();
		await user.keyboard('{Enter}{Escape}');
		expect(button('Remove skill')).toHaveFocus();
		expect(screen.getByLabelText('Skill name')).toHaveValue('sample-0');
		await user.click(button('Remove skill'));
		await user.click(button('Remove'));
		expect(button('New skill')).toBeEnabled();
	});

	it('previews malformed frontmatter without rendering raw HTML or loading remote images', async () => {
		const { user, search } = await edit();
		await user.type(search, 'report{Enter}');
		const content =
			'---\nname: [\n---\n# Notes\n\n<img src="https://example.org/a">\n\n![alt](https://example.org/b)';
		fireEvent.change(screen.getByLabelText('SKILL.md'), { target: { value: content } });
		await user.click(button('Preview'));
		expect(screen.getByText(/Invalid YAML frontmatter/)).toBeVisible();
		expect(screen.getByRole('heading', { name: 'Notes' })).toBeVisible();
		expect(screen.getByRole('region', { name: 'Skills' }).querySelector('img')).toBeNull();
		await user.click(button('Edit Markdown'));
		expect(screen.getByLabelText('SKILL.md')).toHaveValue(content);
	});

	it('allows removing the last skill and preserves all other settings', async () => {
		const { user, calls } = await edit();
		for (const skill of config.skills) {
			await user.click(button(new RegExp(`^${skill.name}`)));
			await user.click(button('Remove skill'));
			await user.click(button('Remove'));
		}
		expect(button('New skill')).toHaveFocus();
		await user.click(button('Save changes'));
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0].body).toEqual({
			name: 'team',
			config: {
				instructions: config.instructions,
				opencode_json: config.opencode_json,
				claude_settings_json: config.claude_settings_json,
			},
		});
	});

	it('keeps edits after a failed save and protects them on dismissal', async () => {
		const { user, search } = await edit({ patchError: true });
		await user.type(search, 'report{Enter}');
		await user.type(screen.getByLabelText('SKILL.md'), ' unsaved');
		await user.click(button('Save changes'));
		await screen.findByText('boom');
		await user.click(button('Back'));
		await user.click(button('Cancel'));
		expect(screen.getByLabelText('SKILL.md')).toHaveValue(`${config.skills[1].content} unsaved`);
		expect(button('Save changes')).toBeEnabled();
	});

	it('keeps the draft visible after a stale revision and never retries with the new token', async () => {
		const { user, search } = await edit({
			patchError: staleVersion,
		});
		await user.click(chatOptIn());
		await user.type(search, 'legacy{Enter}');
		await user.type(screen.getByLabelText('SKILL.md'), ' draft');
		await user.click(button('Save changes'));
		expect(await screen.findByText(/integration changed while/)).toBeVisible();
		expect(screen.getByLabelText('SKILL.md')).toHaveValue('No metadata draft');
		expect(chatOptIn()).toBeChecked();
		expect(button('Save changes')).toBeDisabled();
	});

	it('allows searching and reading inherited skills without editing', async () => {
		const user = setupUser();
		const { calls } = setup(
			{},
			{
				kinds: [agentKind],
				entries: [{ ...integration, scope: 'org' }],
				inheritedSettings: () => ok({ kind: 'agent_context', skills: config.skills }),
			},
		);
		await user.click(await screen.findByRole('button', { name: 'View team' }));
		await user.type(await screen.findByRole('searchbox'), 'report{Enter}');
		expect(screen.getByRole('heading', { name: 'Overview' })).toBeVisible();
		await user.click(button('View source'));
		expect(screen.getByLabelText('SKILL.md')).toHaveAttribute('readonly');
		expect(screen.queryByText('Allow skill updates from chat')).toBeNull();
		expect(
			screen.queryByRole('button', {
				name: /History|Duplicate|New skill|Remove skill|Save changes/,
			}),
		).toBeNull();
		expect(calls).toHaveLength(0);
	});
});

describe('ProjectIntegrationsPanel — inherited org defaults', () => {
	const tools = entry({ id: 'org-tools', name: 'tools', kind: 'mcp_server', scope: 'org' });
	const team = entry({ scope: 'org', kind: 'agent_context', name: 'team' });

	it('keeps inherited links on the summary for non-managers', async () => {
		const inheritedSettings = vi.fn(notFound);
		setup(
			{ project: project({ your_role: 'editor' }) },
			{ kinds: [], entries: [tools], inheritedSettings },
			'/projects/p_1/integrations?iid=org-tools',
		);
		const dialog = within(await screen.findByRole('dialog', { name: 'tools' }));
		expect(dialog.getByText(/Organization default/)).toBeVisible();
		expect(inheritedSettings).not.toHaveBeenCalled();
	});

	it.each(['link', 'button'] as const)(
		'opens the inherited MCP settings from a %s',
		async (via) => {
			const user = setupUser();
			const inheritedSettings = vi.fn(() =>
				ok({ kind: 'mcp_server', allowed_tools: [{ name: 'search' }], send_user_identity: true }),
			);
			setup(
				{},
				{ kinds: [], entries: [tools], inheritedSettings },
				via === 'link' ? '/projects/p_1/integrations?iid=org-tools' : undefined,
			);
			if (via === 'button')
				await user.click(await screen.findByRole('button', { name: 'View tools' }));
			const dialog = within(await screen.findByRole('dialog', { name: 'tools' }));
			expect(await dialog.findByText('search')).toBeInTheDocument();
			expect(inheritedSettings).toHaveBeenCalledOnce();
			expect(dialog.getByText('Yes')).toBeInTheDocument();
			expect(dialog.getByText(/Super admins manage this entry in Org defaults/)).toBeVisible();
			expect(dialog.queryByRole('button', { name: /save/i })).not.toBeInTheDocument();
		},
	);

	it.each([403, 404, 503])(
		'hides cached settings during a refetch and after HTTP %i',
		async (status) => {
			const user = setupUser();
			const pending = deferred<Response>();

			const { client } = setup(
				{},
				{ kinds: [], entries: [tools], inheritedSettings: () => pending.promise },
			);
			client.setQueryData(projectKeys.inheritedSettings(PID, tools.id), {
				kind: 'mcp_server',
				allowed_tools: [{ name: 'cached-tool' }],
			});
			await user.click(await screen.findByRole('button', { name: 'View tools' }));
			const dialog = within(await screen.findByRole('dialog', { name: 'tools' }));
			expect(dialog.queryByText('cached-tool')).not.toBeInTheDocument();
			pending.resolve(
				Response.json(
					{ success: false, error: { code: 'UNAVAILABLE', message: 'Unavailable' } },
					{ status },
				),
			);
			expect(await dialog.findByRole('alert')).toHaveTextContent(
				'Could not load inherited settings.',
			);
			expect(dialog.queryByText('cached-tool')).not.toBeInTheDocument();
		},
	);

	it.each(['viewer', 'editor'] as const)('shows only the summary to a %s', async (role) => {
		const inheritedSettings = vi.fn(() => ok({ kind: 'agent_context' }));
		setup(
			{ project: project({ your_role: role }) },
			{
				kinds: [],
				inheritedSettings,
				entries: [team],
			},
		);
		expect(await screen.findByText('team')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'View team' })).not.toBeInTheDocument();
		expect(inheritedSettings).not.toHaveBeenCalled();
	});

	it('shows empty agent settings and keeps disabled and overridden settings closed', async () => {
		const user = setupUser();

		setup(
			{},
			{
				kinds: [],
				inheritedSettings: () => ok({ kind: 'agent_context' }),
				entries: [
					team,
					{ ...team, id: 'disabled', name: 'disabled-tools', enabled: false, kind: 'mcp_server' },
					{ ...team, id: 'shadowed', name: 'overridden-team', shadowed: true },
				],
			},
		);
		await screen.findByText('team');
		expect(screen.queryAllByRole('button', { name: /^View / })).toHaveLength(1);
		await user.click(screen.getByRole('button', { name: 'View team' }));
		expect(await screen.findByText('No instructions configured.')).toBeInTheDocument();
		expect(await screen.findByText('No skills configured.')).toBeInTheDocument();
	});

	it('marks inherited entries and hides their controls, even for a project manager', async () => {
		setup(
			{},
			{
				kinds: [postgresKind],
				entries: [
					entry(),
					entry({ id: 'org_1', name: 'warehouse', scope: 'org' }),
					entry({ id: 'org_2', name: 'prod-db', scope: 'org', shadowed: true }),
				],
			},
		);
		const rows = await screen.findAllByTestId('integration-row');
		expect(rows).toHaveLength(3);
		expect(screen.getAllByText('org')).toHaveLength(2);
		expect(screen.getByText('overridden')).toBeInTheDocument();

		// The project-owned row keeps its controls; inherited rows have none.
		expect(screen.getAllByRole('button', { name: 'Disable' })).toHaveLength(1);
		expect(screen.queryByRole('button', { name: 'Edit warehouse' })).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Delete warehouse' })).not.toBeInTheDocument();
	});
});

describe('OrgIntegrationsDialog', () => {
	function setupOrg(fetchOpts: FetchOpts) {
		const calls = makeFetch(fetchOpts);
		const client = createTestQueryClient();
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>
				{children}
				<Toaster />
			</QueryClientProvider>
		);
		render(<OrgIntegrationsDialog isOpen onClose={vi.fn()} />, { wrapper });
		return { calls, client };
	}

	const shared = entry({ scope: 'org', updated_at: '2026-10-01T00:00:00.000Z' });
	const orgOptions = {
		kinds: [postgresKind],
		entries: [],
		orgEntries: [shared],
		details: { i_1: { ...shared, config: { host: 'db.internal' } } },
	};
	function inventoryPage(
		items: unknown[],
		scanned: number,
		{
			partial = false,
			total = items.length,
			cursor = null,
		}: { partial?: boolean; total?: number; cursor?: string | null } = {},
	) {
		return ok({
			items,
			total,
			next_cursor: cursor,
			coverage: { partial, projects_scanned: scanned },
		});
	}

	function expectOverrides(view: ReturnType<typeof within>) {
		expect(view.getByText(/Beta/).closest('li')).toHaveTextContent('Project override');
		expect(view.getByText(/Gamma/).closest('li')).toHaveTextContent('Blocked by disabled override');
	}

	function scan(defaultEntry = shared) {
		const projects = ['Alpha', 'Beta', 'Gamma'].map((project_name, index) => ({
			project_id: `p_${index}`,
			project_name,
			shadowed: index !== 0,
		}));
		return inventoryPage(
			[
				{ ...defaultEntry, projects },
				...projects.slice(1).map((project, index) => ({
					...entry({ id: `override_${index}`, kind: 's3', enabled: index === 0 }),
					projects: [{ ...project, shadowed: false }],
				})),
			],
			projects.length,
			{ partial: true },
		);
	}

	function setupInventoryRefresh(first: () => Response, options: Partial<FetchOpts> = {}) {
		const pending = deferred<Response>();
		const { client, calls } = setupOrg({
			...orgOptions,
			...options,
			inventory: vi
				.fn()
				.mockImplementationOnce(first)
				.mockImplementation(() => pending.promise),
		});
		async function refresh() {
			await act(async () => {
				void client.invalidateQueries({ queryKey: inventoryKey });
			});
		}
		return { calls, refresh, resolve: pending.resolve };
	}

	it.each([
		[mcpServer, /MCP tools on each turn/, { url: 'https://tools.example/mcp' }],
		[
			chatTraces,
			/trace destinations on each turn/,
			{ destination: { type: 'otlp', url: 'https://example.org/v1/traces' } },
		],
	] as const)(
		'explains chat timing for $kind in the editor and emergency disable',
		async (definition, timing, config) => {
			const user = setupUser();
			const registry = new IntegrationRegistry();
			registry.register(definition);
			const item = { ...shared, kind: definition.kind };
			const inventory = vi
				.fn()
				.mockImplementationOnce(() => scan(item))
				.mockImplementation(serverError);
			setupOrg({
				...orgOptions,
				kinds: [
					{ ...registry.describe(item.kind), secret_sources: { inline: true, references: [] } },
				],
				orgEntries: [item],
				details: { i_1: { ...item, config } },
				inventory,
			});
			await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
			expect(await screen.findByText(/Alpha/)).toBeVisible();
			expect(screen.getByText(timing)).toHaveTextContent('existing conversations');
			expect(screen.queryByText(/restart|snapshots|launches|job runs/i)).toBeNull();
			await user.click(screen.getByRole('button', { name: 'Back' }));
			const review = await reviewDisable(user);
			expect(review.getByText(timing)).toBeVisible();
			expect(review.queryByText(/new sessions|job runs/i)).toBeNull();
		},
	);

	const agent = { ...shared, kind: 'agent_context', current_version: 2 };
	const skills = [{ ...original, content: 'Edited guide' }];
	const agentOptions = {
		...orgOptions,
		kinds: [agentKind],
		orgEntries: [agent],
		details: { i_1: { ...agent, config: { skills } } },
		skillRevision: () => skillComparison(2, [original], agent.updated_at),
		versions: () =>
			ok({ items: [snapshot(2, skills), snapshot(1, [original])], next_cursor: null }),
	};

	it('hides an org preview when access to the comparison is revoked', async () => {
		const user = setupUser();
		const skillRevision = vi
			.fn()
			.mockImplementationOnce(agentOptions.skillRevision)
			.mockImplementation(denied);
		const { calls } = setupOrg({ ...agentOptions, inventory: () => scan(agent), skillRevision });
		await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
		await screen.findByText(/Alpha/);
		await previewOriginal(user);
		await returnToTab();
		expect(await screen.findByText(/no longer have access/)).toBeVisible();
		expect(screen.queryByLabelText('Full SKILL.md')).toBeNull();
		expect(calls).toHaveLength(0);
	});

	it('explains both chat and sandbox timing for Agent context, including emergency disable', async () => {
		const user = setupUser();
		const inventory = vi
			.fn()
			.mockImplementationOnce(() => scan(agent))
			.mockImplementation(serverError);
		setupOrg({ ...agentOptions, inventory });
		const dialog = await openIntegrationConfirmation(user, 'Disable');
		expect(await dialog.findByText(/Alpha/)).toBeVisible();
		const timing = /instructions and skills on each turn, including in existing conversations/;
		expect(dialog.getByText(timing)).toBeVisible();
		expect(dialog.getByText(/snapshots/)).toHaveTextContent('new sessions and job runs');
		expect(dialog.getByText(/prevent launches/)).toBeVisible();
		await user.click(dialog.getByRole('button', { name: 'Refresh preview' }));
		await user.click(await dialog.findByRole('button', { name: 'Review emergency disable' }));
		const review = within(await screen.findByRole('dialog', { name: 'Emergency disable' }));
		expect(review.getByText(timing)).toHaveTextContent(/New sessions and job runs/);
	});

	it.each(['partial', 'failed', 'no coverage'])(
		'keeps History closed until a delayed org preview is visible (%s)',
		async (result) => {
			const user = setupUser();
			const pending = deferred<Response>();
			const versions = vi.fn(agentOptions.versions);
			const inventory = vi
				.fn()
				.mockImplementationOnce(() => pending.promise)
				.mockImplementation(() => scan(agent));
			const { calls } = setupOrg({ ...agentOptions, versions, inventory });
			await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
			const history = await screen.findByRole('button', { name: 'History' }, { timeout: 4000 });
			expect(screen.getByText('Checking projects…')).toBeVisible();
			expect(history).toBeDisabled();
			// A disabled pointer press can leave React Aria ignoring Enter after the scan finishes.
			expect(history).toHaveClass('disabled:pointer-events-none');
			history.click();
			if (result === 'partial') {
				pending.resolve(scan(agent));
			} else {
				const failed = result === 'failed';
				pending.resolve(failed ? serverError() : inventoryPage([], 0, { partial: true }));
				expect(
					await screen.findByText(failed ? /Could not load projects/ : /Impact is unknown/),
				).toBeVisible();
				expect(history).toBeDisabled();
				await user.click(screen.getByRole('button', { name: 'Refresh preview' }));
			}
			expect(await screen.findByText(/Alpha/)).toBeVisible();
			expect(screen.getByText(/Incomplete scan/)).toBeVisible();
			expect(versions).not.toHaveBeenCalled();
			expectOverrides(within(screen.getByRole('region', { name: 'Project impact' })));
			expect(history).toBeEnabled();
			history.focus();
			expect(history).toHaveFocus();
			await user.keyboard('{Enter}');
			expect(await screen.findByRole('dialog', { name: 'Skill history' })).toBeVisible();
			await waitFor(() => expect(versions).toHaveBeenCalledOnce());
			expect(calls).toHaveLength(0);
		},
	);

	it.each(['current', 'stale'])(
		'keeps the selected org skill revision while rechecking impact (%s)',
		async (result) => {
			const user = setupUser();
			const { calls, refresh, resolve } = setupInventoryRefresh(() => scan(agent), agentOptions);
			await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
			await screen.findByText(/Alpha/);
			await previewOriginal(user);
			const restore = screen.getByRole('button', { name: 'Restore skill' });
			expect(restore).toBeEnabled();
			await refresh();
			await waitFor(() => expect(restore).toBeDisabled());
			expect(screen.getByLabelText('Full SKILL.md')).toHaveTextContent(original.content);
			expect(screen.getByText('Checking project impact…')).toBeVisible();
			if (result === 'current') {
				resolve(scan(agent));
				await waitFor(() => expect(restore).toBeEnabled());
			} else {
				resolve(scan({ ...agent, enabled: false }));
				expect(await screen.findByText(/Review the integration in the editor/)).toBeVisible();
				expect(restore).toBeDisabled();
			}
			expect(screen.getByLabelText('Full SKILL.md')).toHaveTextContent(original.content);
			expect(calls).toHaveLength(0);
		},
	);

	it('previews current and renamed inheritance, preserving the original ETag on concurrent edits', async () => {
		const user = setupUser();
		const { calls } = setupOrg({
			...orgOptions,
			inventory: () => scan(),
			patch: async () => staleVersion(),
		});
		await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
		const preview = within(await screen.findByRole('region', { name: 'Project impact' }));
		expect((await preview.findByText(/Alpha/)).closest('li')).toHaveTextContent('Inherits');
		expectOverrides(preview);
		expect(preview.getByText(/Incomplete scan/)).toBeVisible();
		expect(preview.getByText(/actual usage/)).toBeVisible();
		expect(preview.getByText(/snapshots/)).toHaveTextContent('new sessions');
		expect(preview.getByText(/prevent launches/)).toBeVisible();
		await user.type(screen.getByLabelText('Name'), '-new');
		expect(preview.getAllByText('Inherits')).toHaveLength(4);
		await user.click(screen.getByRole('button', { name: 'Save changes' }));
		expect(await screen.findByText(/changed while you were editing/)).toBeVisible();
		expect(calls[0].headers['if-match']).toBe(JSON.stringify(shared.updated_at));
		expect(screen.getByLabelText('Name')).toHaveValue('prod-db-new');
		expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
	});

	it('requires both a credential choice and org impact review before restoring', async () => {
		const user = setupUser();
		const current = { ...shared, current_version: 2 };
		let updated = false;
		const { calls } = setupOrg({
			...orgOptions,
			orgEntries: [current],
			details: { i_1: { ...current, config: { host: 'db.internal' } } },
			inventory: () =>
				updated
					? inventoryPage(
							[
								{
									...current,
									projects: [{ project_id: 'new', project_name: 'New project', shadowed: false }],
								},
							],
							1,
						)
					: scan(current),
			versions: (url) => {
				if (url.endsWith('/restore')) return ok({ current_version: 3 });
				if (url.endsWith('/versions/1'))
					return ok({
						etag: '"comparison"',
						updated_at: shared.updated_at,
						current_version: 2,
						current: { database: 'live', password: null },
						selected: { database: 'earlier', password: null },
						credentials: [
							{ path: 'password', can_clear: false, can_keep: true, remove_only: false },
						],
					});
				return ok({
					items: [
						{
							version: 1,
							created_at: shared.updated_at,
							created_by: 'manager',
							kind_schema_version: 1,
						},
					],
					next_cursor: null,
				});
			},
		});
		await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
		await user.click(await screen.findByRole('button', { name: 'Revision history' }));
		await user.click(await screen.findByRole('button', { name: 'Compare v1' }));
		const restore = await screen.findByRole('button', { name: 'Restore v1 as new revision' });
		expect(screen.getByText(/"earlier"/)).toBeVisible();
		expectOverrides(within(screen.getByRole('region', { name: 'Project impact' })));
		expect(restore).toBeDisabled();
		await user.selectOptions(screen.getByRole('combobox', { name: 'password' }), 'keep');
		expect(restore).toBeDisabled();
		await user.click(screen.getByRole('checkbox', { name: /I reviewed/ }));
		updated = true;
		await user.click(screen.getByRole('button', { name: 'Refresh preview' }));
		expect(await screen.findByText(/New project/)).toBeVisible();
		expect(restore).toBeDisabled();
		expect(screen.getByRole('checkbox', { name: /I reviewed/ })).not.toBeChecked();
		await user.click(screen.getByRole('checkbox', { name: /I reviewed/ }));
		await user.click(restore);
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0]).toMatchObject({
			url: expect.stringContaining('/org/integrations/i_1/versions/1/restore'),
			headers: { 'if-match': '"comparison"' },
			body: { credentials: { password: 'keep' }, confirm_impact: true },
		});
	});

	it('rejects a rename to another org default without projecting a false change', async () => {
		const user = setupUser();
		const other = entry({ id: 'other', scope: 'org', name: 'taken', enabled: false });
		const projects = [{ project_id: PID, project_name: 'Research', shadowed: false }];
		const { calls } = setupOrg({
			...orgOptions,
			orgEntries: [shared, other],
			inventory: () =>
				inventoryPage(
					[
						{ ...shared, projects },
						{ ...other, projects },
					],
					1,
				),
		});
		await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
		const name = await screen.findByLabelText('Name');
		await user.clear(name);
		await user.type(name, 'taken');
		expect(await screen.findByText(/Another org default/)).toBeVisible();
		expect(screen.queryByText(/After rename/)).toBeNull();
		expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
		await user.keyboard('{Enter}');
		expect(calls).toHaveLength(0);
		await user.type(name, '-new');
		expect(screen.getByText(/After rename/)).toBeVisible();
		expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
	});

	it('blocks a preview when the same number of rows comes back but a shadow changed across pages', async () => {
		const user = setupUser();
		const project = { project_id: PID, project_name: 'Research', shadowed: false };
		const local = entry({ id: 'local', name: 'renamed' });
		const inventory = vi
			.fn()
			.mockImplementationOnce(() =>
				inventoryPage([{ ...shared, projects: [{ ...project, shadowed: true }] }], 1, {
					total: 2,
					cursor: 'next',
				}),
			)
			.mockImplementationOnce(() =>
				inventoryPage([{ ...local, projects: [project] }], 1, { total: 2 }),
			);
		const { calls } = setupOrg({ ...orgOptions, inventory });
		await user.click(await screen.findByRole('button', { name: 'Delete prod-db' }));
		expect(await screen.findByText(/Preview incomplete/)).toBeVisible();
		expect(inventory).toHaveBeenCalledTimes(2);
		expect(screen.queryByText('Project override')).toBeNull();
		expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
		expect(calls).toHaveLength(0);
	});

	it('distinguishes potential inheritance from overrides when the default is disabled', async () => {
		const user = setupUser();
		const disabled = { ...shared, enabled: false };
		setupOrg({ ...orgOptions, orgEntries: [disabled], inventory: () => scan(disabled) });
		const dialog = await openIntegrationConfirmation(user, 'Enable');
		expect((await dialog.findByText(/Alpha/)).closest('li')).toHaveTextContent(
			'Would inherit if enabled',
		);
		expectOverrides(dialog);
	});

	it('blocks deletion when a partial scan covers no projects', async () => {
		const user = setupUser();
		const { calls } = setupOrg({
			...orgOptions,
			inventory: () => inventoryPage([], 0, { partial: true }),
		});
		await user.click(await screen.findByRole('button', { name: 'Delete prod-db' }));
		expect(await screen.findByText(/Impact is unknown/)).toBeVisible();
		expect(screen.getByText(/Incomplete scan/)).toBeVisible();
		expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
		expect(screen.queryByText('Review emergency disable')).toBeNull();
		expect(calls).toHaveLength(0);
	});

	async function reviewDisable(user: ReturnType<typeof setupUser>) {
		await user.click(await screen.findByRole('button', { name: 'Disable' }));
		await user.click(await screen.findByRole('button', { name: 'Review emergency disable' }));
		return within(await screen.findByRole('dialog', { name: 'Emergency disable' }));
	}

	it.each([
		['outage', serverError],
		['recovered', () => scan()],
		['denied', denied],
	] as const)(
		'retains emergency confirmation during refetch and rechecks eligibility (%s)',
		async (result, response) => {
			const user = setupUser();
			const { calls, refresh, resolve } = setupInventoryRefresh(serverError);
			const review = await reviewDisable(user);
			const input = review.getByLabelText('Type prod-db to confirm');
			const submit = review.getByRole('button', { name: 'Disable anyway' });
			await user.type(input, shared.name);
			await waitFor(() => expect(submit).toBeEnabled());
			await refresh();
			await waitFor(() => expect(submit).toBeDisabled());
			expect(input).toBeVisible();
			await user.keyboard('{Enter}');
			resolve(response());
			if (result === 'outage') await waitFor(() => expect(submit).toBeEnabled());
			else {
				expect(await review.findByText(/Inventory status changed/)).toBeVisible();
				expect(submit).toBeDisabled();
			}
			expect(input).toHaveValue(shared.name);
			expect(calls).toHaveLength(0);
		},
	);

	it.each(['server error', 'no coverage'])(
		'requires the default name and original ETag for emergency disable after %s',
		async (failure) => {
			const user = setupUser();
			const { calls } = setupOrg({
				...orgOptions,
				inventory:
					failure === 'server error' ? serverError : () => inventoryPage([], 0, { partial: true }),
			});
			const review = await reviewDisable(user);
			const name = await review.findByLabelText('Type prod-db to confirm');
			const submit = review.getByRole('button', { name: 'Disable anyway' });
			expect(submit).toBeDisabled();
			await user.type(name, 'prod{Enter}');
			expect(calls).toHaveLength(0);
			await user.type(name, '-db');
			await user.click(submit);
			await waitFor(() =>
				expect(screen.queryByRole('dialog', { name: 'Emergency disable' })).toBeNull(),
			);
			expect(calls).toMatchObject([
				{
					method: 'PATCH',
					body: { enabled: false },
					headers: { 'if-match': JSON.stringify(shared.updated_at) },
				},
			]);
		},
	);

	it.each([401, 403, 412])(
		'does not offer emergency disable on inventory HTTP %i',
		async (status) => {
			const user = setupUser();
			const { calls } = setupOrg({
				...orgOptions,
				inventory: () =>
					Response.json(
						{
							success: false,
							error: {
								code: status === 412 ? 'PRECONDITION_FAILED' : 'FORBIDDEN',
								message: 'denied',
							},
						},
						{ status },
					),
			});
			const dialog = await openIntegrationConfirmation(user, 'Disable');
			expect(await dialog.findByText(/Preview incomplete/)).toBeVisible();
			expect(dialog.getByRole('button', { name: 'Disable' })).toBeDisabled();
			expect(dialog.queryByText('Review emergency disable')).toBeNull();
			expect(calls).toHaveLength(0);
		},
	);

	it('checks the org list again and rejects a changed default before emergency disable', async () => {
		const user = setupUser();
		const orgEntries = [shared];
		const { calls } = setupOrg({ ...orgOptions, orgEntries, inventory: serverError });
		await user.click(await screen.findByRole('button', { name: 'Disable' }));
		orgEntries[0] = { ...shared, updated_at: '2026-10-02T00:00:00.000Z' };
		await user.click(await screen.findByRole('button', { name: 'Review emergency disable' }));
		expect(await screen.findByText(/Could not confirm the original version/)).toBeVisible();
		expect(screen.getByRole('button', { name: 'Disable anyway' })).toBeDisabled();
		expect(calls).toHaveLength(0);
	});

	it('keeps emergency disable fenced if another admin saves after review', async () => {
		const user = setupUser();
		const { calls } = setupOrg({
			...orgOptions,
			inventory: serverError,
			patch: async () => staleVersion(),
		});
		const review = await reviewDisable(user);
		await user.type(await review.findByLabelText('Type prod-db to confirm'), shared.name);
		await user.click(review.getByRole('button', { name: 'Disable anyway' }));
		expect(await screen.findByText(/Could not confirm the original version/)).toBeVisible();
		expect(screen.getByRole('button', { name: 'Disable anyway' })).toBeDisabled();
		expect(calls).toHaveLength(1);
	});

	it('never offers emergency enable when the inventory fails', async () => {
		const user = setupUser();
		setupOrg({
			...orgOptions,
			orgEntries: [{ ...shared, enabled: false }],
			inventory: serverError,
		});
		const dialog = await openIntegrationConfirmation(user, 'Enable');
		expect(await dialog.findByText(/Preview incomplete/)).toBeVisible();
		expect(dialog.getByRole('button', { name: 'Enable' })).toBeDisabled();
		expect(dialog.queryByText('Review emergency disable')).toBeNull();
	});

	it('hides cached impact on a failed refresh and allows retry before deletion', async () => {
		const user = setupUser();
		const inventory = vi
			.fn()
			.mockImplementationOnce(() => scan())
			.mockImplementationOnce(serverError)
			.mockImplementation(() => scan());
		const { calls } = setupOrg({ ...orgOptions, inventory });
		const dialog = await openIntegrationConfirmation(user, 'Delete');
		expect(await dialog.findByText(/Alpha/)).toBeVisible();
		const refresh = dialog.getByRole('button', { name: 'Refresh preview' });
		await user.click(refresh);
		expect(await dialog.findByText(/Could not load projects/)).toBeVisible();
		expect(dialog.queryByText(/Alpha/)).toBeNull();
		const submit = dialog.getByRole('button', { name: 'Delete' });
		expect(submit).toBeDisabled();
		await user.click(refresh);
		expect(await dialog.findByText(/Alpha/)).toBeVisible();
		expect(submit).toBeEnabled();
		expect(calls).toHaveLength(0);
	});

	it('blocks stale previews even if the configuration version is unchanged', async () => {
		const user = setupUser();
		const { calls } = setupOrg({
			...orgOptions,
			inventory: () => scan({ ...shared, updated_at: '2026-10-02T00:00:00.000Z' }),
		});
		await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
		expect(await screen.findByText(/default changed or was removed/)).toBeVisible();
		expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
		expect(calls).toHaveLength(0);
	});

	it.each(['Disable', 'Delete'])(
		'waits for impact before %s and fences concurrent changes',
		async (action) => {
			const user = setupUser();
			const response = deferred<Response>();
			const { calls } = setupOrg({
				...orgOptions,
				inventory: () => response.promise,
				patch: async () => staleVersion(),
			});
			const dialog = await openIntegrationConfirmation(user, action);
			const submit = dialog.getByRole('button', { name: action });
			expect(submit).toBeDisabled();
			expect(calls).toHaveLength(0);
			response.resolve(scan());
			expect(await dialog.findByText('Blocked by disabled override')).toBeVisible();
			await user.click(submit);
			expect(await dialog.findByText(/This integration changed/)).toBeVisible();
			expect(submit).toBeDisabled();
			expect(calls[0].method).toBe(action === 'Delete' ? 'DELETE' : 'PATCH');
			expect(calls[0].headers['if-match']).toBe(JSON.stringify(shared.updated_at));
		},
	);

	it('omits the project-only chat opt-in from org Agent context', async () => {
		const user = setupUser();
		setupOrg({ kinds: [agentKind], entries: [], orgEntries: [] });
		await user.click(await screen.findByRole('button', { name: /Add integration/ }));
		await user.click(await screen.findByTestId('kind-card'));
		expect(await screen.findByLabelText('Instructions')).toBeVisible();
		expect(screen.queryByText('Allow skill updates from chat')).toBeNull();
	});

	it('lists org instances with management controls', async () => {
		setupOrg({
			kinds: [postgresKind],
			entries: [],
			orgEntries: [entry({ id: 'org_1', name: 'warehouse', scope: 'org' })],
		});
		expect(await screen.findByRole('heading', { name: 'Org defaults' })).toBeInTheDocument();
		expect(await screen.findByText('warehouse')).toBeInTheDocument();
		// Org-owned rows are managed here, so they keep their controls.
		expect(screen.getByRole('button', { name: 'Disable' })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Edit warehouse' })).toBeInTheDocument();
	});

	it('creates through /org/integrations', async () => {
		const user = setupUser();
		const { calls } = setupOrg({ kinds: [postgresKind], entries: [], orgEntries: [] });

		await user.click(await screen.findByRole('button', { name: /Add integration/ }));
		await user.click(await screen.findByTestId('kind-card'));
		await user.type(screen.getByLabelText('Name'), 'warehouse');
		await user.type(screen.getByLabelText(/host/i), 'db.internal');
		await user.click(screen.getByRole('button', { name: 'Add integration' }));

		await waitFor(() => {
			const post = calls.find((c) => c.method === 'POST');
			expect(post).toBeTruthy();
			expect(post!.url).toContain('/api/v1/org/integrations');
			expect(post!.url).not.toContain('/projects/');
			expect(post!.body).toMatchObject({ kind: 'postgres', name: 'warehouse' });
		});
	});
});

describe('ProjectIntegrationsPanel — copy from another project', () => {
	const SOURCE = {
		id: 'p_2',
		name: 'Analytics',
		your_role: 'manager',
		entries: [entry({ id: 'i_src', name: 'prod-db' })],
	};

	async function openCopy(user: ReturnType<typeof setupUser>) {
		await user.click(await screen.findByRole('button', { name: /Add integration/ }));
		await user.click(await screen.findByRole('button', { name: /Copy from another project/ }));
		await user.type(screen.getByRole('combobox', { name: 'Source project' }), 'Analytics');
		await user.click(await screen.findByRole('option', { name: 'Analytics' }));
	}

	it('POSTs to …/integrations/copy with the picked source and name', async () => {
		const user = setupUser();
		const { calls } = setup({}, { kinds: [postgresKind], entries: [], sourceProject: SOURCE });
		await openCopy(user);

		await user.click(await screen.findByTestId('copy-source-row'));
		const nameField = screen.getByLabelText('Name in this project');
		await user.clear(nameField);
		await user.type(nameField, 'analytics-db');
		await user.click(screen.getByRole('button', { name: 'Copy integration' }));

		await waitFor(() => {
			const post = calls.find((c) => c.method === 'POST' && c.url.includes('/copy'));
			expect(post).toBeTruthy();
			expect(post!.url).toContain(`/projects/${PID}/integrations/copy`);
			expect(post!.body).toEqual({
				source_project_id: 'p_2',
				source_integration_id: 'i_src',
				name: 'analytics-db',
			});
		});
	});

	it('blocks a selected copy after the source project refresh reports a demotion', async () => {
		const user = setupUser();
		const sourceProject = { ...SOURCE };
		const { client, calls } = setup({}, { kinds: [postgresKind], entries: [], sourceProject });
		await openCopy(user);
		await user.click(await screen.findByTestId('copy-source-row'));
		expect(screen.getByRole('button', { name: 'Copy integration' })).toBeEnabled();

		sourceProject.your_role = 'viewer';
		await act(() => client.invalidateQueries({ queryKey: projectKeys.detail(sourceProject.id) }));
		expect(await screen.findByText(/on both projects/)).toBeVisible();
		const submit = screen.queryByRole('button', { name: 'Copy integration' });
		if (submit) await user.click(submit);
		expect(calls.filter(({ url }) => url.endsWith('/copy'))).toEqual([]);
	});

	it('keeps edits made in the picker while a copy is pending', async () => {
		const user = setupUser();
		setup({}, { kinds: [postgresKind], entries: [], sourceProject: SOURCE });
		await openCopy(user);
		await user.click(await screen.findByTestId('copy-source-row'));
		const pending = deferred<Response>();
		vi.mocked(fetch).mockReturnValueOnce(pending.promise);
		await user.click(screen.getByRole('button', { name: 'Copy integration' }));
		await screen.findByRole('button', { name: 'Copying…' });
		await user.type(screen.getByLabelText('Name in this project'), '-second');
		await act(async () => pending.resolve(ok(entry({ id: 'copied_1' }), 201)));
		await waitFor(() => expect(screen.queryByRole('button', { name: 'Copying…' })).toBeNull());
		expect(screen.getByLabelText('Name in this project')).toHaveValue('prod-db-second');
	});

	it('keeps a new integration draft when a previous copy completes after leaving the picker', async () => {
		const user = setupUser();
		setup({}, { kinds: [postgresKind], entries: [], sourceProject: SOURCE });
		await openCopy(user);
		await user.click(await screen.findByTestId('copy-source-row'));
		const pending = deferred<Response>();
		vi.mocked(fetch).mockReturnValueOnce(pending.promise);
		await user.click(screen.getByRole('button', { name: 'Copy integration' }));
		await screen.findByRole('button', { name: 'Copying…' });
		await user.click(screen.getByRole('button', { name: 'Back' }));
		await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
		await user.click(await screen.findByTestId('kind-card'));
		await user.type(screen.getByLabelText('Name'), 'other-db');
		expect(screen.getByLabelText('Name')).toHaveValue('other-db');

		await act(async () => pending.resolve(ok(entry({ id: 'copied_1' }), 201)));
		expect(screen.queryByLabelText('Name')).toBeInTheDocument();
		expect(screen.getByLabelText('Name')).toHaveValue('other-db');
	});

	it('offers projects from every /projects page, not just the first', async () => {
		const user = setupUser();
		setup({}, { kinds: [postgresKind], entries: [], sourceProject: SOURCE, pagedProjects: true });
		await openCopy(user);
		expect(await screen.findByTestId('copy-source-row')).toBeInTheDocument();
	});

	it('a cursor that never advances fails the picker loudly, not with a partial roster', async () => {
		const user = setupUser();
		setup({}, { kinds: [postgresKind], entries: [], sourceProject: SOURCE, loopingProjects: true });
		await user.click(await screen.findByRole('button', { name: /Add integration/ }));
		await user.click(await screen.findByRole('button', { name: /Copy from another project/ }));
		expect(await screen.findByText(/Could not load the project list/)).toBeInTheDocument();
		expect(screen.queryByRole('combobox', { name: 'Source project' })).not.toBeInTheDocument();
	});

	it('never shows the pick/submit form before the source role resolves', async () => {
		const user = setupUser();
		setup(
			{},
			{
				kinds: [postgresKind],
				entries: [],
				sourceProject: { ...SOURCE, your_role: 'viewer' },
				slowRole: true,
			},
		);
		await openCopy(user);
		// While the role check is in flight, nothing selectable renders…
		expect(screen.queryByTestId('copy-source-row')).not.toBeInTheDocument();
		// …and a viewer lands on the explanation, never a submittable form.
		expect(await screen.findByText(/on both projects/)).toBeInTheDocument();
		expect(screen.queryByTestId('copy-source-row')).not.toBeInTheDocument();
	});

	it('explains that manager is required on the source project', async () => {
		const user = setupUser();
		setup(
			{},
			{
				kinds: [postgresKind],
				entries: [],
				sourceProject: { ...SOURCE, your_role: 'viewer' },
			},
		);
		await openCopy(user);
		expect(await screen.findByText(/on both projects/)).toBeInTheDocument();
		expect(screen.queryByTestId('copy-source-row')).not.toBeInTheDocument();
	});

	it('does not offer the copy entry point in the org dialog', async () => {
		const user = setupUser();
		makeFetch({ kinds: [postgresKind], entries: [], orgEntries: [] });
		const client = createTestQueryClient();
		render(<OrgIntegrationsDialog isOpen onClose={vi.fn()} />, {
			wrapper: ({ children }: { children: ReactNode }) => (
				<QueryClientProvider client={client}>{children}</QueryClientProvider>
			),
		});
		await user.click(await screen.findByRole('button', { name: /Add integration/ }));
		expect(await screen.findAllByTestId('kind-card')).not.toHaveLength(0);
		expect(
			screen.queryByRole('button', { name: /Copy from another project/ }),
		).not.toBeInTheDocument();
	});
});

describe('configuration submission guardrails', () => {
	const kind = (value: string): IntegrationKind => ({
		...customEnvKind,
		kind: 'agent_context',
		title: 'Agent context',
		json_schema: {
			type: 'object',
			properties: { settings: { type: 'string', default: value } },
		},
		ui_hints: { settings: { code_language: 'json', code_schema: 'claude-settings' } },
	});

	it.each(['{', '[]', '{"x":1,}'])(
		'blocks saving and testing malformed configuration: %s',
		async (value) => {
			const user = setupUser();
			const { calls } = setup({}, { kinds: [kind(value)], entries: [] });
			await user.click(await screen.findByRole('button', { name: 'Add integration' }));
			await user.click(await screen.findByTestId('kind-card'));
			await user.type(screen.getByLabelText('Name'), 'agent');
			await user.click(screen.getByRole('button', { name: 'Test connection' }));
			await user.click(screen.getByRole('button', { name: 'Add integration' }));
			expect(calls.filter((call) => call.method === 'POST')).toEqual([]);
			expect(screen.getByRole('button', { name: 'Add integration' })).toBeInTheDocument();
		},
	);

	it('preserves unknown settings in test and save requests', async () => {
		const user = setupUser();
		const value = '{"future_setting":{"enabled":true}}';
		const { calls } = setup({}, { kinds: [kind(value)], entries: [] });
		await user.click(await screen.findByRole('button', { name: 'Add integration' }));
		await user.click(await screen.findByTestId('kind-card'));
		await user.type(screen.getByLabelText('Name'), 'agent');
		await user.click(screen.getByRole('button', { name: 'Test connection' }));
		await waitFor(() => expect(calls.some((call) => call.url.endsWith('/test'))).toBe(true));
		await user.click(screen.getByRole('button', { name: 'Add integration' }));
		await waitFor(() => expect(calls.filter((call) => call.method === 'POST')).toHaveLength(2));
		for (const call of calls.filter((call) => call.method === 'POST'))
			expect(call.body).toMatchObject({ config: { settings: value } });
	});

	it('keeps the configuration available after a failed update', async () => {
		const user = setupUser();
		const value = '{"future_setting":true}';
		const integration = entry({ kind: 'agent_context' });
		setup(
			{},
			{
				kinds: [kind(value)],
				entries: [integration],
				patchError: true,
				details: { i_1: { ...integration, config: { settings: value } } },
			},
		);
		await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
		await user.click(await screen.findByRole('button', { name: 'Save changes' }));
		expect(await screen.findByText('boom')).toBeInTheDocument();
		await waitFor(() => expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled());
		const field = await screen.findByRole('textbox', { name: 'Settings' });
		expect(field.textContent || (field as HTMLTextAreaElement).value).toBe(value);
	});
});

describe('integration editing UX', () => {
	it('links the error summary to the name field', async () => {
		const user = setupUser();
		setup({}, { kinds: [postgresKind], entries: [] });
		await user.click(await screen.findByRole('button', { name: 'Add integration' }));
		await user.click(await screen.findByTestId('kind-card'));
		const form = screen.getByRole('textbox', { name: 'Name' }).closest('form')!;
		const inertOnFocus: boolean[] = [];
		form.addEventListener('focusin', () => inertOnFocus.push(form.hasAttribute('inert')));
		await user.click(screen.getByRole('button', { name: 'Add integration' }));
		expect(screen.getByRole('button', { name: /^host: Required/ })).toHaveFocus();
		expect(inertOnFocus).not.toContain(true);
		await user.click(screen.getByRole('button', { name: /^Name: Lowercase/ }));
		expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus();
	});

	it('keeps inline edits when leaving is cancelled', async () => {
		const user = setupUser();
		setup({}, { kinds: [postgresKind], entries: [] });
		await user.click(await screen.findByRole('button', { name: 'Add integration' }));
		await user.click(await screen.findByTestId('kind-card'));
		await user.type(screen.getByRole('textbox', { name: 'Name' }), 'draft');
		await user.click(screen.getByRole('button', { name: 'Back' }));
		await user.click(screen.getByRole('button', { name: 'Cancel' }));
		expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('draft');
		await user.click(screen.getByRole('button', { name: 'Back' }));
		await user.click(screen.getByRole('button', { name: 'Discard changes' }));
		expect(await screen.findByTestId('kind-card')).toBeInTheDocument();
	});

	it('protects modal edits on Escape and Close', async () => {
		const user = setupUser();
		setup({ modalEditor: true }, { kinds: [postgresKind], entries: [] });
		await user.click(await screen.findByRole('button', { name: 'Add integration' }));
		await user.click(await screen.findByTestId('kind-card'));
		await user.type(screen.getByRole('textbox', { name: 'Name' }), 'draft');
		await user.keyboard('{Escape}');
		await user.click(await screen.findByRole('button', { name: 'Cancel' }));
		const editor = screen.getByRole('dialog', { name: 'Add Postgres' });
		expect(within(editor).getByRole('textbox', { name: 'Name' })).toHaveValue('draft');
		await user.click(within(editor).getByRole('button', { name: 'Close' }));
		await user.click(screen.getByRole('button', { name: 'Discard changes' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
	});
});

it('keeps remaining errors in the summary as fields are corrected', async () => {
	const user = setupUser();
	setup({}, { kinds: [postgresKind], entries: [] });
	await user.click(await screen.findByRole('button', { name: 'Add integration' }));
	await user.click(await screen.findByTestId('kind-card'));
	await user.click(screen.getByRole('button', { name: 'Add integration' }));
	expect(screen.getByRole('button', { name: 'host: Required' })).toBeInTheDocument();
	await user.type(screen.getByRole('textbox', { name: 'Name' }), 'valid');
	expect(screen.queryByRole('button', { name: /^Name: Lowercase/ })).not.toBeInTheDocument();
	await user.click(screen.getByRole('button', { name: 'host: Required' }));
	expect(screen.getByRole('textbox', { name: 'Host' })).toHaveFocus();
	await user.type(screen.getByRole('textbox', { name: 'Host' }), 'db.example');
	expect(screen.queryByText('Fix these fields before continuing:')).not.toBeInTheDocument();
});

describe('guided connection setup', () => {
	const registry = new IntegrationRegistry();
	for (const definition of [snowflake, duckdbHttp, ducklake, sqlserver, otlpLogs])
		registry.register(definition);

	function snowflakeKind(
		supportsTest: boolean,
		references: (typeof awsSecretSource)[] = [],
	): IntegrationKind {
		return {
			...registry.describe('snowflake'),
			supports_test: supportsTest,
			secret_sources: { inline: true, references },
		};
	}

	async function openCreateForm(kind: IntegrationKind, probe?: FetchOpts['probe']) {
		const user = setupUser();
		const { calls } = setup({}, { kinds: [kind], entries: [], probe });
		await user.click(await screen.findByRole('button', { name: 'Add integration' }));
		await user.click(await screen.findByTestId('kind-card'));
		return { user, calls };
	}

	const tables: IntegrationKind = {
		...postgresKind,
		browse_surfaces: ['tables'],
		data_support: {
			tables: true,
			table_preview: true,
			sql: true,
			objects: false,
			notebook: true,
			personal_sign_in: false,
		},
	};

	it('combines capability, category and text filters and clears all three', async () => {
		const user = setupUser();
		setup({}, { kinds: [tables, { ...customEnvKind, browse_surfaces: ['objects'] }], entries: [] });
		await user.click(await screen.findByRole('button', { name: 'Add integration' }));
		await user.click(screen.getByRole('button', { name: 'Database 1' }));
		await user.type(screen.getByRole('searchbox'), 'post');
		await user.click(screen.getByRole('checkbox', { name: 'Run SQL' }));
		expect(screen.getByText('Postgres')).toBeVisible();
		await user.click(screen.getByRole('checkbox', { name: 'Browse objects' }));
		expect(screen.getByText('No matching integration types')).toBeVisible();
		await user.click(screen.getByRole('button', { name: 'Clear Filters' }));
		expect(screen.getAllByTestId('kind-card')).toHaveLength(2);
		expect(screen.getByRole('checkbox', { name: 'Run SQL' })).not.toBeChecked();
	});

	it.each([
		{ kind: tables, action: 'Save and explore' },
		{
			kind: {
				...postgresKind,
				kind: 'pyspark',
				data_support: tables.data_support,
				supports_sql: false,
			},
			action: 'Save and connect',
		},
	])(
		'supports keyboard $action without testing and returns to Data with the saved ID',
		async ({ kind, action }) => {
			const user = setupUser();
			makeFetch({ kinds: [kind], entries: [], dataAvailable: true });
			const router = createMemoryRouter(
				[
					{
						path: '/projects/:pid/integrations',
						element: <ProjectIntegrationsPanel project={project()} modalEditor />,
					},
					{ path: '/projects/:pid/data/:iid', element: <p>Saved connection</p> },
				],
				{ initialEntries: [`/projects/${PID}/integrations`] },
			);
			render(
				<QueryClientProvider client={createTestQueryClient()}>
					<RouterProvider router={router} />
				</QueryClientProvider>,
			);
			(await screen.findByRole('button', { name: 'Add integration' })).focus();
			await user.keyboard('{Enter}');
			(await screen.findByTestId('kind-card')).focus();
			await user.keyboard('{Enter}');
			expect(await screen.findByText(/save without testing/)).toBeVisible();
			expect(screen.getByText(/Restart running notebook sessions/)).toBeVisible();
			await waitFor(() => expect(screen.getByLabelText('Name')).toHaveFocus());
			await user.keyboard('sales');
			await user.tab();
			expect(screen.getByLabelText('Host')).toHaveFocus();
			await user.keyboard('example.org');
			await user.tab();
			await user.tab();
			expect(screen.getByRole('button', { name: action })).toHaveFocus();
			await user.keyboard('{Enter}');
			expect(await screen.findByText('Saved connection')).toBeVisible();
			expect(router.state.location.pathname).toBe(`/projects/${PID}/data/new_1`);
		},
	);

	it('locks the form until Save and explore completes', async () => {
		const user = setupUser();
		const pending = deferred<Response>();
		const saved = entry();
		const { calls } = setup(
			{},
			{
				kinds: [tables],
				entries: [saved],
				dataAvailable: true,
				details: { i_1: { ...saved, config: { host: 'example.org' } } },
				patch: () => pending.promise,
			},
		);
		await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
		const host = await screen.findByLabelText('Host');
		await user.type(host, 'x');
		await user.click(screen.getByRole('button', { name: 'Save and explore' }));
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(host.closest('form')).toHaveAttribute('inert');
		expect(calls[0].body).toMatchObject({ config: { host: 'example.orgx' } });
		pending.resolve(ok(saved));
		await waitFor(() => expect(host).not.toBeInTheDocument());
	});

	it.each([duckdbHttp, ducklake])(
		'labels the SQL-only $kind action when Data offers it',
		async (definition) => {
			const kind = registry.describe(definition.kind);
			expect(kind.supports_sql).toBe(true);
			expect(kind.browse_surfaces).toEqual([]);
			makeFetch({ kinds: [kind], entries: [], dataAvailable: true });
			render(
				<QueryClientProvider client={createTestQueryClient()}>
					<IntegrationEditorGuard>
						<IntegrationEditor
							scope={{ pid: PID }}
							kind={kind}
							onDone={vi.fn()}
							onOpenData={vi.fn()}
						/>
					</IntegrationEditorGuard>
				</QueryClientProvider>,
			);
			expect(await screen.findByRole('button', { name: 'Save and explore' })).toBeVisible();
		},
	);

	const available = { status: 'available' } as const;
	const capabilities = {
		notebook: available,
		tables: available,
		objects: available,
		object_preview: available,
		object_download: available,
		object_write: available,
		table_preview: available,
		sql: available,
	};
	const finance = entry({ kind: 'snowflake', name: 'finance', capabilities });
	it('offers editors offline notebook help only for active permitted connections', async () => {
		const user = setupUser();
		setup(
			{ project: project({ your_role: 'editor' }) },
			{
				kinds: [snowflakeKind(true), registry.describe('sqlserver')],
				entries: [
					finance,
					entry({ kind: 'sqlserver', name: 'warehouse', id: 'org', scope: 'org', capabilities }),
					{ ...finance, id: 'off', enabled: false },
					{ ...finance, id: 'hidden', scope: 'org', shadowed: true },
					{
						...finance,
						id: 'denied',
						capabilities: {
							...capabilities,
							notebook: {
								status: 'unavailable',
								reason: 'permission_denied',
								next_action: 'request_access',
							},
						},
					},
					{ ...finance, id: 'unknown', capabilities: undefined },
				],
			},
		);
		const open = await screen.findByRole('button', { name: 'Notebook setup for finance' });
		expect(screen.getAllByRole('button', { name: /Notebook setup/ })).toHaveLength(2);
		expect(screen.queryByRole('link')).toBeNull();
		vi.mocked(fetch).mockClear();
		open.focus();
		await user.keyboard('{Enter}');
		const dialog = within(
			await screen.findByRole('dialog', { name: 'Notebook setup for finance' }),
		);
		expect(dialog.getByText(/snowflake-connector-python/)).toBeVisible();
		await user.click(dialog.getByRole('button', { name: 'Copy Snippet' }));
		expect(await navigator.clipboard.readText()).toContain('def connect_snowflake_finance():');
		await user.keyboard('{Escape}');
		await user.click(screen.getByRole('button', { name: 'Notebook setup for warehouse' }));
		expect(await screen.findByText(/which SQL Server driver/)).toBeVisible();
		expect(screen.queryByText(/pyodbc|pymssql|Copy Snippet/)).toBeNull();
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each(['viewer', 'editor'] as const)(
		'hides offline help for a $role without a fallback',
		async (role) => {
			setup(
				{ project: project({ your_role: role }) },
				{ kinds: [snowflakeKind(true)], entries: [finance], dataAvailable: role === 'editor' },
			);
			await screen.findByText('finance');
			if (role === 'editor') await screen.findByRole('link', { name: 'Open finance in Data' });
			expect(screen.queryByRole('button', { name: /Notebook setup/ })).toBeNull();
		},
	);

	it('follows history and clears only iid on a guarded close', async () => {
		const user = setupUser();
		const saved = entry();
		makeFetch({
			kinds: [tables],
			entries: [saved, entry({ id: 'i_2', name: 'second' })],
			details: {
				i_1: { ...saved, config: { host: 'example.org' } },
				i_2: { ...saved, id: 'i_2', name: 'second', config: { host: 'another.org' } },
			},
		});
		const list = '/projects/p_1/integrations';
		const router = createMemoryRouter(
			[{ path: list, element: <ProjectIntegrationsPanel project={project()} modalEditor /> }],
			{ initialEntries: [`${list}?iid=i_2`, `${list}?iid=i_1&keep=yes#section`] },
		);
		render(
			<QueryClientProvider client={createTestQueryClient()}>
				<RouterProvider router={router} />
			</QueryClientProvider>,
		);
		await screen.findByDisplayValue('example.org');
		await act(async () => {
			await router.navigate(-1);
		});
		await screen.findByDisplayValue('another.org');
		await act(async () => {
			await router.navigate(1);
		});
		await user.type(await screen.findByDisplayValue('example.org'), 'x');
		await act(async () => {
			await router.navigate(-1);
		});
		await user.click(await screen.findByRole('button', { name: 'Cancel' }));
		expect(router.state.location.search).toContain('iid=i_1');
		expect(screen.getByLabelText('Host')).toHaveValue('example.orgx');
		await user.click(screen.getByRole('button', { name: 'Close' }));
		await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
		await waitFor(() => expect(router.state.location.search).toBe('?keep=yes'));
		expect(router.state.location.hash).toBe('#section');
		expect(router.state.historyAction).toBe('REPLACE');
		expect(screen.queryByRole('dialog')).toBeNull();
	});

	it.each(['viewer', 'editor'] as const)('shows only list metadata on a %s link', async (role) => {
		setup(
			{ project: project({ your_role: role }) },
			{ kinds: [tables], entries: [entry()] },
			'/projects/p_1/integrations?iid=i_1',
		);
		const summary = within(await screen.findByRole('dialog', { name: 'prod-db' }));
		expect(summary.getByText(/Project integration/)).toBeVisible();
		expect(summary.getByText(/Ask a project manager/)).toBeVisible();
		expect(
			vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/integrations/i_1')),
		).toBe(false);
	});

	it('opens a shared summary and links only active connections back to Data', async () => {
		const user = setupUser();
		const inherited = entry({ scope: 'org', id: 'org_2' });
		setup(
			{},
			{
				kinds: [tables],
				entries: [
					entry({ enabled: false }),
					entry({ id: 'org_1', shadowed: true, scope: 'org' }),
					inherited,
				],
				dataAvailable: true,
			},
			'/projects/p_1/integrations?iid=org_2',
		);
		const summary = within(await screen.findByRole('dialog', { name: 'prod-db' }));
		expect(summary.getByText(/Organization default/)).toBeVisible();
		expect(summary.getByRole('link', { name: 'Open prod-db in Data' })).toHaveAttribute(
			'href',
			'/projects/p_1/data/org_2',
		);
		await user.keyboard('{Escape}');
		const link = await screen.findByRole('link', { name: 'Open prod-db in Data' });
		expect(link).toHaveAttribute('href', '/projects/p_1/data/org_2');
		expect(link.closest('li')).not.toHaveAttribute('aria-current');
		expect(
			within(link.closest('li')!).getByText(/Ask a super admin to change this in Org defaults/),
		).toBeVisible();
	});

	it('opens the matching org settings for a super admin, falling back safely for a missing project ID', async () => {
		const user = setupUser();
		const inherited = entry({ scope: 'org' });
		setup(
			{},
			{ kinds: [tables], entries: [inherited], orgEntries: [inherited], superAdmin: true },
			'/projects/p_1/integrations?iid=missing',
		);
		expect(await screen.findByRole('status')).toHaveTextContent('unavailable');
		expect(screen.getByTestId('integration-row')).not.toHaveAttribute('aria-current');
		expect(screen.queryByRole('link')).toBeNull();
		await user.click(screen.getByRole('button', { name: 'Manage in Org defaults' }));
		const org = within(await screen.findByRole('dialog', { name: 'Org defaults' }));
		expect(await org.findByTestId('integration-row')).toHaveAttribute('aria-current', 'true');
		expect(org.getByRole('button', { name: 'Edit prod-db' })).toBeVisible();
	});

	it('keeps a draft on HTTP failure and explains the scope of a successful metadata retry', async () => {
		const probe = vi
			.fn()
			.mockImplementationOnce(serverError)
			.mockImplementationOnce(() => ok({ ok: true, details: 'Metadata access verified.' }));
		const { user } = await openCreateForm(
			{ ...tables, kind: 'bigquery', supports_test: true },
			probe,
		);
		await user.type(screen.getByLabelText('Host'), 'example.org');
		await user.click(screen.getByRole('button', { name: 'Test connection' }));
		expect(await screen.findByText(/could not complete the check/)).toBeVisible();
		expect(screen.getByLabelText('Host')).toHaveValue('example.org');
		await user.click(screen.getByRole('button', { name: 'Test connection' }));
		expect(await screen.findByText(/Metadata access verified/)).toBeVisible();
		expect(screen.getByText(/Hub server/)).toHaveTextContent(
			/metadata access only.*does not verify.*permission to query/,
		);
	});

	it('leaves Snowflake OAuth saveable when the deployment does not offer testing', async () => {
		const { user } = await openCreateForm(snowflakeKind(false));
		await user.click(screen.getByRole('button', { name: 'OAuth' }));
		expect(screen.queryByRole('button', { name: 'Test connection' })).toBeNull();
		expect(screen.getByText(/save without testing/)).toBeVisible();
		expect(screen.getByRole('button', { name: 'Add integration' })).toBeEnabled();
	});

	it.each([
		{ retryAfter: undefined, delay: 'a minute' },
		{ retryAfter: '5', delay: 'a minute' },
		{ retryAfter: '90', delay: '2 minutes' },
	])(
		'shows retry guidance for a rate-limited probe (Retry-After $retryAfter)',
		async ({ retryAfter, delay }) => {
			using errorToast = vi.spyOn(toast, 'error');
			const { user } = await openCreateForm({ ...tables, supports_test: true }, () =>
				rateLimited(retryAfter),
			);
			const host = screen.getByLabelText('Host');
			await user.type(host, 'example.org');
			await user.click(screen.getByRole('button', { name: 'Test connection' }));
			const alert = await screen.findByRole('alert');
			expect(alert).toHaveTextContent(`Too many connection tests. Try again in ${delay}.`);
			expect(alert).not.toHaveTextContent(/review the settings/i);
			expect(errorToast).not.toHaveBeenCalled();
			expect(host).toHaveValue('example.org');
			expect(screen.getByRole('button', { name: 'Add integration' })).toBeEnabled();
			await user.type(host, 'x');
			expect(screen.queryByRole('alert')).toBeNull();
		},
	);

	async function editHeaders() {
		const user = setupUser();
		const kind = {
			...registry.describe('otlp_logs'),
			supports_test: true,
			secret_sources: { inline: true, references: [awsSecretSource] },
		};
		const saved = entry({ kind: kind.kind });
		const config = {
			url: 'https://example.org/v1/logs',
			auth: {
				method: 'headers',
				headers: [
					{ name: 'X-First', value: KEEP_SECRET },
					{ name: 'X-Second', value: KEEP_SECRET },
				],
			},
		};
		const { calls } = setup(
			{},
			{ kinds: [kind], entries: [saved], details: { i_1: { ...saved, config } } },
		);
		await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
		const first = await screen.findByDisplayValue('X-First');
		const headers = within(first.closest<HTMLElement>('[data-schema-field="auth.headers"]')!);
		const switchBack = async () => {
			await user.click(screen.getByRole('button', { name: 'Bearer' }));
			await user.click(screen.getByRole('button', { name: 'Headers' }));
		};
		return { user, calls, headers, switchBack };
	}

	it('restores a replaced OTLP header by name after removing a preceding row and switching auth', async () => {
		const { user, calls, headers, switchBack } = await editHeaders();
		await user.click(headers.getAllByRole('button', { name: 'Replace' })[1]);
		await user.type(headers.getByLabelText('Value'), 'replacement');
		await user.click(headers.getAllByRole('button', { name: 'Remove' })[0]);
		await switchBack();
		expect(screen.getByLabelText('Value')).toHaveValue('replacement');
		await user.click(screen.getByRole('button', { name: 'Restore stored encrypted value' }));
		await user.click(screen.getByRole('button', { name: 'Save changes' }));
		await waitFor(() =>
			expect(calls[0]?.body).toMatchObject({
				config: {
					auth: { method: 'headers', headers: [{ name: 'X-Second', value: KEEP_SECRET }] },
				},
			}),
		);
	});

	it('never transfers a retained OTLP header to a renamed or newly added row', async () => {
		const { user, headers, switchBack, calls } = await editHeaders();
		await user.click(headers.getAllByRole('button', { name: 'Remove' })[0]);
		const second = headers.getByDisplayValue('X-Second');
		await user.clear(second);
		await user.type(second, 'X-First');
		expect(headers.getByLabelText('Value')).toHaveValue('');
		await user.click(headers.getByRole('button', { name: 'Add' }));
		await user.type(headers.getAllByLabelText('Name')[1], 'X-Second');
		await switchBack();
		expect(screen.queryByRole('button', { name: 'Replace' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Restore stored encrypted value' })).toBeNull();
		await user.click(screen.getByRole('button', { name: 'Test connection' }));
		expect(calls).toHaveLength(0);
		expect(screen.getByRole('alert')).toHaveTextContent(/Required/);
	});

	it('clears cached encrypted values on rename and only restores the exact original OTLP header', async () => {
		const { user, headers, switchBack } = await editHeaders();
		await user.click(headers.getAllByRole('button', { name: 'External secret' })[0]);
		const name = headers.getByDisplayValue('X-First');
		fireEvent.change(name, { target: { value: 'x-first' } });
		await user.click(headers.getAllByRole('button', { name: 'Encrypted value' })[0]);
		expect(headers.getByLabelText('Value')).toHaveValue('');
		await switchBack();
		const restore = () => screen.queryByRole('button', { name: 'Restore stored encrypted value' });
		expect(restore()).toBeNull();
		fireEvent.change(screen.getByDisplayValue('x-first'), { target: { value: 'X-First' } });
		expect(restore()).toBeVisible();
	});

	it('isolates auth drafts and restores the stored marker without sending inactive credentials', async () => {
		const user = setupUser();
		const kind = snowflakeKind(true, [awsSecretSource]);
		const saved = entry({ kind: 'snowflake' });
		const password = { method: 'password', password: KEEP_SECRET };
		const config = { account: 'acme', user: 'reader', auth: password };
		const { calls } = setup(
			{},
			{ kinds: [kind], entries: [saved], details: { i_1: { ...saved, config } } },
		);
		await user.click(await screen.findByRole('button', { name: 'Edit prod-db' }));
		const choose = async (name: string) => user.click(await screen.findByRole('button', { name }));
		await choose('Password');
		expect(screen.getByText(/\(set\)/)).toBeVisible();
		await choose('Replace');
		await user.type(screen.getByLabelText('Password'), 'replacement');
		await choose('OAuth');
		expect(screen.queryByRole('button', { name: 'Restore stored encrypted value' })).toBeNull();
		expect(screen.getByLabelText('Token')).toHaveValue('');
		await user.type(screen.getByLabelText('Token'), 'draft-token');
		await choose('Key pair');
		expect(screen.getByLabelText('Private key')).toHaveValue('');
		await user.type(screen.getByLabelText('Private key'), 'private-draft');
		await choose('OAuth');
		expect(screen.getByLabelText('Token')).toHaveValue('draft-token');
		await choose('Test connection');
		expect(await screen.findByText('Connection test passed')).toBeVisible();
		expect(calls[0].body).toMatchObject({
			config: { auth: { method: 'oauth', token: 'draft-token' } },
		});
		expect(JSON.stringify(calls)).not.toMatch(/private-draft|password|managed/);
		await choose('Password');
		expect(screen.getByLabelText('Password')).toHaveValue('replacement');
		await choose('Restore stored encrypted value');
		expect(screen.getByText(/\(set\)/)).toBeVisible();
		expect(screen.queryByText('Connection test passed')).toBeNull();
		await choose('Save changes');
		await waitFor(() => expect(calls[1]?.body).toEqual({ name: saved.name, config }));
	});

	it('opens disabled project settings without offering Data', async () => {
		const inactive = entry({ enabled: false });
		setup(
			{ modalEditor: true },
			{
				kinds: [tables],
				entries: [inactive],
				dataAvailable: true,
				details: { i_1: { ...inactive, config: { host: 'db.example' } } },
			},
			'/projects/p_1/integrations?iid=i_1',
		);
		expect(await screen.findByRole('button', { name: 'Save changes' })).toBeEnabled();
		expect(screen.queryByRole('button', { name: 'Save and explore' })).toBeNull();
		expect(screen.queryByRole('link')).toBeNull();
	});

	it('explains an overridden default without fetching settings', async () => {
		const inheritedSettings = vi.fn(notFound);
		setup(
			{},
			{
				kinds: [tables],
				entries: [entry({ scope: 'org', shadowed: true, kind: 'agent_context' })],
				dataAvailable: true,
				inheritedSettings,
			},
			'/projects/p_1/integrations?iid=i_1',
		);
		const summary = within(await screen.findByRole('dialog', { name: 'prod-db' }));
		expect(summary.getByText(/overrides this shared integration/)).toBeVisible();
		expect(summary.queryByRole('link')).toBeNull();
		expect(inheritedSettings).not.toHaveBeenCalled();
	});

	it('only offers the Snowflake probe for OAuth and removes its result on method changes', async () => {
		const { user, calls } = await openCreateForm(snowflakeKind(true), () =>
			ok({ ok: true, details: 'OAuth metadata check completed.' }),
		);
		expect(screen.getByText(/Snowflake connection tests require OAuth/)).toBeVisible();
		expect(screen.queryByRole('button', { name: 'Test connection' })).toBeNull();
		expect(screen.getByRole('button', { name: 'Add integration' })).toBeEnabled();
		await user.click(screen.getByRole('button', { name: 'OAuth' }));
		expect(screen.getByText('Authentication')).toAppearBefore(
			screen.getByText('Required settings'),
		);
		expect(screen.getByText('Required settings')).toAppearBefore(screen.getByText('Defaults'));
		await user.type(screen.getByLabelText('Token'), 'token');
		await user.type(screen.getByLabelText('Account'), 'acme');
		await user.type(screen.getByLabelText('User'), 'reader');
		await user.click(screen.getByRole('button', { name: 'Test connection' }));
		expect(await screen.findByText(/OAuth metadata check completed/)).toBeVisible();
		await user.click(screen.getByRole('button', { name: 'Key pair' }));
		expect(screen.queryByText(/OAuth metadata check completed/)).toBeNull();
		expect(screen.queryByRole('button', { name: 'Test connection' })).toBeNull();
		expect(screen.getByText(/Snowflake connection tests require OAuth/)).toBeVisible();
		expect(calls).toHaveLength(1);
	});
});
