import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	AesGcmSecretCodec,
	defaultRegistry,
	IntegrationId,
	OrgIntegrationsStore,
	paths,
	ProjectId,
	ProjectIntegrationsStore,
	ResourceExhaustedError,
} from '@marimo-hub/core';
import type { IntegrationProbe, IntegrationsStoreOptions, UserId } from '@marimo-hub/core';
import type { MemoryBucket } from '@marimo-hub/core/testing';
import { ACTOR, uid, localResourceSecurity, makeSubjectContext } from '@marimo-hub/core/testing';

import { createInitializedBucket, createTestApi, expectError, expectOk } from '../testing';
import { trackedTestBudgets } from './integrations';

const testKey = { kek: '/ECMzY/eM7nlHPPNu+OM2wv0lWiFuHUScSJxNmh64N8=' };
const codec = new AesGcmSecretCodec(testKey);

function integrationsDeps(bucket: MemoryBucket, extra: Partial<IntegrationsStoreOptions> = {}) {
	const options = { bucket, registry: defaultRegistry(), codec, ...extra };
	return {
		integrations: new ProjectIntegrationsStore(options),
		orgIntegrations: new OrgIntegrationsStore(options),
	};
}

function afterVersionWrite(bucket: MemoryBucket, versionKey: string, change: () => void) {
	const put = bucket.put.bind(bucket);
	vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
		const result = await put(key, value, options);
		if (key === versionKey) change();
		return result;
	});
}

const PG_CONFIG = {
	host: 'db.internal',
	database: 'analytics',
	username: 'svc',
	password: 'sup3r-secret',
};

describe('Integrations routes', () => {
	let bucket: MemoryBucket;
	let request: ReturnType<typeof createTestApi>['request'];

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		request = createTestApi({ bucket, userId: ACTOR, deps: integrationsDeps(bucket) }).request;
	});

	async function createProject() {
		const data = await expectOk(
			await request('POST', '/projects', { name: 'P', description: 'd' }),
			'projects.create',
			201,
		);
		return data.id;
	}

	async function createProjectWithManagers(...managers: UserId[]) {
		const pid = await createProject();
		for (const user_id of managers) {
			await expectOk(
				await request('POST', `/projects/${pid}/members`, { user_id, role: 'manager' }),
				201,
			);
		}
		return pid;
	}

	async function createPg(pid: string, name = 'prod') {
		return expectOk(
			await request('POST', `/projects/${pid}/integrations`, {
				kind: 'postgres',
				name,
				config: PG_CONFIG,
			}),
			'integrations.project.create',
			201,
		);
	}

	async function createTeam(pid: string, skills: { name: string; content: string }[]) {
		return expectOk(
			await request('POST', `/projects/${pid}/integrations`, {
				name: 'team',
				kind: 'agent_context',
				config: { skills, instructions: 'Private' },
			}),
			'integrations.project.create',
			201,
		);
	}

	it('keeps chat usable when a single-skill restore conflicts with another integration', async () => {
		const pid = ProjectId.parse(await createProject());
		const skills = [{ name: 'report', content: 'Original' }];
		const team = await createTeam(pid, skills);
		const base = `/projects/${pid}/integrations`;
		const path = `${base}/${team.id}`;
		const current = await request('PATCH', path, { config: { instructions: 'Private' } });
		await expectOk(current);
		const replacement = { name: 'report', content: 'Replacement' };
		await expectOk(
			await request('POST', base, {
				kind: 'agent_context',
				name: 'peer',
				config: { skills: [replacement] },
			}),
			201,
		);

		const restored = await request(
			'PATCH',
			path,
			{ config: { instructions: 'Private', skills }, change_note: 'Restored skill from v1' },
			{ 'if-match': current.headers.get('etag')! },
		);
		const { integrations } = integrationsDeps(bucket);
		await expect(integrations.resolveAgentContext(pid)).resolves.toMatchObject({
			skills: [replacement],
		});
		await expectError(restored, 422, 'VALIDATION_ERROR');
	});

	it('pages through deleted skill names without returning bundles', async () => {
		const pid = await createProject();
		const skills = [{ name: 'report', content: 'Original' }];
		const created = await createTeam(pid, skills);
		const path = `/projects/${pid}/integrations/${created.id}`;
		await expectOk(await request('PATCH', path, { config: { instructions: 'Updated' } }));
		const versions = await expectOk(
			await request('GET', `${path}/versions`),
			'integrations.project.versions',
		);
		expect(versions.items[1]).not.toHaveProperty('skills');
		const url = `${path}/versions?limit=1`;
		const first = await expectOk(await request('GET', url), 'integrations.project.versions');
		expect(first.items).toEqual([{ ...versions.items[0], skill_index: [] }]);
		const second = await expectOk(
			await request('GET', `${url}&cursor=${encodeURIComponent(first.next_cursor ?? '')}`),
			'integrations.project.versions',
		);
		expect(second.items).toEqual([versions.items[1]]);
		expect(second.items[0].skill_index).toEqual([{ name: 'report', digest: expect.any(String) }]);
		expect(JSON.stringify(second)).not.toContain('Original');
		const comparison = await expectOk(
			await request('GET', `${path}/versions/1`),
			'integrations.project.compare',
		);
		expect(comparison.selected.skills).toEqual(skills);
		await expectError(
			await request(
				'PATCH',
				path,
				{ config: { skills } },
				{ 'if-match': JSON.stringify(created.updated_at) },
			),
			412,
		);
		const pg = await createPg(pid);
		const postgres = await expectOk(
			await request('GET', `/projects/${pid}/integrations/${pg.id}/versions`),
			'integrations.project.versions',
		);
		expect(postgres.items[0]).not.toHaveProperty('skill_index');
	});

	it('skips missing versions and flags invalid skill metadata without exposing settings', async () => {
		const pid = await createProject();
		const created = await createTeam(pid, [{ name: 'report', content: 'Initial' }]);
		const path = `/projects/${pid}/integrations/${created.id}`;
		for (let version = 2; version <= 6; version++) {
			await expectOk(
				await request('PATCH', path, {
					config: {
						instructions: 'Keep private',
						skills: [{ name: 'report', content: String(version) }],
					},
				}),
			);
		}
		const keys = paths.project(ProjectId.parse(pid)).integration(IntegrationId.parse(created.id));
		await bucket.delete(keys.version(5));
		const stored = await bucket.get(keys.version(4));
		const record = JSON.parse(await stored!.text()) as { config: Record<string, unknown> };
		record.config.skills = [{ name: 'invalid' }];
		await bucket.put(keys.version(4), JSON.stringify(record));
		const url = `${path}/versions?limit=4`;
		const result = await expectOk(await request('GET', url), 'integrations.project.versions');
		expect(result.items.map((item) => item.version)).toEqual([6, 4, 3, 2]);
		expect(result.items[1]).not.toHaveProperty('skills');
		expect(result.items[1].skill_index).toBeNull();
		expect(result.items[2].skill_index).toEqual([{ name: 'report', digest: expect.any(String) }]);
		expect(JSON.stringify(result)).not.toContain('Keep private');
		expect(result.next_cursor).toBeTruthy();
		await expectOk(await request('DELETE', path));
		await expectError(await request('GET', url), 404);
	});

	it('indexes file metadata without returning or accepting corrupt historical file data', async () => {
		const pid = await createProject();
		const created = await createTeam(pid, [{ name: 'report', content: 'Initial' }]);
		const path = `/projects/${pid}/integrations/${created.id}`;
		const valid = [{ name: 'report', content: 'Valid edit' }];
		await expectOk(await request('PATCH', path, { config: { skills: valid } }));
		await expectOk(
			await request('PATCH', path, { config: { skills: [{ name: 'report', content: 'Latest' }] } }),
		);
		const key = paths
			.project(ProjectId.parse(pid))
			.integration(IntegrationId.parse(created.id))
			.version(1);
		const record = JSON.parse(await (await bucket.get(key))!.text()) as {
			config: Record<string, unknown>;
		};
		record.config.skills = [
			{
				name: 'report',
				content: 'Private',
				files: [{ path: 'references/item.md', base64: 'invalid-data' }],
			},
		];
		await bucket.put(key, JSON.stringify(record));
		const page = await expectOk(
			await request('GET', `${path}/versions`),
			'integrations.project.versions',
		);
		expect(page.items[2].skill_index).toEqual([{ name: 'report', digest: expect.any(String) }]);
		expect(JSON.stringify(page)).not.toMatch(/invalid-data|item.md|Private/);
		const comparison = await expectOk(
			await request('GET', `${path}/versions/2`),
			'integrations.project.compare',
		);
		expect(comparison.selected.skills).toEqual(valid);
		await expectError(await request('GET', `${path}/versions/1`), 422, 'VALIDATION_ERROR');
		await expectError(
			await request(
				'POST',
				`${path}/versions/1/restore`,
				{ credentials: {} },
				{ 'if-match': '"old"' },
			),
			422,
		);
	});

	it('lists kinds with serializable JSON Schemas and ui hints', async () => {
		const kinds = await expectOk(
			await request('GET', '/integrations/kinds'),
			'integrations.kinds.list',
		);
		// The shipped set is pinned by name in core's own registry test; what this
		// one adds is that every registered kind survives the route's serialization.
		expect(kinds.length).toBeGreaterThan(0);
		expect(kinds.map((k) => k.kind).sort((a, b) => a.localeCompare(b))).toEqual(
			defaultRegistry()
				.list()
				.map((def) => def.kind)
				.sort((a, b) => a.localeCompare(b)),
		);
		const pg = kinds.find((k) => k.kind === 'postgres');
		expect(pg).toMatchObject({
			category: 'database',
			data_support: { notebook: true, tables: true, sql: true },
			supports_sql: false,
			schema_version: 2,
			json_schema: { type: 'object' },
			browse_surfaces: [],
		});
		const s3 = kinds.find((k) => k.kind === 's3');
		expect(s3).toMatchObject({ supports_browse: false, browse_surfaces: [] });
	});

	it('create → get returns a redacted config; the plaintext never appears anywhere', async () => {
		const pid = await createProject();
		const created = await createPg(pid);

		const detail = await expectOk(
			await request('GET', `/projects/${pid}/integrations/${created.id}`),
			'integrations.project.get',
		);
		expect(detail).toMatchObject({
			kind: 'postgres',
			name: 'prod',
			enabled: true,
			current_version: 1,
			config: {
				host: 'db.internal',
				port: 5432, // schema default applied
				password: { $secret: { set: true } },
			},
		});
		expect(JSON.stringify(detail)).not.toContain('sup3r-secret');

		const events = await expectOk(
			await request('GET', `/projects/${pid}/events`),
			'projects.audit.list',
		);
		expect(events.map((e) => e.event)).toContain('integration.create');
		expect(JSON.stringify(events)).not.toContain('sup3r-secret');
	});

	it('returns a sanitized 503 and logs safe diagnostics for malformed stored JSON', async () => {
		const pid = await createProject();
		const created = await createPg(pid);
		const key = paths
			.project(ProjectId.parse(pid))
			.integration(IntegrationId.parse(created.id)).head;
		await bucket.put(key, '{"password":"stored-secret-do-not-log"');
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});

		const res = await request('GET', `/projects/${pid}/integrations/${created.id}`);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(503);
		expect(body).toMatchObject({
			success: false,
			error: {
				code: 'SERVICE_UNAVAILABLE',
				message: 'Stored data is temporarily unavailable',
			},
		});
		expect(JSON.stringify(body)).not.toContain(key);
		expect(JSON.stringify(body)).not.toContain('stored-secret-do-not-log');
		const line = log.mock.calls[0]?.[0] as string;
		expect(line).toContain('StoredObjectError');
		expect(line).toContain('invalid_json');
		expect(line).toContain(key);
		expect(line).not.toContain('stored-secret-do-not-log');
	});

	it('update with config appends a version; keep-marker preserves the secret', async () => {
		const pid = await createProject();
		const created = await createPg(pid);

		const updated = await expectOk(
			await request('PATCH', `/projects/${pid}/integrations/${created.id}`, {
				config: { ...PG_CONFIG, host: 'db2.internal', password: { $secret: { set: true } } },
				change_note: 'moved hosts',
			}),
			'integrations.project.update',
		);
		expect(updated).toMatchObject({
			current_version: 2,
			config: { host: 'db2.internal', password: { $secret: { set: true } } },
			change_note: 'moved hosts',
		});

		const versions = await expectOk(
			await request('GET', `/projects/${pid}/integrations/${created.id}/versions`),
			'integrations.project.versions',
		);
		expect(versions.items.map((v) => v.version)).toEqual([2, 1]);
		expect(versions.next_cursor).toBeNull();
	});

	it('compares redacted settings, requires a specific head and audits only committed restores', async () => {
		const pid = await createProject();
		const created = await createPg(pid);
		const path = `/projects/${pid}/integrations/${created.id}`;
		const target = `${path}/versions/1`;
		await expectOk(
			await request('PATCH', path, {
				name: 'renamed',
				enabled: false,
				config: { ...PG_CONFIG, database: 'new', password: 'rotated' },
			}),
		);
		const response = await request('GET', target);
		const preview = await expectOk(response, 'integrations.project.compare');
		expect(preview.selected).toMatchObject({ database: 'analytics', password: null });
		expect(JSON.stringify(preview)).not.toMatch(/secret|rotated|ciphertext/);
		expect(preview.etag).toBe(response.headers.get('etag'));
		const headers = { 'if-match': preview.etag };
		const body = { credentials: { password: 'keep' } };
		const url = `${target}/restore`;
		await expectError(await request('POST', url, body), 422);
		await expectError(await request('POST', url, body, { 'if-match': '*' }), 400);
		await expectError(await request('POST', url, { credentials: {} }, headers), 422);
		await expectOk(await request('POST', url, body, headers));
		await expectError(await request('POST', url, body, headers), 412);
		expect(await expectOk(await request('GET', path))).toMatchObject({
			name: 'renamed',
			enabled: false,
			current_version: 3,
			config: { database: 'analytics' },
		});
		const events = await expectOk(
			await request('GET', `/projects/${pid}/events`),
			'projects.audit.list',
		);
		expect(events.filter((e) => e.event === 'integration.restore')).toEqual([
			expect.objectContaining({
				integration_scope: 'project',
				restored_from_version: 1,
				current_version: 3,
			}),
		]);
		expect(JSON.stringify(events)).not.toMatch(/password|rotated|sup3r-secret/);
		await expectOk(await request('DELETE', path));
		await expectError(await request('GET', target), 404);
	});

	it.each(['revoked', 'lowered', 'unavailable'])(
		'withholds comparison and rolls back restore when clearance is %s during a request',
		async (change) => {
			const pid = ProjectId.parse(await createProject());
			const created = await createPg(pid);
			const url = `/projects/${pid}/integrations/${created.id}`;
			await expectOk(
				await request('PATCH', url, { config: { ...PG_CONFIG, database: 'current' } }),
			);
			const resourceSecurity = localResourceSecurity(
				['UNCLASSIFIED', 'SECRET'],
				makeSubjectContext(),
			);
			const resolve = vi.spyOn(resourceSecurity.subjectContext!, 'resolve');
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				deps: { ...integrationsDeps(bucket), resourceSecurity },
			});
			await api.deps.services.projects.setSecurityLabels(
				pid,
				{ classification: 'SECRET', compartments: [] },
				ACTOR,
			);
			const target = `${url}/versions/1`;
			const { etag } = await expectOk(
				await api.request('GET', target),
				'integrations.project.compare',
			);
			const headers = { 'if-match': etag };
			const loseAccess = () => {
				if (change === 'unavailable')
					resolve.mockRejectedValue(new Error('Clearance lookup failed'));
				else
					resolve.mockResolvedValue(
						change === 'revoked' ? null : makeSubjectContext({ classification: 'UNCLASSIFIED' }),
					);
			};
			const keys = paths.project(pid).integration(IntegrationId.parse(created.id));
			const get = bucket.get.bind(bucket);
			const reads = vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
				const record = await get(key);
				if (key === keys.version(1)) loseAccess();
				return record;
			});
			await expectError(await api.request('GET', target), 404);
			reads.mockRestore();
			resolve.mockResolvedValue(makeSubjectContext());
			afterVersionWrite(bucket, keys.version(3), loseAccess);
			await expectError(
				await api.request(
					'POST',
					`${target}/restore`,
					{ credentials: { password: 'keep' } },
					headers,
				),
				404,
			);
			resolve.mockRestore();
			expect(await bucket.get(keys.version(3))).toBeNull();
			expect(await expectOk(await api.request('GET', url))).toMatchObject({ current_version: 2 });
			const events = await expectOk(
				await api.request('GET', `/projects/${pid}/events`),
				'projects.audit.list',
			);
			expect(events.some((e) => e.event === 'integration.restore')).toBe(false);
		},
	);

	it('requires editing new active skill names and allows restoring their content after a regular save', async () => {
		const pid = await createProject();
		const skills = [{ name: 'report', content: 'Earlier' }];
		const created = await createTeam(pid, skills);
		const path = `/projects/${pid}/integrations/${created.id}`;
		const target = `${path}/versions/1`;
		const compare = async () =>
			expectOk(await request('GET', target), 'integrations.project.compare');
		const restore = (etag: string) =>
			request('POST', `${target}/restore`, { credentials: {} }, { 'if-match': etag });
		await expectOk(await request('PATCH', path, { config: { instructions: 'Current' } }));
		const before = await compare();
		expect(before.requires_skill_edit).toBe(true);
		expect((await expectError(await restore(before.etag), 422)).message).toContain(
			'settings editor',
		);
		expect(await expectOk(await request('GET', path))).toMatchObject({ current_version: 2 });
		await expectOk(
			await request('PATCH', path, { config: { skills: [{ name: 'report', content: 'Draft' }] } }),
		);
		await expectError(await restore(before.etag), 412);
		const after = await compare();
		expect(after.requires_skill_edit).toBe(false);
		await expectOk(await restore(after.etag));
		expect(await expectOk(await request('GET', path))).toMatchObject({
			current_version: 4,
			config: { skills },
		});
	});

	it('rejects clearing a Google credential even when the caller bypasses the editor', async () => {
		const pid = await createProject();
		const path = `/projects/${pid}/integrations`;
		const config = (credentials_json: string) => ({
			uri: 'https://catalog.example',
			auth: { method: 'google', credentials_json },
		});
		const { id } = await expectOk(
			await request('POST', path, {
				kind: 'iceberg_rest',
				name: 'catalog',
				config: config('retired'),
			}),
			'integrations.project.create',
			201,
		);
		const url = `${path}/${id}`;
		await expectOk(await request('PATCH', url, { config: config('rotated') }));
		const target = `${url}/versions/1`;
		const preview = await expectOk(await request('GET', target), 'integrations.project.compare');
		expect(preview.credentials).toMatchObject([
			{ path: 'auth.credentials_json', can_clear: false, can_keep: true },
		]);
		expect(JSON.stringify(preview)).not.toMatch(/rotated|retired/);
		const restore = (action: unknown) =>
			request(
				'POST',
				`${target}/restore`,
				{ credentials: { 'auth.credentials_json': action } },
				{ 'if-match': preview.etag },
			);
		await expectError(await restore('clear'), 422);
		await expectError(await restore({ value: '' }), 422);
		await expectOk(await restore({ value: 'replacement' }));
		expect(await expectOk(await request('GET', url))).toMatchObject({
			current_version: 3,
			config: { auth: { method: 'google', credentials_json: { $secret: { set: true } } } },
		});
	});

	it.each(['project', 'inherited'] as const)(
		'checks restored skill content against active %s peers',
		async (source) => {
			const pid = ProjectId.parse(await createProject());
			const skills = [{ name: 'report', content: 'Original' }];
			const created = await createTeam(pid, skills);
			const path = `/projects/${pid}/integrations/${created.id}`;
			await expectOk(
				await request('PATCH', path, {
					config: { skills: [{ name: 'report', content: 'Updated' }] },
				}),
			);
			const target = `${path}/versions/1`;
			const { etag } = await expectOk(await request('GET', target), 'integrations.project.compare');
			const headers = { 'if-match': etag };
			const restore = () => request('POST', `${target}/restore`, { credentials: {} }, headers);
			const { integrations, orgIntegrations } = integrationsDeps(bucket);
			const peer = { kind: 'agent_context', name: 'peer', config: { skills } };
			// Reproduce a legacy collision. Only the peer's creation sees a stale catalog.
			const createLegacyPeer = async () => {
				const head = paths.project(pid).integration(IntegrationId.parse(created.id)).head;
				const get = bucket.get.bind(bucket);
				const reads = vi
					.spyOn(bucket, 'get')
					.mockImplementation(async (key, options) => (key === head ? null : get(key, options)));
				try {
					return await integrations.create(pid, peer, ACTOR);
				} finally {
					reads.mockRestore();
				}
			};
			const other =
				source === 'project' ? await createLegacyPeer() : await orgIntegrations.create(peer, ACTOR);
			await expectError(await restore(), 422, 'VALIDATION_ERROR');
			expect(await expectOk(await request('GET', path))).toMatchObject({ current_version: 2 });
			if (source === 'inherited') await createPg(pid, 'peer');
			else await integrations.update(pid, other.id, { enabled: false }, ACTOR);
			await expectOk(await restore());
			expect((await integrations.resolveAgentContext(pid)).skills).toHaveLength(1);
		},
	);

	it('rejects a credential choice replayed against another version or integration and rechecks access', async () => {
		const manager = uid('user_manager');
		const pid = await createProjectWithManagers(manager);
		const asManager = createTestApi({
			bucket,
			userId: manager,
			deps: integrationsDeps(bucket),
		}).request;
		const { id } = await createPg(pid);
		const other = await createPg(pid, 'other');
		const base = `/projects/${pid}/integrations`;
		const path = `${base}/${id}`;
		for (const target of [path, `${base}/${other.id}`]) {
			for (const host of ['reviewed.internal', 'live.internal'])
				await expectOk(await request('PATCH', target, { config: { ...PG_CONFIG, host } }));
		}
		const source = `${path}/versions/2`;
		const response = await asManager('GET', source);
		const preview = await expectOk(response, 'integrations.project.compare');
		expect(preview.credentials[0]).toMatchObject({ can_keep: false, can_clear: false });
		const headers = { 'if-match': response.headers.get('etag')! };
		const body = { credentials: { password: { value: 'replacement-for-reviewed-host' } } };
		await expectError(await asManager('POST', `${path}/versions/1/restore`, body, headers), 412);
		await expectError(
			await asManager('POST', `${base}/${other.id}/versions/2/restore`, body, headers),
			412,
		);
		await expectError(
			await asManager('POST', `${source}/restore`, body, {
				'if-match': JSON.stringify(preview.updated_at),
			}),
			412,
		);
		await expectError(
			await asManager('POST', `${source}/restore`, { credentials: { password: 'clear' } }, headers),
			422,
		);
		await expectOk(await request('DELETE', `/projects/${pid}/members/${manager}`));
		await expectError(await asManager('GET', source), 403);
		await expectError(await asManager('POST', `${source}/restore`, body, headers), 403);
		expect(await expectOk(await request('GET', path))).toMatchObject({
			current_version: 3,
			config: { host: 'live.internal' },
		});
		await expectOk(await request('DELETE', path));
		await expectError(await request('POST', `${source}/restore`, body, headers), 404);
		const events = await expectOk(
			await request('GET', `/projects/${pid}/events`),
			'projects.audit.list',
		);
		expect(events.filter((event) => event.event === 'integration.restore')).toEqual([]);
		expect(JSON.stringify(events)).not.toContain('replacement-for-reviewed-host');
	});

	it('never writes a replacement secret into the integration audit event', async () => {
		const pid = await createProject();
		const created = await createPg(pid);
		const replacement = 'replacement-secret-not-for-events';
		await expectOk(
			await request('PATCH', `/projects/${pid}/integrations/${created.id}`, {
				config: { ...PG_CONFIG, password: replacement },
			}),
		);

		const events = await expectOk(
			await request('GET', `/projects/${pid}/events`),
			'projects.audit.list',
		);
		expect(events.map((event) => event.event)).toContain('integration.update');
		expect(JSON.stringify(events)).not.toContain(replacement);
	});

	it('keeps a committed write successful and logs when its audit append fails', async () => {
		const pid = await createProject();
		const local = createTestApi({ bucket, userId: ACTOR, deps: integrationsDeps(bucket) });
		vi.spyOn(local.deps.services.events, 'append').mockRejectedValue(
			new Error('storage credential do-not-log'),
		);
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});

		const res = await local.request('POST', `/projects/${pid}/integrations`, {
			kind: 'postgres',
			name: 'audit-failure',
			config: PG_CONFIG,
		});

		expect(res.status).toBe(201);
		const line = log.mock.calls.find((call) =>
			String(call[0]).includes('audit_append'),
		)?.[0] as string;
		expect(line).toContain('background_work_failed');
		expect(line).toContain('integration.create');
		expect(line).not.toContain('do-not-log');
	});

	it('version history paginates newest-first with a cursor', async () => {
		const pid = await createProject();
		const created = await createPg(pid);
		for (const host of ['a.internal', 'b.internal', 'c.internal']) {
			await expectOk(
				await request('PATCH', `/projects/${pid}/integrations/${created.id}`, {
					config: { ...PG_CONFIG, host, password: { $secret: { set: true } } },
				}),
			);
		}
		const first = await expectOk(
			await request('GET', `/projects/${pid}/integrations/${created.id}/versions?limit=2`),
			'integrations.project.versions',
		);
		expect(first.items.map((v) => v.version)).toEqual([4, 3]);
		expect(first.next_cursor).not.toBeNull();
		const rest = await expectOk(
			await request(
				'GET',
				`/projects/${pid}/integrations/${created.id}/versions?limit=2&cursor=${encodeURIComponent(first.next_cursor ?? '')}`,
			),
			'integrations.project.versions',
		);
		expect(rest.items.map((v) => v.version)).toEqual([2, 1]);
	});

	it('PATCH rejects no-op payloads (422): {} and a change_note without config', async () => {
		const pid = await createProject();
		const created = await createPg(pid);
		await expectError(
			await request('PATCH', `/projects/${pid}/integrations/${created.id}`, {}),
			422,
		);
		await expectError(
			await request('PATCH', `/projects/${pid}/integrations/${created.id}`, {
				change_note: 'orphan note',
			}),
			422,
		);
	});

	it('PATCH honors If-Match: stale token → 412, fresh ETag → 200', async () => {
		const pid = await createProject();
		const created = await createPg(pid);
		await expectError(
			await request(
				'PATCH',
				`/projects/${pid}/integrations/${created.id}`,
				{ enabled: true },
				{ 'if-match': '"1999-01-01T00:00:00.000Z"' },
			),
			412,
		);
		const fresh = await expectOk(
			await request('GET', `/projects/${pid}/integrations/${created.id}`),
			'integrations.project.get',
		);
		await expectOk(
			await request(
				'PATCH',
				`/projects/${pid}/integrations/${created.id}`,
				{ enabled: false },
				{ 'if-match': `"${fresh.updated_at}"` },
			),
		);
	});

	it('DELETE honors If-Match: stale token → 412, fresh ETag → 200', async () => {
		const pid = await createProject();
		const created = await createPg(pid);
		await expectError(
			await request('DELETE', `/projects/${pid}/integrations/${created.id}`, undefined, {
				'if-match': '"1999-01-01T00:00:00.000Z"',
			}),
			412,
		);
		const fresh = await expectOk(
			await request('GET', `/projects/${pid}/integrations/${created.id}`),
			'integrations.project.get',
		);
		await expectOk(
			await request('DELETE', `/projects/${pid}/integrations/${created.id}`, undefined, {
				'if-match': `"${fresh.updated_at}"`,
			}),
		);
		await expectError(await request('GET', `/projects/${pid}/integrations/${created.id}`), 404);
	});

	it('enabled toggle and rename append no version', async () => {
		const pid = await createProject();
		const created = await createPg(pid);
		const updated = await expectOk(
			await request('PATCH', `/projects/${pid}/integrations/${created.id}`, {
				enabled: false,
				name: 'staging',
			}),
			'integrations.project.update',
		);
		expect(updated).toMatchObject({ enabled: false, name: 'staging', current_version: 1 });
	});

	it('rejects an unknown kind, a bad config, and a duplicate name (422)', async () => {
		const pid = await createProject();
		await expectError(
			await request('POST', `/projects/${pid}/integrations`, {
				kind: 'nope',
				name: 'x',
				config: {},
			}),
			422,
		);
		await expectError(
			await request('POST', `/projects/${pid}/integrations`, {
				kind: 'postgres',
				name: 'x',
				config: { host: 'h' }, // intentionally missing required fields
			}),
			422,
		);
		await createPg(pid);
		await expectError(
			await request('POST', `/projects/${pid}/integrations`, {
				kind: 'postgres',
				name: 'prod',
				config: PG_CONFIG,
			}),
			422,
		);
	});

	it('delete removes the instance and its history; idempotent', async () => {
		const pid = await createProject();
		const created = await createPg(pid);
		await expectOk(await request('DELETE', `/projects/${pid}/integrations/${created.id}`));
		await expectOk(await request('DELETE', `/projects/${pid}/integrations/${created.id}`));
		expect(await expectOk(await request('GET', `/projects/${pid}/integrations`))).toEqual({
			items: [],
			next_cursor: null,
		});
		await expectError(await request('GET', `/projects/${pid}/integrations/${created.id}`), 404);
	});

	it('paginates project integration instances without duplicates', async () => {
		const pid = await createProject();
		for (const name of ['alpha', 'bravo', 'charlie']) await createPg(pid, name);

		const first = await expectOk(
			await request('GET', `/projects/${pid}/integrations?limit=2`),
			'integrations.project.list',
		);
		expect(first.items).toHaveLength(2);
		expect(first.items.every((entry) => entry.scope === 'project')).toBe(true);
		expect(first.next_cursor).not.toBeNull();

		const second = await expectOk(
			await request(
				'GET',
				`/projects/${pid}/integrations?limit=2&cursor=${encodeURIComponent(first.next_cursor ?? '')}`,
			),
			'integrations.project.list',
		);
		expect(second.items).toHaveLength(1);
		expect(second.next_cursor).toBeNull();
		expect(new Set([...first.items, ...second.items].map((entry) => entry.id)).size).toBe(3);
	});

	it('list requires membership; create/update/delete/test require manager', async () => {
		const pid = await createProject();
		const editor = uid('user_editor');
		const manager = uid('user_manager');
		await expectOk(
			await request('POST', `/projects/${pid}/members`, { user_id: editor, role: 'editor' }),
			201,
		);
		await expectOk(
			await request('POST', `/projects/${pid}/members`, { user_id: manager, role: 'manager' }),
			201,
		);
		const created = await createPg(pid);

		const editorReq = createTestApi({
			bucket,
			userId: editor,
			deps: integrationsDeps(bucket),
		}).request;
		const strangerReq = createTestApi({
			bucket,
			userId: uid('user_stranger'),
			deps: integrationsDeps(bucket),
		}).request;
		const managerReq = createTestApi({
			bucket,
			userId: manager,
			deps: integrationsDeps(bucket),
		}).request;

		await expectError(await strangerReq('GET', `/projects/${pid}/integrations`), 403);
		await expectError(await strangerReq('GET', `/projects/${pid}/integrations/${created.id}`), 403);
		await expectError(
			await strangerReq('GET', `/projects/${pid}/integrations/${created.id}/versions`),
			403,
		);
		await expectOk(await editorReq('GET', `/projects/${pid}/integrations`));
		await expectOk(await editorReq('GET', `/projects/${pid}/integrations/${created.id}`));
		const target = `/projects/${pid}/integrations/${created.id}/versions/1`;
		await expectError(await editorReq('GET', target), 403);
		await expectError(
			await editorReq('POST', `${target}/restore`, { credentials: {} }, { 'if-match': '"old"' }),
			403,
		);
		await expectOk(await editorReq('GET', `/projects/${pid}/integrations/${created.id}/versions`));
		const agent = await createTeam(pid, [{ name: 'private-name', content: 'Private text' }]);
		const history = `/projects/${pid}/integrations/${agent.id}/versions`;
		const note = 'Restored skill example from v1';
		await expectOk(
			await managerReq('PATCH', `/projects/${pid}/integrations/${agent.id}`, {
				config: { instructions: 'Current' },
				change_note: note,
			}),
		);
		const managerPage = await managerReq('GET', history);
		expect(managerPage.headers.get('cache-control')).toContain('no-store');
		expect(
			(await expectOk(managerPage, 'integrations.project.versions')).items[0].skill_index,
		).toBeDefined();
		const reader = await editorReq('GET', history);
		expect(reader.headers.get('cache-control')).toContain('no-store');
		const metadata = await expectOk(reader, 'integrations.project.versions');
		expect(metadata.items[0].change_note).toBe(note);
		expect(metadata.items[1]).not.toHaveProperty('skill_index');
		expect(JSON.stringify(metadata)).not.toContain('private-name');
		await expectError(await editorReq('GET', `${history}/1`), 403);
		await expectError(
			await editorReq('POST', `/projects/${pid}/integrations`, {
				kind: 'postgres',
				name: 'nope',
				config: PG_CONFIG,
			}),
			403,
		);
		await expectError(
			await editorReq('PATCH', `/projects/${pid}/integrations/${created.id}`, { enabled: false }),
			403,
		);
		await expectError(
			await editorReq('DELETE', `/projects/${pid}/integrations/${created.id}`),
			403,
		);
		await expectError(
			await editorReq('POST', `/projects/${pid}/integrations/test`, {
				source: 'stored',
				id: created.id,
			}),
			403,
		);
		await expectError(
			await editorReq('POST', `/projects/${pid}/integrations/query-readiness`, {
				kind: 'iceberg_rest',
				config: {},
			}),
			403,
		);

		const managed = await expectOk(
			await managerReq('POST', `/projects/${pid}/integrations`, {
				kind: 'postgres',
				name: 'managed',
				config: PG_CONFIG,
			}),
			'integrations.project.create',
			201,
		);
		await expectOk(
			await managerReq('PATCH', `/projects/${pid}/integrations/${managed.id}`, {
				enabled: false,
			}),
		);
		await expectError(
			await managerReq('POST', `/projects/${pid}/integrations/test`, {
				source: 'stored',
				id: managed.id,
			}),
			422,
		);
		await expectOk(await managerReq('DELETE', `/projects/${pid}/integrations/${managed.id}`));
	});

	it('a super admin holds admin on a project they are not a member of', async () => {
		const pid = await createProject();
		const god = uid('user_god');
		const godReq = createTestApi({
			bucket,
			userId: god,
			deps: { ...integrationsDeps(bucket), policy: { superAdmins: [god] } },
		}).request;

		const created = await expectOk(
			await godReq('POST', `/projects/${pid}/integrations`, {
				kind: 'postgres',
				name: 'god-made',
				config: PG_CONFIG,
			}),
			'integrations.project.create',
			201,
		);
		await expectOk(await godReq('GET', `/projects/${pid}/integrations`));
		await expectOk(await godReq('GET', `/projects/${pid}/integrations/${created.id}`));
		await expectOk(await godReq('GET', `/projects/${pid}/integrations/${created.id}/versions`));
		await expectOk(
			await godReq('PATCH', `/projects/${pid}/integrations/${created.id}`, { enabled: false }),
		);
		await expectOk(await godReq('DELETE', `/projects/${pid}/integrations/${created.id}`));
	});

	it('404s every route once the project is soft-deleted — owner and super admin alike', async () => {
		const pid = await createProject();
		const created = await createPg(pid);
		await expectOk(await request('DELETE', `/projects/${pid}`));

		const god = uid('user_god');
		for (const req of [
			request,
			createTestApi({
				bucket,
				userId: god,
				deps: { ...integrationsDeps(bucket), policy: { superAdmins: [god] } },
			}).request,
		]) {
			await expectError(await req('GET', `/projects/${pid}/integrations`), 404);
			await expectError(await req('GET', `/projects/${pid}/integrations/${created.id}`), 404);
			await expectError(
				await req('GET', `/projects/${pid}/integrations/${created.id}/versions`),
				404,
			);
			await expectError(
				await req('POST', `/projects/${pid}/integrations`, {
					kind: 'postgres',
					name: 'after',
					config: PG_CONFIG,
				}),
				404,
			);
			await expectError(
				await req('PATCH', `/projects/${pid}/integrations/${created.id}`, { enabled: false }),
				404,
			);
			await expectError(await req('DELETE', `/projects/${pid}/integrations/${created.id}`), 404);
			await expectError(
				await req('POST', `/projects/${pid}/integrations/test`, {
					source: 'stored',
					id: created.id,
				}),
				404,
			);
		}
	});

	it('does not resolve or probe an integration id through another project', async () => {
		const first = await createProject();
		const second = await createProject();
		const created = await createPg(first);

		await expectError(await request('GET', `/projects/${second}/integrations/${created.id}`), 404);
		await expectError(
			await request('POST', `/projects/${second}/integrations/test`, {
				source: 'stored',
				id: created.id,
			}),
			404,
		);
		expect(await expectOk(await request('GET', `/projects/${second}/integrations`))).toEqual({
			items: [],
			next_cursor: null,
		});
	});

	it('denies stored project probes of visible org connections before credential resolution', async () => {
		const pid = await createProject();
		const probe = { connect: vi.fn(), fetch: vi.fn() };
		const localCodec = new AesGcmSecretCodec(testKey);
		const deps = integrationsDeps(bucket, { probe, codec: localCodec });
		const inherited = await deps.orgIntegrations.create(
			{ kind: 'postgres', name: 'warehouse', config: PG_CONFIG },
			ACTOR,
		);
		const manager = createTestApi({ bucket, userId: ACTOR, deps }).request;
		const base = `/projects/${pid}/integrations`;
		const page = await expectOk(await manager('GET', base), 'integrations.project.list');
		expect(page.items).toMatchObject([{ id: inherited.id, scope: 'org' }]);
		const decrypt = vi.spyOn(localCodec, 'decrypt');
		await expectError(
			await manager('POST', `${base}/test`, { source: 'stored', id: inherited.id }),
			404,
		);
		expect(decrypt).not.toHaveBeenCalled();
		expect(probe.connect).not.toHaveBeenCalled();
		expect(probe.fetch).not.toHaveBeenCalled();
	});

	it('404s everywhere when the deployment has integrations disabled', async () => {
		const bare = createTestApi({ bucket, userId: ACTOR }).request;
		await expectError(await bare('GET', '/integrations/kinds'), 404);
		const pid = await createProject();
		const iid = 'intg-0000000000000000';
		await expectError(await bare('GET', `/projects/${pid}/integrations`), 404);
		await expectError(
			await bare('POST', `/projects/${pid}/integrations`, {
				kind: 'postgres',
				name: 'prod',
				config: PG_CONFIG,
			}),
			404,
		);
		await expectError(await bare('GET', `/projects/${pid}/integrations/${iid}`), 404);
		await expectError(
			await bare('PATCH', `/projects/${pid}/integrations/${iid}`, { enabled: false }),
			404,
		);
		await expectError(await bare('DELETE', `/projects/${pid}/integrations/${iid}`), 404);
		await expectError(await bare('GET', `/projects/${pid}/integrations/${iid}/versions`), 404);
		await expectError(
			await bare('POST', `/projects/${pid}/integrations/test`, {
				source: 'draft',
				kind: 'postgres',
				config: PG_CONFIG,
			}),
			404,
		);
	});

	it('capabilities reflects whether integrations are wired', async () => {
		const withIt = await expectOk(await request('GET', '/capabilities'), 'capabilities');
		expect(withIt.integrations.available).toBe(true);
		const without = createTestApi({ bucket, userId: ACTOR }).request;
		const caps = await expectOk(await without('GET', '/capabilities'), 'capabilities');
		expect(caps.integrations.available).toBe(false);
	});

	it('test on a kind without a probe explains itself (422)', async () => {
		const pid = await createProject();
		await expectError(
			await request('POST', `/projects/${pid}/integrations/test`, {
				source: 'draft',
				kind: 'postgres',
				config: PG_CONFIG,
			}),
			422,
		);
	});

	const snowflakeConfig = {
		account: 'org-account',
		user: 'svc',
		auth: { method: 'oauth', token: 'fixture-token' },
	};
	const snowflakeDraft = {
		source: 'draft',
		kind: 'snowflake',
		config: { ...snowflakeConfig, role: 'reader', database: 'analytics' },
	};

	function snowflakeFetch() {
		return vi.fn<IntegrationProbe['fetch']>(async (_url, init) => {
			const denied = init?.headers?.['X-Snowflake-Role'] === 'DENIED';
			return {
				ok: !denied,
				status: denied ? 403 : 200,
				headers: { 'content-type': 'application/json' },
				json: async () => [{ name: 'ANALYTICS' }],
			};
		});
	}

	function requestWithProbe(fetch: IntegrationProbe['fetch'], userId = ACTOR) {
		return createTestApi({
			bucket,
			userId,
			deps: integrationsDeps(bucket, { probe: { fetch, connect: vi.fn() } }),
		}).request;
	}

	it('advertises Snowflake testing only with a probe and reports the OAuth scope', async () => {
		const pid = await createProject();
		const fetch = snowflakeFetch();
		const wired = requestWithProbe(fetch);
		for (const client of [request, wired]) {
			const kinds = await expectOk(
				await client('GET', '/integrations/kinds'),
				'integrations.kinds.list',
			);
			expect(kinds.find(({ kind }) => kind === 'snowflake')).toMatchObject({
				supports_test: client === wired,
				supports_browse: false,
				supports_sql: false,
			});
		}

		const testDraft = async (auth: object) =>
			expectOk(
				await wired('POST', `/projects/${pid}/integrations/test`, {
					source: 'draft',
					kind: 'snowflake',
					config: { ...snowflakeConfig, auth },
				}),
				'integrations.project.test',
			);
		expect(await testDraft({ method: 'password', password: 'private-password' })).toMatchObject({
			ok: false,
			details: expect.stringContaining('Only OAuth'),
		});
		expect(fetch).not.toHaveBeenCalled();
		expect(await testDraft({ method: 'oauth', token: 'private-token' })).toMatchObject({
			ok: true,
			details: expect.stringMatching(
				/OAuth account authentication verified.*warehouse execution were not tested/,
			),
		});
		expect(fetch).toHaveBeenCalledOnce();
	});

	it('redacts stored Snowflake credentials even when a probe throws a rate-limit error', async () => {
		const pid = await createProject();
		const token = 'fixture+stored/token=';
		const { id } = await expectOk(
			await request('POST', `/projects/${pid}/integrations`, {
				kind: 'snowflake',
				name: 'snow',
				config: { ...snowflakeConfig, auth: { method: 'oauth', token } },
			}),
			'integrations.project.create',
			201,
		);
		const fetch = vi.fn(async () => {
			throw new ResourceExhaustedError(
				`provider echoed Bearer ${token} ${encodeURIComponent(token)}`,
			);
		});
		const wired = requestWithProbe(fetch);
		const error = await expectError(
			await wired('POST', `/projects/${pid}/integrations/test`, {
				source: 'stored',
				id,
			}),
			429,
			'RESOURCE_EXHAUSTED',
		);
		expect(fetch).toHaveBeenCalledOnce();
		expect(error.message).not.toContain(token);
		expect(error.message).not.toContain(encodeURIComponent(token));
	});

	it.each(['project', 'org'] as const)(
		'rejects a stale %s draft before probing with a rotated credential',
		async (scope) => {
			const userId = uid(`probe-${scope}`);
			const fetch = snowflakeFetch();
			const wired = createTestApi({
				bucket,
				userId,
				deps: {
					...integrationsDeps(bucket, { probe: { fetch, connect: vi.fn() } }),
					policy: { superAdmins: [userId] },
				},
			}).request;
			const path =
				scope === 'org' ? '/org/integrations' : `/projects/${await createProject()}/integrations`;
			const created = await expectOk(
				await wired('POST', path, { kind: 'snowflake', name: 'prod', config: snowflakeConfig }),
				`integrations.${scope}.create`,
				201,
			);
			const draft = {
				...snowflakeDraft,
				id: created.id,
				config: {
					...snowflakeDraft.config,
					auth: { method: 'oauth', token: { $secret: { kind: 'managed', set: true } } },
				},
			};
			const headers = { 'if-match': JSON.stringify(created.updated_at) };
			await expectError(await wired('POST', `${path}/test`, draft), 412);
			await expectError(await wired('POST', `${path}/test`, draft, { 'if-match': '*' }), 412);
			expect(fetch).not.toHaveBeenCalled();
			await expectOk(await wired('POST', `${path}/test`, draft, headers));
			expect(fetch).toHaveBeenCalledTimes(3);
			await expectOk(
				await wired(
					'PATCH',
					`${path}/${created.id}`,
					{
						config: {
							...snowflakeConfig,
							account: 'new-account',
							auth: { method: 'oauth', token: 'rotated' },
						},
					},
					headers,
				),
			);
			await expectError(await wired('POST', `${path}/test`, draft, headers), 412);
			expect(fetch).toHaveBeenCalledTimes(3);
			await expectOk(await wired('POST', `${path}/test`, { ...draft, config: snowflakeConfig }));
			expect(fetch).toHaveBeenCalledTimes(4);
		},
	);

	it('forwards the request signal to a database connection test', async () => {
		const pid = await createProject();
		const testConnection = vi.fn(async () => ({ ok: true, details: 'reachable' }));
		const wired = createTestApi({
			bucket,
			userId: ACTOR,
			deps: integrationsDeps(bucket, {
				probe: {
					fetch: () => Promise.reject(new Error('no network in tests')),
					connect: () => Promise.reject(new Error('no network in tests')),
				},
				databaseTesters: { postgres: { provider: 'postgres', testConnection } },
			}),
		}).request;

		await expectOk(
			await wired('POST', `/projects/${pid}/integrations/test`, {
				source: 'draft',
				kind: 'postgres',
				config: PG_CONFIG,
			}),
		);
		expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({ provider: 'postgres' }), {
			signal: expect.any(AbortSignal),
		});
	});

	it('returns every SQL readiness blocker without echoing draft secrets', async () => {
		const pid = await createProject();
		const secret = 'preflight-secret-must-not-return';
		const response = await request('POST', `/projects/${pid}/integrations/query-readiness`, {
			kind: 'iceberg_rest',
			config: {
				uri: 'https://catalog.example.com/api',
				auth: { method: 'bearer_token', token: secret },
				headers: { 'X-Custom': 'value' },
				extra_properties: { 'rest.custom-option': 'true' },
				storage: { scheme: 'catalog' },
			},
		});
		const checks = await expectOk(response, 'integrations.project.query-readiness');

		expect(checks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: 'no-custom-headers',
					label: 'Remove custom headers',
					field: 'headers',
					ready: false,
				}),
				expect.objectContaining({
					id: 'no-extra-properties',
					label: 'Remove extra properties',
					field: 'extra_properties',
					ready: false,
				}),
			]),
		);
		expect(JSON.stringify(checks)).not.toContain(secret);
	});

	it('rejects invalid raw config before evaluating SQL readiness', async () => {
		const pid = await createProject();
		await expectError(
			await request('POST', `/projects/${pid}/integrations/query-readiness`, {
				kind: 'iceberg_rest',
				config: {
					uri: 'https://catalog.example.com/api',
					auth: { method: 'none' },
					access_delegation: 'none',
					storage: {
						scheme: 's3',
						endpoint: 'https://objects.example.com',
						anonymous: true,
						broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
					},
					rest: { unsupported_option: true },
				},
			}),
			422,
		);
	});

	it('still checks probe availability after validating the draft revision', async () => {
		const pid = await createProject();
		const created = await createPg(pid);
		await expectError(
			await request(
				'POST',
				`/projects/${pid}/integrations/test`,
				{
					source: 'draft',
					id: created.id,
					kind: 'postgres',
					config: {
						...PG_CONFIG,
						host: 'edited.internal',
						password: { $secret: { kind: 'managed', set: true } },
					},
				},
				{ 'if-match': JSON.stringify(created.updated_at) },
			),
			422,
		);
	});

	it.each([
		[
			'both stored and draft fields',
			{
				source: 'stored',
				id: 'intg-0000000000000000',
				kind: 'postgres',
				config: PG_CONFIG,
			},
		],
		['neither stored nor draft fields', {}],
		['an unknown discriminator', { source: 'unknown', kind: 'postgres', config: PG_CONFIG }],
		[
			'an extra draft field',
			{
				source: 'draft',
				kind: 'postgres',
				config: PG_CONFIG,
				unexpected: true,
			},
		],
		['an extra stored field', { source: 'stored', id: 'intg-0000000000000000', config: PG_CONFIG }],
	])('rejects integration test requests with %s', async (_label, body) => {
		const pid = await createProject();
		await expectError(await request('POST', `/projects/${pid}/integrations/test`, body), 422);
	});

	it('rate-limits connection tests per USER (429 after the budget)', async () => {
		const rateUser = uid('user_rate');
		const pid = await createProjectWithManagers(rateUser);
		const rateReq = createTestApi({
			bucket,
			userId: rateUser,
			deps: integrationsDeps(bucket),
		}).request;

		const probeOnce = () =>
			rateReq('POST', `/projects/${pid}/integrations/test`, {
				source: 'draft',
				kind: 'postgres',
				config: PG_CONFIG,
			});
		// Each attempt consumes budget even when the kind cannot be tested (422).
		for (let i = 0; i < 10; i++) {
			await expectError(await probeOnce(), 422);
		}
		await expectError(await probeOnce(), 429);
	});

	it('one user exhausting the probe budget does not throttle another user', async () => {
		const first = uid('user_rate_isolated_first');
		const second = uid('user_rate_isolated_second');
		const pid = await createProjectWithManagers(first, second);
		const firstReq = createTestApi({
			bucket,
			userId: first,
			deps: integrationsDeps(bucket),
		}).request;
		const secondReq = createTestApi({
			bucket,
			userId: second,
			deps: integrationsDeps(bucket),
		}).request;
		const body = { source: 'draft', kind: 'postgres', config: PG_CONFIG };

		for (let i = 0; i < 10; i++) {
			await expectError(await firstReq('POST', `/projects/${pid}/integrations/test`, body), 422);
		}
		await expectError(await firstReq('POST', `/projects/${pid}/integrations/test`, body), 429);
		await expectError(await secondReq('POST', `/projects/${pid}/integrations/test`, body), 422);
	});

	it('limits Snowflake requests per manager without starving another manager on the same probe', async () => {
		const first = uid('user_snowflake_first');
		const second = uid('user_snowflake_second');
		const pid = await createProjectWithManagers(first, second);

		const fetch = snowflakeFetch();
		const deps = integrationsDeps(bucket, { probe: { fetch, connect: vi.fn() } });
		const path = `/projects/${pid}/integrations/test`;
		const firstReq = createTestApi({ bucket, userId: first, deps }).request;
		const secondReq = createTestApi({ bucket, userId: second, deps }).request;
		const test = () => firstReq('POST', path, snowflakeDraft);
		for (let i = 0; i < 3; i++) {
			expect(await expectOk(await test(), 'integrations.project.test')).toMatchObject({ ok: true });
		}
		expect(fetch).toHaveBeenCalledTimes(9);
		await expectError(await test(), 429, 'RESOURCE_EXHAUSTED');
		await expectError(await test(), 429, 'RESOURCE_EXHAUSTED');
		expect(fetch).toHaveBeenCalledTimes(10);
		const other = await secondReq('POST', path, {
			source: 'draft',
			kind: 'huggingface',
			config: { token: 'other-token' },
		});
		expect(await expectOk(other, 'integrations.project.test')).toMatchObject({ ok: true });
		expect(fetch).toHaveBeenCalledTimes(11);
	});

	it('charges concurrent denied roles only for the account and role requests', async () => {
		const manager = uid('user_snowflake_denied');
		const fetch = snowflakeFetch();
		const client = requestWithProbe(fetch, manager);
		const pid = await createProjectWithManagers(manager);
		const test = () =>
			client('POST', `/projects/${pid}/integrations/test`, {
				...snowflakeDraft,
				config: { ...snowflakeDraft.config, role: 'denied' },
			});
		const results = await Promise.all(
			Array.from({ length: 5 }, async () => expectOk(await test(), 'integrations.project.test')),
		);
		for (const result of results) {
			expect(result).toMatchObject({
				ok: false,
				details: expect.stringContaining('HTTP 403'),
			});
		}
		await expectError(await test(), 429, 'RESOURCE_EXHAUSTED');
		expect(fetch).toHaveBeenCalledTimes(10);
		expect(fetch.mock.calls.some(([url]) => url.includes('startsWith='))).toBe(false);
	});

	it('charges stored org Snowflake requests to the same user budget as project drafts', async () => {
		const pid = await createProject();
		const userId = uid('user_snowflake_admin');
		const fetch = snowflakeFetch();
		const client = createTestApi({
			bucket,
			userId,
			deps: {
				...integrationsDeps(bucket, { probe: { fetch, connect: vi.fn() } }),
				policy: { superAdmins: [userId] },
			},
		}).request;
		const { id } = await expectOk(
			await client('POST', '/org/integrations', {
				kind: 'snowflake',
				name: 'snow',
				config: { ...snowflakeConfig, database: 'analytics' },
			}),
			'integrations.org.create',
			201,
		);
		const orgTest = () => client('POST', '/org/integrations/test', { source: 'stored', id });
		for (let i = 0; i < 4; i++) {
			expect(await expectOk(await orgTest(), 'integrations.org.test')).toMatchObject({ ok: true });
		}
		expect(fetch).toHaveBeenCalledTimes(8);
		const project = await client('POST', `/projects/${pid}/integrations/test`, {
			source: 'draft',
			kind: 'snowflake',
			config: snowflakeConfig,
		});
		expect(await expectOk(project, 'integrations.project.test')).toMatchObject({ ok: true });
		await expectError(await orgTest(), 429, 'RESOURCE_EXHAUSTED');
		expect(fetch).toHaveBeenCalledTimes(10);
	});

	it('forgets probe budgets once their window expires', async () => {
		const stale = uid('user_rate_stale');
		const active = uid('user_rate_active');
		const pid = await createProjectWithManagers(stale, active);
		const probe = (userId: UserId) =>
			createTestApi({ bucket, userId, deps: integrationsDeps(bucket) }).request(
				'POST',
				`/projects/${pid}/integrations/test`,
				{ source: 'draft', kind: 'postgres', config: PG_CONFIG },
			);

		// Only `Date` is faked: the request path still needs real timers.
		const base = Date.now();
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			vi.setSystemTime(base + 1_000);
			await expectError(await probe(stale), 422);
			vi.setSystemTime(base + 62_000);
			await expectError(await probe(active), 422);
			// Everyone from before the window is gone; only the live prober is held.
			expect(trackedTestBudgets()).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('Org integrations routes', () => {
	const ROOT = uid('user_root');
	let bucket: MemoryBucket;
	let deps: ReturnType<typeof integrationsDeps> & { policy: { superAdmins: string[] } };
	let asRoot: ReturnType<typeof createTestApi>['request'];
	let asUser: ReturnType<typeof createTestApi>['request'];
	let services: ReturnType<typeof createTestApi>['deps']['services'];

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		deps = { ...integrationsDeps(bucket), policy: { superAdmins: [ROOT] } };
		const rootApi = createTestApi({ bucket, userId: ROOT, deps });
		services = rootApi.deps.services;
		asRoot = rootApi.request;
		asUser = createTestApi({ bucket, userId: ACTOR, deps }).request;
	});

	async function createProject(name = 'P') {
		return expectOk(
			await asUser('POST', '/projects', { name, description: 'd' }),
			'projects.create',
			201,
		);
	}

	async function createOrgIntegration(
		kind: string,
		name: string,
		config: Record<string, unknown>,
		request = asRoot,
	) {
		return expectOk(
			await request('POST', '/org/integrations', { kind, name, config }),
			'integrations.org.create',
			201,
		);
	}

	function createOrgPg() {
		return createOrgIntegration('postgres', 'warehouse', PG_CONFIG);
	}

	function inheritedSettingsUrl(pid: string, iid: string) {
		return `/projects/${pid}/integrations/${iid}/inherited-settings`;
	}

	it('every org route requires super admin (403 for everyone else)', async () => {
		const iid = 'intg-0000000000000000';
		await expectError(await asUser('GET', '/org/integrations'), 403);
		await expectError(
			await asUser('POST', '/org/integrations', {
				kind: 'postgres',
				name: 'warehouse',
				config: PG_CONFIG,
			}),
			403,
		);
		await expectError(await asUser('GET', `/org/integrations/${iid}`), 403);
		await expectError(await asUser('PATCH', `/org/integrations/${iid}`, { enabled: false }), 403);
		await expectError(await asUser('DELETE', `/org/integrations/${iid}`), 403);
		await expectError(await asUser('GET', `/org/integrations/${iid}/versions`), 403);
		await expectError(
			await asUser('POST', '/org/integrations/test', {
				source: 'draft',
				kind: 'postgres',
				config: PG_CONFIG,
			}),
			403,
		);
		await expectError(
			await asUser('POST', '/org/integrations/query-readiness', {
				kind: 'iceberg_rest',
				config: {},
			}),
			403,
		);
	});

	it('super admin CRUD round-trip: redaction, versions, ETag/If-Match, audit events', async () => {
		const created = await createOrgPg();

		const entries = await expectOk(
			await asRoot('GET', '/org/integrations'),
			'integrations.org.list',
		);
		expect(entries.items).toEqual([
			expect.objectContaining({ id: created.id, name: 'warehouse', scope: 'org' }),
		]);

		const res = await asRoot('GET', `/org/integrations/${created.id}`);
		const etag = res.headers.get('ETag');
		expect(etag).toBeTruthy();
		const detail = await expectOk(res, 'integrations.org.get');
		expect(detail).toMatchObject({
			kind: 'postgres',
			scope: 'org',
			config: { host: 'db.internal', password: { $secret: { set: true } } },
		});
		expect(JSON.stringify(detail)).not.toContain('sup3r-secret');

		const updated = await expectOk(
			await asRoot(
				'PATCH',
				`/org/integrations/${created.id}`,
				{ config: { ...PG_CONFIG, host: 'db2.internal', password: { $secret: { set: true } } } },
				{ 'If-Match': etag! },
			),
			'integrations.org.update',
		);
		expect(updated.current_version).toBe(2);
		await expectError(
			await asRoot(
				'PATCH',
				`/org/integrations/${created.id}`,
				{ enabled: false },
				{ 'If-Match': etag! },
			),
			412,
		);
		// A stale delete must not erase the edit either.
		await expectError(
			await asRoot('DELETE', `/org/integrations/${created.id}`, undefined, { 'If-Match': etag! }),
			412,
		);

		const versions = await expectOk(
			await asRoot('GET', `/org/integrations/${created.id}/versions`),
			'integrations.org.versions',
		);
		expect(versions.items.map((v) => v.version)).toEqual([2, 1]);

		await expectOk(await asRoot('DELETE', `/org/integrations/${created.id}`));
		await expectError(await asRoot('GET', `/org/integrations/${created.id}`), 404);
		// The repeat is idempotent (200) but must not fabricate a second deletion.
		await expectOk(await asRoot('DELETE', `/org/integrations/${created.id}`));

		const events = await services.events.getEvents(new Date().toISOString().slice(0, 10));
		const names = events.map((e) => e.event);
		expect(names).toContain('integration.create');
		expect(names).toContain('integration.update');
		expect(names.filter((n) => n === 'integration.delete')).toHaveLength(1);
		expect(events.filter((event) => event.event.startsWith('integration.'))).toEqual(
			expect.arrayContaining([expect.objectContaining({ integration_scope: 'org' })]),
		);
		expect(JSON.stringify(events)).not.toContain('sup3r-secret');
	});

	it('checks active org skills and allows a disabled target to stay disabled', async () => {
		const config = { skills: [{ name: 'report', content: 'Original' }] };
		const target = await createOrgIntegration('agent_context', 'team', config);
		const path = `/org/integrations/${target.id}`;
		await expectOk(await asRoot('PATCH', path, { config: { instructions: 'Removed' } }));
		const restore = async () => {
			const source = `${path}/versions/1`;
			const comparison = await expectOk(await asRoot('GET', source), 'integrations.org.compare');
			return asRoot(
				'POST',
				`${source}/restore`,
				{ credentials: {}, confirm_impact: true },
				{ 'if-match': comparison.etag },
			);
		};
		await createOrgIntegration('agent_context', 'other', config);
		await expectError(await restore(), 422, 'VALIDATION_ERROR');
		await expectOk(await asRoot('PATCH', path, { enabled: false }));
		await expectOk(await restore());
		expect(await expectOk(await asRoot('GET', path))).toMatchObject({
			current_version: 3,
			enabled: false,
		});
	});

	it('rolls back a staged org restore when the actor loses org management', async () => {
		const { id } = await createOrgPg();
		const path = `/org/integrations/${id}`;
		await expectOk(await asRoot('PATCH', path, { config: { ...PG_CONFIG, database: 'current' } }));
		const target = `${path}/versions/1`;
		const { etag } = await expectOk(await asRoot('GET', target), 'integrations.org.compare');
		const staged = paths.orgIntegration(IntegrationId.parse(id)).version(3);
		afterVersionWrite(bucket, staged, () => {
			deps.policy.superAdmins.length = 0;
		});
		await expectError(
			await asRoot(
				'POST',
				`${target}/restore`,
				{ credentials: { password: 'keep' }, confirm_impact: true },
				{ 'if-match': etag },
			),
			403,
		);
		expect(await bucket.get(staged)).toBeNull();
		expect((await deps.orgIntegrations.get(IntegrationId.parse(id))).current_version).toBe(2);
	});

	it('requires org authority, impact confirmation and a fresh credential for a changed host', async () => {
		const { id } = await createOrgPg();
		const base = `/org/integrations/${id}`;
		await expectOk(
			await asRoot('PATCH', base, { config: { ...PG_CONFIG, host: 'other.internal' } }),
		);
		const target = `${base}/versions/1`;
		const url = `${target}/restore`;
		const { id: pid } = await createProject();
		await expectError(await asRoot('GET', `/projects/${pid}/integrations/${id}/versions/1`), 404);
		await expectError(await asUser('GET', target), 403);
		const response = await asRoot('GET', target);
		const preview = await expectOk(response, 'integrations.org.compare');
		expect(preview.credentials[0].can_keep).toBe(false);
		expect(preview.etag).toBe(response.headers.get('etag'));
		const headers = { 'if-match': preview.etag };
		const credentials = { password: { value: 'fresh-password' } };
		await expectError(
			await asUser('POST', url, { credentials, confirm_impact: true }, headers),
			403,
		);
		await expectError(await asRoot('POST', url, { credentials }, headers), 422);
		await expectError(
			await asRoot(
				'POST',
				url,
				{ credentials: { password: 'keep' }, confirm_impact: true },
				headers,
			),
			422,
		);
		await expectOk(await asRoot('POST', url, { credentials, confirm_impact: true }, headers));
		const events = await services.events.getEvents(new Date().toISOString().slice(0, 10));
		expect(events.filter((e) => e.event === 'integration.restore')).toEqual([
			expect.objectContaining({
				integration_scope: 'org',
				restored_from_version: 1,
				current_version: 3,
			}),
		]);
		expect(JSON.stringify(events)).not.toContain('fresh-password');
	});

	it('restricts org skill history to org managers', async () => {
		const skills = [{ name: 'report', content: 'Report' }];
		const agent = await createOrgIntegration('agent_context', 'team', { skills });
		const path = `/org/integrations/${agent.id}/versions`;
		await expectError(await asUser('GET', path), 403);
		const page = await expectOk(await asRoot('GET', path), 'integrations.org.versions');
		expect(page.items[0].skill_index).toEqual([{ name: 'report', digest: expect.any(String) }]);
		expect(page.items[0]).not.toHaveProperty('skills');
		await expectError(await asUser('GET', `${path}/1`), 403);
	});

	it('exposes only active inherited agent settings to project managers', async () => {
		const { id: pid } = await createProject();
		const url = (iid: string) => inheritedSettingsUrl(pid, iid);
		const skills = [{ name: 'analytics', content: '# Analytics' }];
		const agent = await createOrgIntegration('agent_context', 'team', {
			instructions: 'Use polars.',
			skills,
			allow_skill_updates_from_chat: true,
			opencode_json: '{}',
			claude_settings_json: '{}',
		});
		await expectError(await asUser('GET', url('intg-0000000000000000')), 404);
		expect(
			await expectOk(await asUser('GET', url(agent.id)), 'integrations.project.inherited-settings'),
		).toEqual({ kind: 'agent_context', instructions: 'Use polars.', skills });
		const mcp = await createOrgIntegration('mcp_server', 'tools', {
			url: 'https://internal.example/mcp',
			bearer_token: 'private',
			allowed_tools: [{ name: 'search' }],
			send_user_identity: true,
		});
		expect(
			await expectOk(await asUser('GET', url(mcp.id)), 'integrations.project.inherited-settings'),
		).toEqual({
			kind: 'mcp_server',
			allowed_tools: [{ name: 'search' }],
			send_user_identity: true,
		});
		await expectError(await asUser('GET', url((await createOrgPg()).id)), 404);
		await expectOk(await asRoot('PATCH', `/org/integrations/${mcp.id}`, { enabled: false }));
		await expectError(await asUser('GET', url(mcp.id)), 404);
		const local = await expectOk(
			await asUser('POST', `/projects/${pid}/integrations`, {
				name: 'team',
				kind: 'agent_context',
				config: { instructions: 'Project override' },
			}),
			'integrations.project.create',
			201,
		);
		await expectError(await asUser('GET', url(agent.id)), 404);
		await expectError(await asUser('GET', url(local.id)), 404);
		await expectOk(
			await asUser('PATCH', `/projects/${pid}/integrations/${local.id}`, { enabled: false }),
		);
		await expectError(await asUser('GET', url(agent.id)), 404);
		await expectOk(await asUser('DELETE', `/projects/${pid}/integrations/${local.id}`));
		await expectOk(await asUser('GET', url(agent.id)));
		await expectOk(await asRoot('DELETE', `/org/integrations/${agent.id}`));
		await expectError(await asUser('GET', url(agent.id)), 404);
	});

	it('rejects a rename that would expose conflicting org skills without revealing hidden settings', async () => {
		const { id: pid } = await createProject();
		const path = `/projects/${pid}/integrations`;
		const org = await createOrgIntegration('agent_context', 'team', {
			instructions: 'Hidden instructions',
			skills: [{ name: 'report', content: 'Hidden body' }],
		});
		const local = await expectOk(
			await asUser('POST', path, {
				name: 'team',
				kind: 'agent_context',
				config: { skills: [{ name: 'report', content: 'Local' }] },
			}),
			'integrations.project.create',
			201,
		);
		const target = `${path}/${local.id}`;
		const headers = { 'if-match': `"${local.updated_at}"` };
		await expectError(await asUser('GET', inheritedSettingsUrl(pid, org.id)), 404);
		await expectError(
			await asUser('PATCH', target, { name: 'local' }, { 'if-match': '"stale"' }),
			412,
		);
		const error = await expectError(await asUser('PATCH', target, { name: 'local' }, headers), 422);
		expect(error.message).toBe('Renaming this integration would cause a skill name conflict.');
		await expectError(await asUser('GET', inheritedSettingsUrl(pid, org.id)), 404);
		expect(await expectOk(await asUser('GET', target))).toEqual(local);
		await expectOk(
			await asUser(
				'PATCH',
				target,
				{ name: 'local', config: { skills: [{ name: 'local-report', content: 'Local' }] } },
				headers,
			),
		);
		await expectOk(await asUser('GET', inheritedSettingsUrl(pid, org.id)));
	});

	it('checks the manager role on the requested project before reading inherited settings', async () => {
		const first = await createProject('First');
		const second = await createProject('Second');
		const member = uid('user_member');
		const request = createTestApi({ bucket, userId: member, deps }).request;
		const agent = await createOrgIntegration('agent_context', 'team', {});
		const url = (pid: string) => inheritedSettingsUrl(pid, agent.id);
		const read = vi.spyOn(deps.integrations, 'getInheritedAgentDetail');
		await expectOk(
			await asUser('POST', `/projects/${first.id}/members`, { user_id: member, role: 'manager' }),
			201,
		);
		await expectError(await request('GET', url(second.id)), 403);
		for (const role of ['viewer', 'editor']) {
			const user = uid(`user_${role}`);
			await expectOk(
				await asUser('POST', `/projects/${first.id}/members`, { user_id: user, role }),
				201,
			);
			await expectError(
				await createTestApi({ bucket, userId: user, deps }).request('GET', url(first.id)),
				403,
			);
		}
		expect(read).not.toHaveBeenCalled();
		expect(
			await expectOk(
				await request('GET', url(first.id)),
				'integrations.project.inherited-settings',
			),
		).toEqual({ kind: 'agent_context' });
	});

	it('omits external MCP credential references without resolving them', async () => {
		const resolve = vi.fn(async () => 'private');
		const withVault = {
			...deps,
			...integrationsDeps(bucket, {
				resolvers: [
					{
						backend: 'vault',
						title: 'Vault',
						locatorPlaceholder: 'path',
						locatorHelp: 'Secret path',
						resolve,
					},
				],
			}),
		};
		const root = createTestApi({ bucket, userId: ROOT, deps: withVault }).request;
		const user = createTestApi({ bucket, userId: ACTOR, deps: withVault }).request;
		const project = await createProject();
		const server = await createOrgIntegration(
			'mcp_server',
			'tools',
			{
				url: 'https://internal.example/mcp',
				bearer_token: {
					$secret: { kind: 'reference', backend: 'vault', locator: 'org/mcp#token' },
				},
			},
			root,
		);
		expect(
			await expectOk(
				await user('GET', inheritedSettingsUrl(project.id, server.id)),
				'integrations.project.inherited-settings',
			),
		).toEqual({ kind: 'mcp_server' });
		expect(resolve).not.toHaveBeenCalled();
	});

	it('project listings inherit org instances; a same-name project one marks them shadowed', async () => {
		await createOrgPg();
		const { id: pid } = await createProject();

		let page = await expectOk(
			await asUser('GET', `/projects/${pid}/integrations`),
			'integrations.project.list',
		);
		let entries = page.items;
		expect(entries).toEqual([expect.objectContaining({ name: 'warehouse', scope: 'org' })]);
		expect(entries[0]?.shadowed).toBeUndefined();

		await expectOk(
			await asUser('POST', `/projects/${pid}/integrations`, {
				kind: 'postgres',
				name: 'warehouse',
				config: PG_CONFIG,
			}),
			201,
		);
		page = await expectOk(
			await asUser('GET', `/projects/${pid}/integrations`),
			'integrations.project.list',
		);
		entries = page.items;
		expect(entries.map((e) => ({ scope: e.scope, shadowed: e.shadowed }))).toEqual([
			{ scope: 'project', shadowed: undefined },
			{ scope: 'org', shadowed: true },
		]);
		// The inherited entry is read-only through project routes.
		const orgId = entries[1].id;
		await expectError(await asUser('GET', `/projects/${pid}/integrations/${orgId}`), 404);
		await expectError(
			await asUser('PATCH', `/projects/${pid}/integrations/${orgId}`, { enabled: false }),
			404,
		);
		// A project-route delete of the org id is an idempotent no-op: 200, the org
		// instance survives, and no deletion enters the project's audit trail.
		await expectOk(await asUser('DELETE', `/projects/${pid}/integrations/${orgId}`));
		expect(await expectOk(await asRoot('GET', `/org/integrations/${orgId}`))).toMatchObject({
			name: 'warehouse',
		});
		const events = await expectOk(
			await asUser('GET', `/projects/${pid}/events`),
			'projects.audit.list',
		);
		expect(events.map((e) => e.event)).not.toContain('integration.delete');
	});

	it('404s (before the admin gate) when the deployment has integrations disabled', async () => {
		const bare = createTestApi({ bucket, userId: ROOT, deps: { policy: deps.policy } }).request;
		await expectError(await bare('GET', '/org/integrations'), 404);
		await expectError(
			await bare('POST', '/org/integrations', {
				kind: 'postgres',
				name: 'warehouse',
				config: PG_CONFIG,
			}),
			404,
		);
	});
});

describe('Integration copy route', () => {
	const ROOT = uid('user_import_root');
	const OUTSIDER = uid('user_import_outsider');
	const SOURCE_MANAGER = uid('user_import_source_manager');
	const MANAGER = uid('user_import_manager');
	let bucket: MemoryBucket;
	let deps: ReturnType<typeof integrationsDeps> & { policy: { superAdmins: string[] } };
	let asOwner: ReturnType<typeof createTestApi>['request'];
	let sourcePid: string;
	let targetPid: string;
	let sourceIid: string;

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		deps = { ...integrationsDeps(bucket), policy: { superAdmins: [ROOT] } };
		asOwner = createTestApi({ bucket, userId: ACTOR, deps }).request;
		const createProject = async (name: string) =>
			(
				await expectOk(
					await asOwner('POST', '/projects', { name, description: 'd' }),
					'projects.create',
					201,
				)
			).id;
		sourcePid = await createProject('source');
		targetPid = await createProject('target');
		sourceIid = (
			await expectOk(
				await asOwner('POST', `/projects/${sourcePid}/integrations`, {
					kind: 'postgres',
					name: 'prod',
					config: PG_CONFIG,
				}),
				'integrations.project.create',
				201,
			)
		).id;
	});

	const copyBody = (over: Record<string, unknown> = {}) => ({
		source_project_id: sourcePid,
		source_integration_id: sourceIid,
		...over,
	});

	it('manager of both projects copies the integration; secret fields stay redacted', async () => {
		for (const pid of [sourcePid, targetPid]) {
			await expectOk(
				await asOwner('POST', `/projects/${pid}/members`, {
					user_id: MANAGER,
					role: 'manager',
				}),
				201,
			);
		}
		const asManager = createTestApi({ bucket, userId: MANAGER, deps }).request;
		const detail = await expectOk(
			await asManager('POST', `/projects/${targetPid}/integrations/copy`, copyBody()),
			'integrations.project.copy',
			201,
		);
		expect(detail).toMatchObject({
			kind: 'postgres',
			name: 'prod',
			current_version: 1,
			config: { host: 'db.internal', password: { $secret: { set: true } } },
		});
		expect(detail.id).not.toBe(sourceIid);
		expect(JSON.stringify(detail)).not.toContain('sup3r-secret');

		const events = await expectOk(
			await asManager('GET', `/projects/${targetPid}/events`),
			'projects.audit.list',
		);
		const copied = events.find((e) => e.event === 'integration.copy');
		expect(copied).toMatchObject({
			source_project_id: sourcePid,
			source_integration_id: sourceIid,
		});
		expect(JSON.stringify(events)).not.toContain('sup3r-secret');
	});

	it.each(['source', 'destination', 'account'])(
		'rolls back staged credentials when %s access is lost during a copy',
		async (scope) => {
			for (const pid of [sourcePid, targetPid]) {
				await expectOk(
					await asOwner('POST', `/projects/${pid}/members`, { user_id: MANAGER, role: 'manager' }),
					201,
				);
			}
			const manager = createTestApi({ bucket, userId: MANAGER, deps });
			const target = ProjectId.parse(targetPid);
			const keys = paths.project(target);
			const put = bucket.put.bind(bucket);
			const writes = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				const result = await put(key, value, options);
				if (key === keys.integrationNameClaim('prod')) {
					writes.mockRestore();
					if (scope === 'account') {
						vi.spyOn(manager.deps.services.identities, 'isSuspended').mockResolvedValue(true);
					} else {
						const pid = scope === 'source' ? sourcePid : targetPid;
						await expectOk(
							await asOwner('PUT', `/projects/${pid}/members/${MANAGER}`, { role: 'editor' }),
						);
					}
				}
				return result;
			});

			await expectError(
				await manager.request('POST', `/projects/${targetPid}/integrations/copy`, copyBody()),
				403,
			);
			await expect(deps.integrations.list(target)).resolves.toEqual([]);
			const { objects } = await bucket.list({ prefix: keys.integrationsPrefix });
			expect(objects.some(({ key }) => key.includes('/versions/'))).toBe(false);
		},
	);

	it('keeps destination chat usable when copying a skill with an existing name', async () => {
		const source = ProjectId.parse(sourcePid);
		const target = ProjectId.parse(targetPid);
		const original = { name: 'report', content: 'Target instructions' };
		const from = await deps.integrations.create(
			source,
			{
				kind: 'agent_context',
				name: 'team',
				config: { skills: [{ name: 'report', content: 'Source instructions' }] },
			},
			ACTOR,
		);
		await deps.integrations.create(
			target,
			{ kind: 'agent_context', name: 'local', config: { skills: [original] } },
			ACTOR,
		);
		const response = await asOwner(
			'POST',
			`/projects/${targetPid}/integrations/copy`,
			copyBody({ source_integration_id: from.id }),
		);

		await expect(deps.integrations.resolveAgentContext(target)).resolves.toMatchObject({
			skills: [original],
		});
		await expectError(response, 422, 'VALIDATION_ERROR');
	});

	it('requires manager on BOTH projects — destination-only managers are refused', async () => {
		await expectOk(
			await asOwner('POST', `/projects/${targetPid}/members`, {
				user_id: OUTSIDER,
				role: 'manager',
			}),
			201,
		);
		// A manager of only the destination cannot even LEARN that the
		// source exists: an invisible source answers the same 404 as a missing one,
		// so the import route is not a project-id existence oracle.
		const asOutsider = createTestApi({ bucket, userId: OUTSIDER, deps }).request;
		await expectError(
			await asOutsider('POST', `/projects/${targetPid}/integrations/copy`, copyBody()),
			404,
		);

		// Editor on the source can see it but still cannot export it: 403.
		await expectOk(
			await asOwner('POST', `/projects/${sourcePid}/members`, {
				user_id: OUTSIDER,
				role: 'editor',
			}),
			201,
		);
		await expectError(
			await asOutsider('POST', `/projects/${targetPid}/integrations/copy`, copyBody()),
			403,
		);

		await expectOk(
			await asOwner('POST', `/projects/${sourcePid}/members`, {
				user_id: SOURCE_MANAGER,
				role: 'manager',
			}),
			201,
		);
		const asSourceManager = createTestApi({ bucket, userId: SOURCE_MANAGER, deps }).request;
		await expectError(
			await asSourceManager('POST', `/projects/${targetPid}/integrations/copy`, copyBody()),
			403,
		);

		// A super admin who is a member of neither project passes both gates.
		const asRoot = createTestApi({ bucket, userId: ROOT, deps }).request;
		await expectOk(
			await asRoot('POST', `/projects/${targetPid}/integrations/copy`, copyBody()),
			201,
		);
	});

	it('404s on unknown sources and 422s on a destination name conflict', async () => {
		await expectError(
			await asOwner(
				'POST',
				`/projects/${targetPid}/integrations/copy`,
				copyBody({ source_project_id: 'proj-0000000000000000' }),
			),
			404,
		);
		await expectError(
			await asOwner(
				'POST',
				`/projects/${targetPid}/integrations/copy`,
				copyBody({ source_integration_id: 'intg-0000000000000000' }),
			),
			404,
		);

		await expectOk(
			await asOwner('POST', `/projects/${targetPid}/integrations/copy`, copyBody()),
			201,
		);
		await expectError(
			await asOwner('POST', `/projects/${targetPid}/integrations/copy`, copyBody()),
			422,
		);
		const renamed = await expectOk(
			await asOwner(
				'POST',
				`/projects/${targetPid}/integrations/copy`,
				copyBody({ name: 'prod-copy' }),
			),
			'integrations.project.copy',
			201,
		);
		expect(renamed.name).toBe('prod-copy');
	});
});
