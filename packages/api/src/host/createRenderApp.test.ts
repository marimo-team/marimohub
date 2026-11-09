import { describe, expect, it, vi } from 'vitest';
import { HostNotebookId, ProxyExposure, UserId } from '@marimo-hub/core';
import type { AuthenticatedPrincipal } from '@marimo-hub/core';
import type { RenderSnapshot } from '@marimo-hub/host-protocol/bridge';
import { createInitializedBucket, makeTestDeps } from '../testing';
import { createApi } from '../createApi';
import { RENDER_PREFIX } from './createRenderApp';

async function setup() {
	const bucket = await createInitializedBucket();
	let user: AuthenticatedPrincipal | null = {
		id: UserId.parse('render-user'),
		email: 'render@example.com',
		credential: { kind: 'development' },
	};
	const deps = makeTestDeps(bucket, { authenticator: { authenticate: async () => user } });
	deps.sandbox.captureRenders = true;
	deps.sandbox.exposure = new ProxyExposure('render-test-secret-at-least-thirty-two-bytes');
	const compute = vi.spyOn(deps.compute, 'create');
	const project = await deps.services.projects.createProject(
		{ name: 'Saved', description: '' },
		user.id,
	);
	const notebook = await deps.services.notebooks.createNotebook(
		project.id,
		{ title: 'N', description: '', code: 'saved' },
		user.id,
	);
	const digest = Array.from(
		new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('saved'))),
		(b) => b.toString(16).padStart(2, '0'),
	).join('');
	const render: RenderSnapshot = {
		format: 1,
		captured_at: '2026-11-06T00:00:00.000Z',
		source_sha256: digest,
		marimo_version: 'preview',
		document: {
			notebook_id: 'saved',
			order: [],
			app_config: {},
			etag: 'd',
			saved_etag: 'd',
			order_etag: 'o',
			app_config_etag: 'a',
			version: 1,
		},
		cells: [],
		executions: [],
		console: [],
		displays: [],
	};
	await deps.services.notebooks.commitSession(
		project.id,
		notebook.id,
		{ code: 'saved', render },
		user.id,
	);
	const app = createApi(deps);
	const base = `${RENDER_PREFIX}/notebooks/${encodeURIComponent(HostNotebookId.create(project.id, notebook.id))}`;
	return {
		project,
		notebook,
		deps,
		app,
		base,
		compute,
		setUser: (value: typeof user) => {
			user = value;
		},
	};
}

describe('browser render host', () => {
	it('describes a snapshot without reading its source or render blob', async () => {
		const { app, base, deps } = await setup();
		const get = vi.spyOn(deps.bucket, 'get');
		expect((await app.request(base)).status).toBe(200);
		expect(
			get.mock.calls.some(([key]) => key.includes('/renders/') || key.endsWith('/notebook.py')),
		).toBe(false);
		get.mockClear();
		expect((await app.request(`${base}/events`)).status).toBe(200);
		expect(get.mock.calls.some(([key]) => key.includes('/renders/'))).toBe(true);
	});

	it('rechecks membership between the availability probe and snapshot fetch', async () => {
		const { app, base, setUser, deps, project } = await setup();
		const member: AuthenticatedPrincipal = {
			id: UserId.parse('render-member'),
			email: 'member@example.com',
			credential: { kind: 'development' },
		};
		const owner = UserId.parse('render-user');
		await deps.services.projects.addMember(project.id, { user_id: member.id }, 'viewer', owner);
		setUser(member);
		expect((await app.request(base)).status).toBe(200);
		await deps.services.projects.removeMember(project.id, member.id, owner);
		expect((await app.request(`${base}/events`)).status).toBe(404);
	});
	it('reports a cache miss after the source changes without touching compute', async () => {
		const { app, base, deps, project, notebook, compute } = await setup();
		expect((await app.request(base)).status).toBe(200);
		await deps.services.notebooks.commitSession(
			project.id,
			notebook.id,
			{ code: 'updated' },
			UserId.parse('render-user'),
		);
		const response = await app.request(`${base}/events`);
		expect(response.status).toBe(404);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(compute).not.toHaveBeenCalled();
	});
	it.each(['disabled', 'non-proxy'])('does not expose browser renders when %s', async (mode) => {
		const { base, deps, compute } = await setup();
		const app = createApi({
			...deps,
			sandbox: {
				...deps.sandbox,
				captureRenders: mode !== 'disabled',
				exposure: mode === 'non-proxy' ? undefined : deps.sandbox.exposure,
			},
		});
		expect((await app.request(base)).status).toBe(404);
		expect((await app.request(`${base}/events`)).status).toBe(404);
		expect(compute).not.toHaveBeenCalled();
	});
	it('rejects malformed notebook IDs and unknown event filters', async () => {
		const { app, base, compute } = await setup();
		expect((await app.request(`${RENDER_PREFIX}/notebooks/invalid/events`)).status).toBe(404);
		expect((await app.request(`${base}/events?kinds=private-credentials`)).status).toBe(400);
		expect(compute).not.toHaveBeenCalled();
	});
	it('serves cookie-authenticated snapshots with no runtime creation', async () => {
		const { app, base, compute } = await setup();
		const metadata = await app.request(base);
		expect(metadata.status).toBe(200);
		expect(await metadata.json()).toMatchObject({ marimo_version: 'preview', format: 1 });
		const response = await app.request(`${base}/events`);
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.text()).toContain('"operations":[]');
		expect(compute).not.toHaveBeenCalled();
	});
	it('requires authentication on metadata and event reads', async () => {
		const { app, base, setUser } = await setup();
		setUser(null);
		for (const path of [base, `${base}/events`]) {
			const response = await app.request(path);
			expect(response.status).toBe(401);
			expect(response.headers.get('content-type')).toContain('application/problem+json');
		}
	});
	it('revalidates project visibility', async () => {
		const { app, base, setUser } = await setup();
		setUser({
			id: UserId.parse('stranger'),
			email: 'stranger@example.com',
			credential: { kind: 'development' },
		});
		expect((await app.request(`${base}/events`)).status).toBe(404);
	});
	it('does not accept mutations', async () => {
		const { app, base, compute } = await setup();
		expect((await app.request(`${base}/run`, { method: 'POST' })).status).toBe(501);
		expect(compute).not.toHaveBeenCalled();
	});
	it('rejects expired, suspended, and MCP-only principals', async () => {
		const { app, base, setUser, deps } = await setup();
		const user: AuthenticatedPrincipal = {
			id: UserId.parse('render-user'),
			email: 'render@example.com',
			credential: { kind: 'development' },
		};
		setUser({ ...user, entitlementsExpiresAt: '2000-01-01T00:00:00.000Z' });
		expect((await app.request(base)).status).toBe(401);
		setUser({
			...user,
			credential: { kind: 'personal-access-token', mcpResource: 'https://hub.example/mcp' },
		});
		expect((await app.request(base)).status).toBe(401);
		setUser(user);
		vi.spyOn(deps.services.identities, 'isSuspended').mockResolvedValue(true);
		expect((await app.request(base)).status).toBe(403);
	});
});
