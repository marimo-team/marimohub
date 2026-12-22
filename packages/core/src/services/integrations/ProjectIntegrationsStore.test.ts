import { BUCKET_SCAN_CONCURRENCY } from '../../constants';
import { loseNextPutResponse } from '../../testing/loseNextPutResponse';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
	BadRequestError,
	ForbiddenError,
	NotFoundError,
	PreconditionFailedError,
	ResourceExhaustedError,
	UnavailableError,
	ValidationError,
} from '../../errors';
import { createIntegrationId, createProjectId, createSessionId } from '../../ids';
import type { ProjectId, SessionId } from '../../ids';
import { paths } from '../../paths';
import { IntegrationVersionRecordSchema, StoredObjectError } from '../../schema';
import type { Bucket, BucketListOptions } from '../../ports/bucket';
import { ObjectBrowseError } from '../../ports/objectBrowser';
import type { ObjectBrowseContext, ObjectBrowser } from '../../ports/objectBrowser';
import { SecretResolutionError } from '../../ports/secrets';
import type { SecretResolutionContext, SecretResolver } from '../../ports/secrets';
import { createSlidingWindowBudget } from '../../rateLimit';
import { ACTOR, MemoryBucket } from '../../testing';
import { AesGcmSecretCodec } from '../secrets/AesGcmSecretCodec';
import { INTEGRATIONS_DIR, INTEGRATIONS_DIR_ENV } from './bundle';
import { defaultRegistry } from './kinds';
import {
	MAX_INTEGRATIONS_PER_SCOPE,
	OrgIntegrationsStore,
	ProjectIntegrationsStore,
} from './ProjectIntegrationsStore';
import { IntegrationRegistry } from './registry';
import { defineIntegration, envSegment } from './sdk';
import { zSecret } from './secretFields';
import { DataPreviewService } from './data-preview/DataPreviewService';
import { DataQueryService } from './data-query';

const codec = new AesGcmSecretCodec({ kek: 'sFjp5R6eWYvc9SGtfeYEsQQlMKB8MfP4FdFAD7JAjsw=' });

/** Test kind with a secret field and deterministic env/file output. */
const echoKind = defineIntegration({
	kind: 'echo',
	title: 'Echo',
	description: 'test kind',
	category: 'other',
	brand: { color: '#000000' },
	schemaVersion: 1,
	configSchema: z.object({
		greeting: z.string().default('hi'),
		token: zSecret(),
	}),
	render({ config, instanceName }) {
		const seg = envSegment(instanceName);
		return {
			env: { [`ECHO_${seg}_GREETING`]: config.greeting, [`ECHO_${seg}_TOKEN`]: config.token },
			files: [{ path: `echo/${instanceName}.txt`, content: config.greeting }],
			manifestExtra: { greeting: config.greeting },
		};
	},
	async testConnection(config) {
		return { ok: config.token === 'valid', details: `greeting=${config.greeting}` };
	},
});

const stubProbe = {
	fetch: () => Promise.reject(new Error('no network in tests')),
	connect: () => Promise.reject(new Error('no network in tests')),
};

function makeStore(bucket: MemoryBucket, withCodec = true, resolvers: SecretResolver[] = []) {
	const registry = new IntegrationRegistry();
	registry.register(echoKind);
	return new ProjectIntegrationsStore({
		bucket,
		registry,
		codec: withCodec ? codec : undefined,
		resolvers,
		probe: stubProbe,
	});
}

const vaultResolver: SecretResolver = {
	backend: 'vault',
	title: 'Vault',
	locatorPlaceholder: 'path/to/secret',
	locatorHelp: 'Use a Vault secret path.',
	resolve: async ({ locator }) => `resolved:${locator}`,
};

function pagedDelimiterBucket(inner: Bucket, pageSize: number): Bucket {
	return {
		get: (key) => inner.get(key),
		head: (key) => inner.head(key),
		put: (key, value, options) => inner.put(key, value, options),
		delete: (key) => inner.delete(key),
		list(options: BucketListOptions = {}) {
			if (!options.delimiter) return inner.list(options);
			return inner.list({ ...options, limit: pageSize });
		},
	};
}

/** A strictly ticking clock, so consecutive writes never share an `updated_at`. */
function ticking(): () => string {
	let tick = 0;
	return () => new Date(1_700_000_000_000 + ++tick * 1000).toISOString();
}

const renderContext = (sessionId: SessionId) => ({
	workload: { kind: 'session' as const, id: sessionId },
	principal: { userId: ACTOR, email: 'user@example.com' },
});

describe('ProjectIntegrationsStore', () => {
	let bucket: MemoryBucket;
	let pid: ProjectId;

	beforeEach(() => {
		bucket = new MemoryBucket();
		pid = createProjectId();
	});

	it('creates an instance: defaults applied, secrets redacted, enabled by default', async () => {
		const store = makeStore(bucket);
		const detail = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 'sekret' } },
			ACTOR,
		);
		expect(detail).toMatchObject({
			kind: 'echo',
			name: 'prod',
			enabled: true,
			current_version: 1,
			config: { greeting: 'hi', token: { $secret: { set: true } } },
		});
		// Plaintext must never reach any bucket object.
		for (const object of (await bucket.list({})).objects) {
			const body = await bucket.get(object.key);
			expect(await body?.text(), object.key).not.toContain('sekret');
		}
	});

	it('rejects unknown kinds, invalid names, and duplicate names', async () => {
		const store = makeStore(bucket);
		await expect(store.create(pid, { kind: 'nope', name: 'a', config: {} }, ACTOR)).rejects.toThrow(
			ValidationError,
		);
		await expect(
			store.create(pid, { kind: 'echo', name: 'Bad Name', config: { token: 't' } }, ACTOR),
		).rejects.toThrow(/Invalid integration name/);
		await store.create(pid, { kind: 'echo', name: 'prod', config: { token: 't' } }, ACTOR);
		await expect(
			store.create(pid, { kind: 'echo', name: 'prod', config: { token: 't' } }, ACTOR),
		).rejects.toThrow(/already exists/);
	});

	it('keeps integrations listable when two creates compete for the last slot', async () => {
		const store = makeStore(bucket);
		const template = await store.create(
			pid,
			{ kind: 'echo', name: 'template', config: { token: 't' } },
			ACTOR,
		);
		const head = await (await bucket.get(paths.project(pid).integration(template.id).head))!
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		for (let index = 1; index < MAX_INTEGRATIONS_PER_SCOPE - 1; index++) {
			const id = createIntegrationId();
			await bucket.put(
				paths.project(pid).integration(id).head,
				JSON.stringify({ ...head, id, name: `item-${index}` }),
			);
		}

		const results = await Promise.allSettled(
			['first', 'second'].map((name) =>
				makeStore(bucket).create(pid, { kind: 'echo', name, config: { token: 't' } }, ACTOR),
			),
		);
		expect.soft(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		await expect(store.list(pid)).resolves.toHaveLength(MAX_INTEGRATIONS_PER_SCOPE);
	});

	it('does not admit a second copy while the first copy of a skill is publishing', async () => {
		const replica = () =>
			new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		const source = createProjectId();
		const skills = [{ name: 'report', content: 'Instructions' }];
		const from = await replica().create(
			source,
			{ kind: 'agent_context', name: 'team', config: { skills } },
			ACTOR,
		);
		const paused = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const original = bucket.put.bind(bucket);
		const writes = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key.endsWith('/integration.json') && options?.onlyIfEtagMatches) {
				writes.mockRestore();
				paused.resolve();
				await resume.promise;
			}
			return original(key, value, options);
		});
		const copy = (name: string) => replica().copy(source, from.id, pid, { name }, ACTOR);
		const first = copy('first');
		await paused.promise;
		try {
			await expect(copy('second')).rejects.toThrow(/skill name conflict/);
		} finally {
			resume.resolve();
			await first;
		}
		await expect(replica().resolveAgentContext(pid)).resolves.toMatchObject({ skills });
	});

	it('rechecks published skills when an edit wins the admissions CAS before a create', async () => {
		const replica = () =>
			new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		const local = await replica().create(
			pid,
			{ kind: 'agent_context', name: 'local', config: {} },
			ACTOR,
		);
		const config = { skills: [{ name: 'report', content: 'Instructions' }] };
		const original = bucket.put.bind(bucket);
		const writes = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key === paths.project(pid).integrationAdmissions) {
				writes.mockRestore();
				await replica().update(pid, local.id, { config }, ACTOR);
			}
			return original(key, value, options);
		});
		await expect(
			replica().create(pid, { kind: 'agent_context', name: 'new', config }, ACTOR),
		).rejects.toThrow(/skill name conflict/);
		await expect(replica().resolveAgentContext(pid)).resolves.toMatchObject(config);
	});

	it.each(['copy', 'edit', 'enable'] as const)(
		'fences competing skill changes while waiting to publish a skill change (%s)',
		async (first) => {
			const replica = () =>
				new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
			const source = createProjectId();
			const config = { skills: [{ name: 'report', content: 'Instructions' }] };
			const from = await replica().create(
				source,
				{ kind: 'agent_context', name: 'team', config },
				ACTOR,
			);
			const local = await replica().create(
				pid,
				{
					kind: 'agent_context',
					name: 'local',
					config: first === 'enable' ? config : {},
				},
				ACTOR,
			);
			if (first === 'enable') await replica().update(pid, local.id, { enabled: false }, ACTOR);
			const paused = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const pause = async () => {
				paused.resolve();
				await resume.promise;
			};
			const copy = (beforePublish?: () => Promise<void>) =>
				replica().copy(source, from.id, pid, {}, ACTOR, beforePublish);
			const edit = (beforePublish?: () => Promise<void>) =>
				replica().update(
					pid,
					local.id,
					first === 'enable' ? { enabled: true } : { config },
					ACTOR,
					undefined,
					beforePublish ? { beforePublish } : undefined,
				);
			const pending = first === 'copy' ? copy(pause) : edit(pause);
			await paused.promise;
			try {
				await expect(first === 'copy' ? edit() : copy()).rejects.toThrow(/skill name conflict/);
			} finally {
				resume.resolve();
				await pending;
			}
			await expect(replica().resolveAgentContext(pid)).resolves.toMatchObject(config);
		},
	);

	it('fences an expired edit before a copy can reuse the skill name', async () => {
		let now = Date.now();
		const replica = () =>
			new ProjectIntegrationsStore({
				bucket,
				registry: defaultRegistry(),
				codec,
				now: () => new Date(now).toISOString(),
			});
		const source = createProjectId();
		const config = { skills: [{ name: 'report', content: 'Instructions' }] };
		const from = await replica().create(
			source,
			{ kind: 'agent_context', name: 'team', config },
			ACTOR,
		);
		const local = await replica().create(
			pid,
			{ kind: 'agent_context', name: 'local', config: {} },
			ACTOR,
		);
		const paused = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const late = replica().update(pid, local.id, { config }, ACTOR, undefined, {
			async beforePublish() {
				paused.resolve();
				await resume.promise;
			},
		});
		await paused.promise;
		try {
			now += 120_000;
			await replica().copy(source, from.id, pid, {}, ACTOR);
		} finally {
			resume.resolve();
		}
		await expect(late).rejects.toThrow(/skill name conflict/);
		await expect(replica().resolveAgentContext(pid)).resolves.toMatchObject(config);
	});

	it.each(['stage', 'reservation', 'name claim'] as const)(
		'fences an expired %s before a paused creator resumes',
		async (step) => {
			const registry = new IntegrationRegistry();
			registry.register(echoKind);
			let now = Date.now();
			const replica = () =>
				new ProjectIntegrationsStore({
					bucket,
					registry,
					codec,
					now: () => new Date(now).toISOString(),
				});
			const paused = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const original = bucket.put.bind(bucket);
			const pauseAfter = {
				stage: '/integration.json',
				reservation: paths.project(pid).integrationAdmissions,
				'name claim': paths.project(pid).integrationNameClaim('abandoned'),
			}[step];
			const writes = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				const result = await original(key, value, options);
				if (key.endsWith(pauseAfter)) {
					writes.mockRestore();
					paused.resolve();
					await resume.promise;
				}
				return result;
			});
			const create = (name: string) =>
				replica().create(pid, { kind: 'echo', name, config: { token: 't' } }, ACTOR);
			const late = create('abandoned');
			await paused.promise;
			const oldVersion = (
				await bucket.list({ prefix: paths.project(pid).integrationsPrefix })
			).objects.find((object) => object.key.includes('/versions/'))!;
			now += 120_000;
			const winningName = step === 'name claim' ? 'abandoned' : 'winner';
			try {
				await create(winningName);
				expect(await bucket.head(oldVersion.key)).toBeNull();
			} finally {
				resume.resolve();
			}
			await expect(late).rejects.toThrow(PreconditionFailedError);
			expect((await replica().list(pid)).map((entry) => entry.name)).toEqual([winningName]);
		},
	);

	it('follows every delimiter page and enforces the per-scope bound', async () => {
		const createdAt = new Date(1_700_000_000_000).toISOString();
		for (let index = 0; index <= MAX_INTEGRATIONS_PER_SCOPE; index++) {
			const id = createIntegrationId();
			await bucket.put(
				paths.project(pid).integration(id).head,
				JSON.stringify({
					id,
					project_id: pid,
					kind: 'echo',
					name: `item-${index}`,
					enabled: true,
					current_version: 1,
					created_by: ACTOR,
					created_at: createdAt,
					updated_at: createdAt,
				}),
			);
		}
		const paged = new ProjectIntegrationsStore({
			bucket: pagedDelimiterBucket(bucket, 37),
			registry: defaultRegistry(),
			codec,
		});

		await expect(paged.list(pid)).rejects.toThrow(ResourceExhaustedError);
		await bucket.delete(
			(await bucket.list({ prefix: paths.project(pid).integrationsPrefix })).objects[0].key,
		);
		for (let index = 0; index < 3; index++) {
			const id = createIntegrationId();
			await bucket.put(
				paths.project(pid).integration(id).head,
				JSON.stringify({
					id,
					project_id: pid,
					kind: 'echo',
					name: `deleted-${index}`,
					enabled: true,
					current_version: 1,
					created_by: ACTOR,
					created_at: createdAt,
					updated_at: createdAt,
					deleted_at: createdAt,
				}),
			);
		}
		expect(await paged.list(pid)).toHaveLength(MAX_INTEGRATIONS_PER_SCOPE);
	});

	it('skips heads deleted after listing and committed tombstones', async () => {
		const store = makeStore(bucket);
		const deleted = await store.create(
			pid,
			{ kind: 'echo', name: 'deleted', config: { token: 't' } },
			ACTOR,
		);
		const tombstoned = await store.create(
			pid,
			{ kind: 'echo', name: 'tombstoned', config: { token: 't' } },
			ACTOR,
		);
		const kept = await store.create(
			pid,
			{ kind: 'echo', name: 'kept', config: { token: 't' } },
			ACTOR,
		);
		const deletedKey = paths.project(pid).integration(deleted.id).head;
		const tombstoneKey = paths.project(pid).integration(tombstoned.id).head;
		const tombstone = await (await bucket.get(tombstoneKey))!
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await bucket.put(
			tombstoneKey,
			JSON.stringify({ ...tombstone, deleted_at: new Date().toISOString() }),
		);
		let raced = false;
		const racing: Bucket = {
			get: async (key) => {
				if (key === deletedKey && !raced) {
					raced = true;
					await bucket.delete(key);
					return null;
				}
				return bucket.get(key);
			},
			head: (key) => bucket.head(key),
			put: (key, value, options) => bucket.put(key, value, options),
			delete: (key) => bucket.delete(key),
			list: (options) => bucket.list(options),
		};

		const listed = await new ProjectIntegrationsStore({
			bucket: racing,
			registry: defaultRegistry(),
			codec,
		}).list(pid);
		expect(listed.map((entry) => entry.id)).toEqual([kept.id]);
	});

	it('fails closed when a listed head is corrupt', async () => {
		const created = await makeStore(bucket).create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		const key = paths.project(pid).integration(created.id).head;
		const head = await (await bucket.get(key))!
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await bucket.put(key, JSON.stringify({ ...head, current_version: 0 }));

		await expect(makeStore(bucket).list(pid)).rejects.toThrow(
			'Stored data is temporarily unavailable',
		);
	});

	it('does not expose secret values thrown by an integration renderer', async () => {
		const leaked = 'renderer-secret';
		const registry = new IntegrationRegistry();
		registry.register(
			defineIntegration({
				kind: 'leaky',
				title: 'Leaky',
				description: 'test kind',
				category: 'other',
				brand: { color: '#000000' },
				schemaVersion: 1,
				configSchema: z.object({ token: zSecret() }),
				render({ config }) {
					throw new Error(`provider failed with ${config.token}`);
				},
			}),
		);
		const store = new ProjectIntegrationsStore({ bucket, registry, codec });
		await store.create(pid, { kind: 'leaky', name: 'prod', config: { token: leaked } }, ACTOR);

		let error: unknown;
		try {
			await store.resolveForSession(pid, renderContext(createSessionId()));
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(ValidationError);
		expect(String(error)).not.toContain(leaked);
	});

	it('update with config appends an immutable version and bumps the pointer', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 'one' } },
			ACTOR,
		);
		const updated = await store.update(
			pid,
			created.id,
			{ config: { greeting: 'hello', token: 'two' }, change_note: 'rotate' },
			ACTOR,
		);
		expect(updated.current_version).toBe(2);
		expect(updated.config.greeting).toBe('hello');
		expect(updated.change_note).toBe('rotate');

		const versions = await store.listVersions(pid, created.id);
		expect(versions.items.map((v) => v.version)).toEqual([2, 1]);

		// Appending version 2 must not rewrite version 1.
		const v1 = await bucket.get(paths.project(pid).integration(created.id).version(1));
		expect(v1).not.toBeNull();
	});

	it('never reauthorizes retired references and retains only current credentials', async () => {
		const authorize = vi.fn();
		const resolve = vi.fn(vaultResolver.resolve);
		const store = makeStore(bucket, true, [{ ...vaultResolver, authorize, resolve }]);
		const ref = (locator: string) => ({
			$secret: { kind: 'reference', backend: 'vault', locator },
		});
		const { id } = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: ref('retired') } },
			ACTOR,
		);
		await store.update(pid, id, { config: { token: ref('active') } }, ACTOR);
		authorize.mockClear();
		const missingBackend = makeStore(bucket);
		const missing = await missingBackend.compareVersion(pid, id, 1);
		expect(missing.credentials[0].can_keep).toBe(false);
		await expect(
			missingBackend.restoreVersion(pid, id, 1, { token: 'keep' }, ACTOR, missing.etag),
		).rejects.toThrow(ValidationError);
		const preview = await store.compareVersion(pid, id, 1);
		expect(JSON.stringify(preview)).not.toMatch(/vault|active|retired|locator|\$secret/);
		await expect(store.restoreVersion(pid, id, 1, {}, ACTOR, preview.etag)).rejects.toThrow(
			ValidationError,
		);
		const result = await store.restoreVersion(pid, id, 1, { token: 'keep' }, ACTOR, preview.etag);
		expect(result.config.token).toEqual(ref('active'));
		expect(authorize.mock.calls.map(([ref]) => ref.locator)).toEqual(['active']);
		expect(resolve).not.toHaveBeenCalled();
	});

	it('never matches a removed secret row to a different name at its index', async () => {
		const store = new ProjectIntegrationsStore({
			bucket,
			registry: defaultRegistry(),
			codec,
			resolvers: [vaultResolver],
		});
		const { id } = await store.create(
			pid,
			{
				kind: 'custom_env',
				name: 'vars',
				config: {
					secrets: [
						{
							name: 'OLD',
							value: { $secret: { kind: 'reference', backend: 'vault', locator: 'removed' } },
						},
					],
				},
			},
			ACTOR,
		);
		await store.update(
			pid,
			id,
			{ config: { secrets: [{ name: 'OTHER', value: 'current' }] } },
			ACTOR,
		);
		const preview = await store.compareVersion(pid, id, 1);
		expect(JSON.stringify(preview)).not.toContain('removed');
		expect(preview.credentials).toEqual([
			{ path: 'secrets[OLD].value', can_keep: false, can_clear: false, remove_only: false },
			{ path: 'secrets[OTHER].value', can_keep: false, can_clear: true, remove_only: true },
		]);
		await expect(
			store.restoreVersion(
				pid,
				id,
				1,
				{ 'secrets[OLD].value': 'keep', 'secrets[OTHER].value': 'clear' },
				ACTOR,
				preview.etag,
			),
		).rejects.toThrow(ValidationError);
	});

	it('keeps live credentials by name across a row removal and reorder', async () => {
		const store = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		const { id } = await store.create(
			pid,
			{
				kind: 'custom_env',
				name: 'vars',
				config: {
					vars: { REGION: 'west', MODE: 'reports' },
					secrets: [
						{ name: 'A', value: 'old-a' },
						{ name: 'B', value: 'old-b' },
					],
				},
			},
			ACTOR,
		);
		await store.update(
			pid,
			id,
			{
				config: {
					vars: { MODE: 'reports', REGION: 'west' },
					secrets: [
						{ name: 'B', value: 'live-b' },
						{ name: 'C', value: 'live-c' },
						{ name: 'A', value: 'live-a' },
					],
				},
			},
			ACTOR,
		);
		const preview = await store.compareVersion(pid, id, 1);
		await store.restoreVersion(
			pid,
			id,
			1,
			{ 'secrets[A].value': 'keep', 'secrets[B].value': 'keep', 'secrets[C].value': 'clear' },
			ACTOR,
			preview.etag,
		);
		const render = await store.resolveForSession(pid, renderContext(createSessionId()));
		expect(render?.vars).toMatchObject({ A: 'live-a', B: 'live-b' });
		expect(render?.vars).not.toHaveProperty('C');
	});

	it('rejects a foreign kind or missing source even after a comparison was cached', async () => {
		const store = new ProjectIntegrationsStore({
			bucket,
			registry: defaultRegistry(),
			codec,
			resolvers: [vaultResolver],
		});
		const config = {
			host: 'database.internal',
			database: 'a',
			username: 'service',
			password: { $secret: { kind: 'reference', backend: 'vault', locator: 'foreign/path' } },
		};
		const { id } = await store.create(pid, { kind: 'postgres', name: 'postgres', config }, ACTOR);
		const mysql = await store.create(pid, { kind: 'mysql', name: 'mysql', config }, ACTOR);
		await store.update(pid, id, { config: { ...config, password: 'active' } }, ACTOR);
		const preview = await store.compareVersion(pid, id, 1);
		const source = paths.project(pid).integration(id).version(1);
		const foreign = await bucket.get(paths.project(pid).integration(mysql.id).version(1));
		await bucket.put(source, await foreign!.text());
		await expect(store.compareVersion(pid, id, 1)).rejects.toThrow(/metadata does not match/);
		await expect(
			store.restoreVersion(pid, id, 1, { password: 'keep' }, ACTOR, preview.etag),
		).rejects.toThrow(ValidationError);
		await bucket.delete(source);
		await expect(
			store.restoreVersion(pid, id, 1, { password: 'keep' }, ACTOR, preview.etag),
		).rejects.toThrow(NotFoundError);
		expect((await store.get(pid, id)).current_version).toBe(2);
	});

	it('checks current reference policy again at restore without opening historical credentials', async () => {
		const authorize = vi.fn();
		const resolve = vi.fn(vaultResolver.resolve);
		const store = makeStore(bucket, true, [{ ...vaultResolver, authorize, resolve }]);
		const { id } = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 'historical' } },
			ACTOR,
		);
		await store.update(
			pid,
			id,
			{
				config: {
					token: { $secret: { kind: 'reference', backend: 'vault', locator: 'revoked-locator' } },
				},
			},
			ACTOR,
		);
		const preview = await store.compareVersion(pid, id, 1);
		authorize.mockImplementation(() => {
			throw new Error('revoked-locator');
		});
		await expect(
			store.restoreVersion(pid, id, 1, { token: 'keep' }, ACTOR, preview.etag),
		).rejects.toThrow('Secret reference is not allowed for this integration scope.');
		expect(resolve).not.toHaveBeenCalled();
		expect((await store.listVersions(pid, id)).items.map((item) => item.version)).toEqual([2, 1]);
	});

	it('requires a replacement when plain environment variables redirect a retained key', async () => {
		const store = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		const config = (host: string, value: string) => ({
			vars: { WANDB_BASE_URL: `https://${host}.example` },
			secrets: [{ name: 'WANDB_API_KEY', value }],
		});
		const { id } = await store.create(
			pid,
			{ kind: 'custom_env', name: 'vars', config: config('old', 'retired') },
			ACTOR,
		);
		await store.update(pid, id, { config: config('current', 'rotated') }, ACTOR);
		const preview = await store.compareVersion(pid, id, 1);
		const path = 'secrets[WANDB_API_KEY].value';
		expect(preview.credentials).toMatchObject([{ path, can_keep: false }]);
		await expect(
			store.restoreVersion(pid, id, 1, { [path]: 'keep' }, ACTOR, preview.etag),
		).rejects.toThrow(ValidationError);
		await store.restoreVersion(pid, id, 1, { [path]: { value: 'new' } }, ACTOR, preview.etag);
		const render = await store.resolveForSession(pid, renderContext(createSessionId()));
		expect(render?.vars).toMatchObject({
			WANDB_BASE_URL: 'https://old.example',
			WANDB_API_KEY: 'new',
		});
	});

	it.each([
		{
			target: 'Hive metastore',
			selected: { uri: 'thrift://old:9083', kerberos: { enabled: true } },
			current: { uri: 'thrift://current:9083' },
		},
		{
			target: 'HDFS',
			selected: {
				uri: 'thrift://hive:9083',
				storage: { scheme: 'hdfs', host: 'old', kerberos_ticket: '/tmp/ticket' },
			},
			current: { uri: 'thrift://hive:9083', storage: { scheme: 'hdfs', host: 'current' } },
		},
	])('blocks reactivation of Kerberos for an old $target', async ({ selected, current }) => {
		const store = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		const { id } = await store.create(
			pid,
			{ kind: 'iceberg_hive', name: 'catalog', config: selected },
			ACTOR,
		);
		await store.update(pid, id, { config: current }, ACTOR);
		const preview = await store.compareVersion(pid, id, 1);
		expect(preview.requires_manual_auth).toBe(true);
		await expect(store.restoreVersion(pid, id, 1, {}, ACTOR, preview.etag)).rejects.toThrow(
			/runtime credentials/,
		);
		expect((await store.get(pid, id)).current_version).toBe(2);
	});

	it('allows restoring an HDFS host when neither side uses Kerberos', async () => {
		const store = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		const config = (host: string) => ({
			uri: 'thrift://hive:9083',
			storage: { scheme: 'hdfs', host },
		});
		const { id } = await store.create(
			pid,
			{ kind: 'iceberg_hive', name: 'catalog', config: config('old') },
			ACTOR,
		);
		await store.update(pid, id, { config: config('current') }, ACTOR);
		const preview = await store.compareVersion(pid, id, 1);
		expect(preview.requires_manual_auth).toBe(false);
		const restored = await store.restoreVersion(pid, id, 1, {}, ACTOR, preview.etag);
		expect(restored.config.storage).toMatchObject({ host: 'old' });
	});

	it('does not switch an explicit Google service account to application defaults on restore', async () => {
		const store = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		const config = (value: string) => ({
			uri: 'https://catalog.example',
			auth: { method: 'google', credentials_json: value },
		});
		const { id } = await store.create(
			pid,
			{ kind: 'iceberg_rest', name: 'catalog', config: config('retired') },
			ACTOR,
		);
		await store.update(pid, id, { config: config('current') }, ACTOR);
		const preview = await store.compareVersion(pid, id, 1);
		const path = 'auth.credentials_json';
		expect(preview.credentials).toMatchObject([{ path, can_keep: true, can_clear: false }]);
		await expect(
			store.restoreVersion(pid, id, 1, { [path]: 'clear' }, ACTOR, preview.etag),
		).rejects.toThrow(ValidationError);
		expect((await store.get(pid, id)).current_version).toBe(2);
		await store.restoreVersion(pid, id, 1, { [path]: 'keep' }, ACTOR, preview.etag);
		const render = await store.resolveForSession(pid, renderContext(createSessionId()));
		expect(
			render?.files.find((file) => file.path.endsWith('-google-service-account.json'))?.content,
		).toBe('current');
	});

	it('blocks a historical Google configuration that omitted the service account', async () => {
		const store = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		const config = { uri: 'https://catalog.example', auth: { method: 'google' } };
		const { id } = await store.create(
			pid,
			{ kind: 'iceberg_rest', name: 'catalog', config },
			ACTOR,
		);
		await store.update(
			pid,
			id,
			{ config: { ...config, auth: { ...config.auth, credentials_json: 'current' } } },
			ACTOR,
		);
		const preview = await store.compareVersion(pid, id, 1);
		expect(preview.requires_manual_auth).toBe(true);
		await expect(
			store.restoreVersion(pid, id, 1, { 'auth.credentials_json': 'clear' }, ACTOR, preview.etag),
		).rejects.toThrow(/runtime credentials/);
	});

	it.each(['shared name', 'existing names'])(
		'guards concurrent skill restores across stores with %s',
		async (scenario) => {
			const options = { bucket, registry: defaultRegistry(), codec };
			const writers = [];
			const blocked = scenario === 'shared name';
			const names = ['analytics', 'reports'];
			for (const name of names) {
				const store = new ProjectIntegrationsStore(options);
				const original = blocked ? 'shared' : name;
				const config = { skills: [{ name: original, content: 'Earlier' }] };
				const { id } = await store.create(pid, { kind: 'agent_context', name, config }, ACTOR);
				const skills = [{ name, content: 'Current' }];
				if (!blocked) skills.push({ name: `extra-${name}`, content: 'Removed by restore' });
				await store.update(pid, id, { config: { skills } }, ACTOR);
				const { etag } = await store.compareVersion(pid, id, 1);
				writers.push({ store, id, etag });
			}
			const barrier = Promise.withResolvers<void>();
			let arrivals = 0;
			const beforePublish = async () => {
				if (++arrivals === writers.length) barrier.resolve();
				await barrier.promise;
			};
			const results = await Promise.allSettled(
				writers.map(({ store, id, etag }) =>
					store
						.restoreVersion(pid, id, 1, {}, ACTOR, etag, { beforePublish })
						.finally(() => barrier.resolve()),
				),
			);
			for (const result of results) {
				if (blocked)
					expect(result).toMatchObject({ status: 'rejected', reason: expect.any(ValidationError) });
				else expect(result).toMatchObject({ status: 'fulfilled', value: { current_version: 3 } });
			}
			expect(arrivals).toBe(blocked ? 0 : 2);
			const { skills } = await writers[0].store.resolveAgentContext(pid);
			expect(skills.map((skill) => [skill.name, skill.content])).toEqual(
				names.map((name) => [name, blocked ? 'Current' : 'Earlier']),
			);
		},
	);

	it('does not offer to clear an Iceberg REST key paired with a certificate', async () => {
		const store = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		const config = { uri: 'https://catalog.example', auth: { method: 'none' } };
		const tls = { client_certificate: 'public', client_key: 'retired' };
		const { id } = await store.create(
			pid,
			{ kind: 'iceberg_rest', name: 'catalog', config: { ...config, tls } },
			ACTOR,
		);
		await store.update(pid, id, { config }, ACTOR);
		const preview = await store.compareVersion(pid, id, 1);
		expect(preview.credentials).toMatchObject([
			{ path: 'tls.client_key', can_clear: false, can_keep: false },
		]);
		await expect(
			store.restoreVersion(pid, id, 1, { 'tls.client_key': 'clear' }, ACTOR, preview.etag),
		).rejects.toThrow(ValidationError);
		const restored = await store.restoreVersion(
			pid,
			id,
			1,
			{ 'tls.client_key': { value: 'issued' } },
			ACTOR,
			preview.etag,
		);
		expect(restored.config.tls).toMatchObject({ client_certificate: 'public' });
	});

	it('never restores ambient authentication onto a different S3 endpoint', async () => {
		const store = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		const { id } = await store.create(
			pid,
			{
				kind: 's3',
				name: 'source',
				config: { endpoint_url: 'https://old.example.com', auth: { method: 'ambient' } },
			},
			ACTOR,
		);
		await store.update(
			pid,
			id,
			{ config: { endpoint_url: 'https://current.example.com', auth: { method: 'anonymous' } } },
			ACTOR,
		);
		const preview = await store.compareVersion(pid, id, 1);
		expect(preview.requires_manual_auth).toBe(true);
		await expect(store.restoreVersion(pid, id, 1, {}, ACTOR, preview.etag)).rejects.toThrow(
			/runtime credentials/,
		);
		expect((await store.get(pid, id)).config.auth).toEqual({ method: 'anonymous' });
	});

	it('permits explicitly clearing an optional retired reference without its backend', async () => {
		const store = new ProjectIntegrationsStore({
			bucket,
			registry: defaultRegistry(),
			codec,
			resolvers: [vaultResolver],
		});
		const url = 'https://example.com/mcp';
		const { id } = await store.create(
			pid,
			{
				kind: 'mcp_server',
				name: 'tools',
				config: {
					url,
					bearer_token: {
						$secret: { kind: 'reference', backend: 'vault', locator: 'retired/locator' },
					},
				},
			},
			ACTOR,
		);
		await store.update(pid, id, { config: { url } }, ACTOR);
		const withoutBackend = new ProjectIntegrationsStore({
			bucket,
			registry: defaultRegistry(),
			codec,
		});
		const preview = await withoutBackend.compareVersion(pid, id, 1);
		expect(preview.credentials).toEqual([
			{ path: 'bearer_token', can_keep: false, can_clear: true, remove_only: false },
		]);
		expect(JSON.stringify(preview)).not.toMatch(/vault|retired|locator/);
		await expect(
			withoutBackend.restoreVersion(pid, id, 1, { bearer_token: 'keep' }, ACTOR, preview.etag),
		).rejects.toThrow(ValidationError);
		expect(
			(
				await withoutBackend.restoreVersion(
					pid,
					id,
					1,
					{ bearer_token: 'clear' },
					ACTOR,
					preview.etag,
				)
			).config,
		).toEqual({ url });
	});

	it('keeps a staged edit out of revision comparisons when a later edit publishes first', async () => {
		const store = makeStore(bucket);
		const other = makeStore(bucket);
		const { id, updated_at } = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 'first' } },
			ACTOR,
		);
		const staged = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const saving = store.update(
			pid,
			id,
			{ config: { greeting: 'unpublished', token: 'second' } },
			ACTOR,
			updated_at,
			{
				beforePublish: async () => {
					staged.resolve();
					await release.promise;
					throw new ForbiddenError();
				},
			},
		);
		await staged.promise;
		try {
			const winner = await other.update(pid, id, { config: { token: 'third' } }, ACTOR);
			expect(winner.current_version).toBe(3);
			const history = await other.listVersions(pid, id);
			expect(history.items.map((item) => item.version)).toEqual([3, 1]);
			await expect(other.compareVersion(pid, id, 2)).rejects.toThrow(NotFoundError);
		} finally {
			release.resolve();
			await expect(saving).rejects.toThrow(ForbiddenError);
		}
	});

	it('fences a concurrent save after restore appends but before publishing', async () => {
		const store = makeStore(bucket);
		const { id } = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 'retired' } },
			ACTOR,
		);
		await store.update(pid, id, { config: { token: 'rotated' } }, ACTOR);
		const preview = await store.compareVersion(pid, id, 1);
		const key = paths.project(pid).integration(id).version(3);
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementation(async (k, v, options) => {
			const result = await put(k, v, options);
			if (k === key)
				await store.update(pid, id, { config: { token: 'winner' } }, ACTOR, preview.updated_at);
			return result;
		});
		await expect(
			store.restoreVersion(pid, id, 1, { token: 'keep' }, ACTOR, preview.etag),
		).rejects.toThrow(PreconditionFailedError);
		expect(await bucket.get(key)).toBeNull();
		expect(
			(await store.resolveForSession(pid, renderContext(createSessionId())))?.vars.ECHO_PROD_TOKEN,
		).toBe('winner');
	});

	it('merge-keep: an untouched { $secret: { set: true } } keeps the stored value', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 'keep-me' } },
			ACTOR,
		);
		await store.update(
			pid,
			created.id,
			{ config: { greeting: 'edited', token: { $secret: { set: true } } } },
			ACTOR,
		);
		const render = await store.resolveForSession(pid, renderContext(createSessionId()));
		expect(render?.vars.ECHO_PROD_TOKEN).toBe('keep-me');
		expect(render?.vars.ECHO_PROD_GREETING).toBe('edited');
	});

	it('matches retained JSON bundles by stable name after reordering rows', async () => {
		const store = new ProjectIntegrationsStore({
			bucket,
			registry: defaultRegistry(),
			codec,
			probe: stubProbe,
		});
		const created = await store.create(
			pid,
			{
				kind: 'custom_env',
				name: 'env',
				config: {
					secret_bundles: [
						{ name: 'A', prefix: 'A_', value: '{"TOKEN":"secret-a"}' },
						{ name: 'B', prefix: 'B_', value: '{"TOKEN":"secret-b"}' },
					],
				},
			},
			ACTOR,
		);
		await store.update(
			pid,
			created.id,
			{
				config: {
					secret_bundles: [
						{ name: 'B', prefix: 'B_', value: { $secret: { kind: 'managed', set: true } } },
						{ name: 'A', prefix: 'A_', value: { $secret: { kind: 'managed', set: true } } },
					],
				},
			},
			ACTOR,
		);

		const render = await store.resolveForSession(pid, renderContext(createSessionId()));
		expect(render?.vars).toMatchObject({ A_TOKEN: 'secret-a', B_TOKEN: 'secret-b' });
	});

	it('keeps the correct JSON bundle secret after deleting an earlier row', async () => {
		const store = new ProjectIntegrationsStore({
			bucket,
			registry: defaultRegistry(),
			codec,
			probe: stubProbe,
		});
		const created = await store.create(
			pid,
			{
				kind: 'custom_env',
				name: 'env',
				config: {
					secret_bundles: [
						{ name: 'A', prefix: 'A_', value: '{"TOKEN":"secret-a"}' },
						{ name: 'B', prefix: 'B_', value: '{"TOKEN":"secret-b"}' },
					],
				},
			},
			ACTOR,
		);
		await store.update(
			pid,
			created.id,
			{
				config: {
					secret_bundles: [
						{ name: 'B', prefix: 'B_', value: { $secret: { kind: 'managed', set: true } } },
					],
				},
			},
			ACTOR,
		);

		const render = await store.resolveForSession(pid, renderContext(createSessionId()));
		expect(render?.vars.B_TOKEN).toBe('secret-b');
		expect(render?.vars.A_TOKEN).toBeUndefined();
	});

	it('concurrent config updates land as distinct versions with the highest winning', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		await Promise.all([
			store.update(pid, created.id, { config: { greeting: 'a', token: 'ta' } }, ACTOR),
			store.update(pid, created.id, { config: { greeting: 'b', token: 'tb' } }, ACTOR),
		]);
		const detail = await store.get(pid, created.id);
		expect(detail.current_version).toBe(3);
		const versions = await store.listVersions(pid, created.id);
		expect(versions.items.map((v) => v.version)).toEqual([3, 2, 1]);
	});

	it.each([false, true])(
		'keeps the current config readable after losing the head update response (failed readback: %s)',
		async (failReadback) => {
			const store = makeStore(bucket);
			const created = await store.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 'old' } },
				ACTOR,
			);
			const head = paths.project(pid).integration(created.id).head;
			const put = bucket.put.bind(bucket);
			const writes = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				const result = await put(key, value, options);
				if (key === head) {
					writes.mockRestore();
					if (failReadback)
						vi.spyOn(bucket, 'get').mockRejectedValueOnce(new UnavailableError('read unavailable'));
					throw new UnavailableError('response lost after commit');
				}
				return result;
			});
			const update = store.update(
				pid,
				created.id,
				{ config: { token: 'new', greeting: 'new' } },
				ACTOR,
			);
			if (failReadback) await expect(update).rejects.toThrow(UnavailableError);
			else await expect(update).resolves.toMatchObject({ current_version: 2 });
			await expect(makeStore(bucket).get(pid, created.id)).resolves.toMatchObject({
				id: created.id,
				current_version: 2,
				config: { greeting: 'new' },
			});
		},
	);

	it.each(['name claim', 'publication'] as const)(
		'reconciles an unavailable create %s response',
		async (step) => {
			const put = bucket.put.bind(bucket);
			const writes = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				const result = await put(key, value, options);
				if (
					step === 'name claim'
						? key === paths.project(pid).integrationNameClaim('prod')
						: key.endsWith('/integration.json') && options?.onlyIfEtagMatches
				) {
					writes.mockRestore();
					throw new UnavailableError('response lost after commit');
				}
				return result;
			});
			const created = await makeStore(bucket).create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 'old' } },
				ACTOR,
			);
			await expect(makeStore(bucket).get(pid, created.id)).resolves.toMatchObject({
				current_version: 1,
			});
		},
	);

	it('create removes its version when writing the head fails', async () => {
		const increment = vi.fn();
		const failing: Bucket = {
			get: (key) => bucket.get(key),
			head: (key) => bucket.head(key),
			delete: (key) => bucket.delete(key),
			list: (options) => bucket.list(options),
			put: (key, value, options) => {
				if (key.endsWith('/integration.json')) {
					return Promise.reject(new Error('head write failed'));
				}
				return bucket.put(key, value, options);
			},
		};
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		const store = new ProjectIntegrationsStore({
			bucket: failing,
			registry,
			codec,
			probe: stubProbe,
			metrics: { increment, gauge: vi.fn() },
		});

		await expect(
			store.create(pid, { kind: 'echo', name: 'prod', config: { token: 't' } }, ACTOR),
		).rejects.toThrow(/head write failed/);
		expect((await bucket.list({ prefix: paths.project(pid).integrationsPrefix })).objects).toEqual(
			[],
		);
		expect(increment).toHaveBeenCalledWith('saga.integration_create.write_version_compensated');
	});

	it('prepares a rename and config update concurrently before writing', async () => {
		const base = makeStore(bucket);
		const created = await base.create(
			pid,
			{ kind: 'echo', name: 'before', config: { token: 't' } },
			ACTOR,
		);
		let releaseNameScan!: () => void;
		const nameScanGate = new Promise<void>((resolve) => {
			releaseNameScan = resolve;
		});
		let nameScanStarted!: () => void;
		const sawNameScan = new Promise<void>((resolve) => {
			nameScanStarted = resolve;
		});
		let versionReadStarted = false;
		const wrapped: Bucket = {
			get: (key) => {
				if (key.endsWith('/versions/000001.json')) versionReadStarted = true;
				return bucket.get(key);
			},
			head: (key) => bucket.head(key),
			delete: (key) => bucket.delete(key),
			list: async (options) => {
				if (options?.delimiter === '/' && options.prefix?.endsWith('/integrations/')) {
					nameScanStarted();
					await nameScanGate;
				}
				return bucket.list(options);
			},
			put: (key, value, options) => bucket.put(key, value, options),
		};
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		const store = new ProjectIntegrationsStore({ bucket: wrapped, registry, codec });

		const update = store.update(
			pid,
			created.id,
			{
				name: 'after',
				config: { greeting: 'updated', token: { $secret: { set: true } } },
			},
			ACTOR,
		);
		await sawNameScan;
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		const overlapped = versionReadStarted;
		releaseNameScan();
		await update;

		expect(overlapped).toBe(true);
	});

	it('toggle enabled without a config change appends no version', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		const updated = await store.update(pid, created.id, { enabled: false }, ACTOR);
		expect(updated.enabled).toBe(false);
		expect(updated.current_version).toBe(1);
	});

	it('delete removes head + versions and is idempotent', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		await store.update(pid, created.id, { config: { token: 't2' } }, ACTOR);
		// The repeat succeeds but reports that nothing was removed.
		await expect(store.delete(pid, created.id)).resolves.toBe(true);
		await expect(store.delete(pid, created.id)).resolves.toBe(false);
		await expect(store.get(pid, created.id)).rejects.toThrow(NotFoundError);
		expect(await store.list(pid)).toEqual([]);
	});

	it('deletes a malformed head and logs without its bytes', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		const integrationPaths = paths.project(pid).integration(created.id);
		await bucket.put(integrationPaths.head, '{"secret":"do-not-log"');
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});

		try {
			await expect(store.delete(pid, created.id)).resolves.toBe(true);
			expect(await bucket.list({ prefix: integrationPaths.base })).toMatchObject({ objects: [] });
			const line = log.mock.calls[0]?.[0] as string;
			expect(line).toContain('corrupt_integration_head_deleted');
			expect(line).not.toContain('do-not-log');
		} finally {
			log.mockRestore();
		}
	});

	it('resolveForSession renders enabled instances only; none → undefined', async () => {
		const store = makeStore(bucket);
		expect(await store.resolveForSession(pid, renderContext(createSessionId()))).toBeUndefined();

		const a = await store.create(pid, { kind: 'echo', name: 'aaa', config: { token: 'x' } }, ACTOR);
		await store.create(pid, { kind: 'echo', name: 'bbb', config: { token: 'y' } }, ACTOR);
		await store.update(pid, a.id, { enabled: false }, ACTOR);

		const sessionId = createSessionId();
		const render = await store.resolveForSession(pid, renderContext(sessionId));
		expect(render?.attachments).toEqual([
			{ id: expect.any(String), name: 'bbb', kind: 'echo', version: 1 },
		]);
		expect(render?.vars).toMatchObject({
			ECHO_BBB_TOKEN: 'y',
			[INTEGRATIONS_DIR_ENV]: INTEGRATIONS_DIR,
		});
		expect(render?.vars.ECHO_AAA_TOKEN).toBeUndefined();

		const manifest = render?.files.find((f) => f.path === `${INTEGRATIONS_DIR}/manifest.json`);
		expect(manifest).toBeDefined();
		expect(JSON.parse(manifest?.content ?? '')).toEqual({
			workload_kind: 'session',
			workload_id: sessionId,
			integrations: [{ name: 'bbb', kind: 'echo', version: 1, extra: { greeting: 'hi' } }],
		});
		expect(render?.files.some((f) => f.path === `${INTEGRATIONS_DIR}/echo/bbb.txt`)).toBe(true);
	});

	it('resolveForSession records only the packages selected by the config', async () => {
		const store = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		await store.create(
			pid,
			{
				kind: 'sqlserver',
				name: 'warehouse',
				config: {
					host: 'mssql.internal',
					database: 'analytics',
					username: 'reader',
					password: 'secret',
					driver: { name: 'pymssql' },
				},
			},
			ACTOR,
		);

		const render = await store.resolveForSession(pid, renderContext(createSessionId()));
		const manifest = render?.files.find(
			(file) => file.path === `${INTEGRATIONS_DIR}/manifest.json`,
		);
		expect(JSON.parse(manifest?.content ?? '')).toMatchObject({
			integrations: [{ requirements: ['sqlalchemy>=2', 'pymssql>=2.3'] }],
		});
	});

	it('without a codec, creating with a secret names the missing config', async () => {
		const store = makeStore(bucket, false);
		await expect(
			store.create(pid, { kind: 'echo', name: 'prod', config: { token: 't' } }, ACTOR),
		).rejects.toThrow(/MARIMOHUB_SECRETS_KEK/);
	});

	it('advertises configured secret sources and validates external backends on save', async () => {
		const store = makeStore(bucket, true, [vaultResolver]);
		expect(store.listKinds()[0].secret_sources).toEqual({
			inline: true,
			references: [
				{
					backend: 'vault',
					title: 'Vault',
					locator_placeholder: 'path/to/secret',
					locator_help: 'Use a Vault secret path.',
				},
			],
		});
		await expect(
			store.create(
				pid,
				{
					kind: 'echo',
					name: 'prod',
					config: {
						token: {
							$secret: { kind: 'reference', backend: 'missing', locator: 'hidden/path' },
						},
					},
				},
				ACTOR,
			),
		).rejects.toThrow(/Unknown secret backend "missing"/);
	});

	it('checks reference policy on save without fetching and keeps denials opaque', async () => {
		const authorize = vi.fn<() => void>(() => {
			throw new Error('sensitive provider details');
		});
		const resolve = vi.fn(vaultResolver.resolve);
		const store = makeStore(bucket, true, [{ ...vaultResolver, authorize, resolve }]);
		const ref = { kind: 'reference' as const, backend: 'vault', locator: 'hidden/path' };
		const input = { kind: 'echo', name: 'prod', config: { token: { $secret: ref } } };
		await expect(store.create(pid, input, ACTOR)).rejects.toThrow('not allowed');
		expect(authorize).toHaveBeenCalledWith(
			{ backend: 'vault', locator: 'hidden/path' },
			expect.objectContaining({ scope: 'project', projectId: pid }),
		);
		expect(resolve).not.toHaveBeenCalled();
		authorize.mockImplementation(() => {});
		await store.create(pid, input, ACTOR);
		expect(resolve).not.toHaveBeenCalled();
	});

	it('does not resolve or persist an unauthorized draft reference', async () => {
		const authorize = vi.fn(() => {
			throw new Error('private policy details');
		});
		const resolve = vi.fn(vaultResolver.resolve);
		const store = makeStore(bucket, true, [{ ...vaultResolver, authorize, resolve }]);
		await expect(
			store.test(pid, {
				source: 'draft',
				kind: 'echo',
				config: {
					token: { $secret: { kind: 'reference', backend: 'vault', locator: 'hidden/path' } },
				},
			}),
		).rejects.toThrow('Secret reference is not allowed');
		expect(authorize).toHaveBeenCalledWith(
			{ backend: 'vault', locator: 'hidden/path' },
			{ scope: 'project', projectId: pid },
		);
		expect(resolve).not.toHaveBeenCalled();
		expect(await store.list(pid)).toEqual([]);
	});

	it('preserves the previous integration when an updated reference is denied', async () => {
		const authorize = vi.fn<() => void>();
		const resolve = vi.fn(vaultResolver.resolve);
		const store = makeStore(bucket, true, [{ ...vaultResolver, authorize, resolve }]);
		const created = await store.create(
			pid,
			{
				kind: 'echo',
				name: 'prod',
				config: {
					token: { $secret: { kind: 'reference', backend: 'vault', locator: 'allowed' } },
				},
			},
			ACTOR,
		);
		const before = await store.get(pid, created.id);
		authorize.mockImplementation(() => {
			throw new Error('private policy details');
		});
		await expect(
			store.update(
				pid,
				created.id,
				{
					config: {
						token: { $secret: { kind: 'reference', backend: 'vault', locator: 'denied' } },
					},
				},
				ACTOR,
			),
		).rejects.toThrow('Secret reference is not allowed');
		expect(await store.get(pid, created.id)).toEqual(before);
		expect(resolve).not.toHaveBeenCalled();
	});

	it('resolves references only when testing or rendering and sanitizes failures', async () => {
		const locator = 'hidden/path#token';
		const providerMessage = 'provider response contained plaintext';
		const resolve = vi.fn(async () => {
			throw new Error(providerMessage);
		});
		const store = makeStore(bucket, true, [{ ...vaultResolver, resolve }]);
		const created = await store.create(
			pid,
			{
				kind: 'echo',
				name: 'prod',
				config: {
					token: { $secret: { kind: 'reference', backend: 'vault', locator } },
				},
			},
			ACTOR,
		);
		expect(resolve).not.toHaveBeenCalled();
		expect((await store.get(pid, created.id)).config.token).toEqual({
			$secret: { kind: 'reference', backend: 'vault', locator },
		});
		for (const operation of [
			() => store.test(pid, { source: 'stored' as const, id: created.id }),
			() => store.resolveForSession(pid, renderContext(createSessionId())),
		]) {
			let error: unknown;
			try {
				await operation();
			} catch (caught) {
				error = caught;
			}
			expect(String(error)).not.toContain(locator);
			expect(String(error)).not.toContain(providerMessage);
			expect(String(error)).toContain('backend "vault"');
			expect(error).toBeInstanceOf(UnavailableError);
		}
		expect(resolve).toHaveBeenCalledTimes(2);
	});

	it('reports an invalid secret reference as validation failure', async () => {
		const resolve = vi.fn(async () => {
			throw new SecretResolutionError('not_found', 'missing');
		});
		const store = makeStore(bucket, true, [{ ...vaultResolver, resolve }]);
		const created = await store.create(
			pid,
			{
				kind: 'echo',
				name: 'prod',
				config: {
					token: {
						$secret: { kind: 'reference', backend: 'vault', locator: 'missing' },
					},
				},
			},
			ACTOR,
		);
		await expect(store.test(pid, { source: 'stored', id: created.id })).rejects.toBeInstanceOf(
			ValidationError,
		);
	});

	it('resolves a stored reference before running its connection test', async () => {
		const resolve = vi.fn(async () => 'valid');
		const store = makeStore(bucket, true, [{ ...vaultResolver, resolve }]);
		const created = await store.create(
			pid,
			{
				kind: 'echo',
				name: 'prod',
				config: {
					greeting: 'stored',
					token: {
						$secret: { kind: 'reference', backend: 'vault', locator: 'hidden/path' },
					},
				},
			},
			ACTOR,
		);

		await expect(store.test(pid, { source: 'stored', id: created.id })).resolves.toEqual({
			ok: true,
			details: 'greeting=stored',
		});
		expect(resolve).toHaveBeenCalledWith(
			{ backend: 'vault', locator: 'hidden/path' },
			{ scope: 'project', projectId: pid, integrationId: created.id },
		);
	});

	it('shares one resolution context across every reference in one config open', async () => {
		const contexts: SecretResolutionContext[] = [];
		const resolver: SecretResolver = {
			...vaultResolver,
			resolve: async ({ locator }, context) => {
				contexts.push(context);
				return locator;
			},
		};
		const registry = new IntegrationRegistry();
		registry.register(
			defineIntegration({
				kind: 'pair',
				title: 'Pair',
				description: 'credential pair',
				category: 'other',
				brand: { color: '#000000' },
				schemaVersion: 1,
				configSchema: z.object({ first: zSecret(), second: zSecret() }),
				render: ({ config }) => ({ env: { FIRST: config.first, SECOND: config.second } }),
			}),
		);
		const store = new ProjectIntegrationsStore({
			bucket,
			registry,
			codec,
			resolvers: [resolver],
			probe: stubProbe,
		});
		const created = await store.create(
			pid,
			{
				kind: 'pair',
				name: 'pair',
				config: {
					first: { $secret: { kind: 'reference', backend: 'vault', locator: 'first' } },
					second: { $secret: { kind: 'reference', backend: 'vault', locator: 'second' } },
				},
			},
			ACTOR,
		);

		await store.resolveForSession(pid, renderContext(createSessionId()));
		expect(contexts).toHaveLength(2);
		expect(contexts[0]).toBe(contexts[1]);
		expect(contexts[0]).toEqual({
			operation: expect.any(Object),
			scope: 'project',
			projectId: pid,
			integrationId: created.id,
		});
	});

	it('passes project ownership without an integration id for a new draft', async () => {
		const resolve = vi.fn(async () => 'valid');
		const store = makeStore(bucket, true, [{ ...vaultResolver, resolve }]);
		await expect(
			store.test(pid, {
				source: 'draft',
				kind: 'echo',
				config: {
					token: { $secret: { kind: 'reference', backend: 'vault', locator: 'draft' } },
				},
			}),
		).resolves.toMatchObject({ ok: true });
		expect(resolve).toHaveBeenCalledWith(
			{ backend: 'vault', locator: 'draft' },
			{ scope: 'project', projectId: pid },
		);
	});

	it('test() runs the probe on unsaved config without persisting anything', async () => {
		const store = makeStore(bucket);
		const result = await store.test(pid, {
			source: 'draft',
			kind: 'echo',
			config: { greeting: 'yo', token: 'valid' },
		});
		expect(result).toEqual({ ok: true, details: 'greeting=yo' });
		expect(await store.list(pid)).toEqual([]);
		// Unsaved probes use the transient sealer and do not require a deployment codec.
		const codecless = makeStore(bucket, false);
		expect(
			(
				await codecless.test(pid, {
					source: 'draft',
					kind: 'echo',
					config: { token: 'nope' },
				})
			).ok,
		).toBe(false);
	});

	it('test({ id }) probes the stored config', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 'valid' } },
			ACTOR,
		);
		expect((await store.test(pid, { source: 'stored', id: created.id })).ok).toBe(true);
	});

	it('resolves retained secrets from the same head that satisfied the draft precondition', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { greeting: 'old', token: 'valid' } },
			ACTOR,
		);
		const draft = {
			source: 'draft' as const,
			id: created.id,
			kind: 'echo',
			config: { greeting: 'edited', token: { $secret: { kind: 'managed', set: true } } },
		};
		const options = { expectedVersion: created.updated_at };
		const read = bucket.get.bind(bucket);
		vi.spyOn(bucket, 'get').mockImplementationOnce(async (key) => {
			expect(key).toBe(paths.project(pid).integration(created.id).head);
			const snapshot = await read(key);
			await store.update(pid, created.id, { config: { token: 'rotated' } }, ACTOR);
			return snapshot;
		});
		await expect(store.test(pid, draft, undefined, options)).resolves.toEqual({
			ok: true,
			details: 'greeting=edited',
		});
		await expect(store.test(pid, draft, undefined, options)).rejects.toThrow(
			PreconditionFailedError,
		);
	});

	it('without a probe, testing is disabled and kinds report supports_test: false', async () => {
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		const store = new ProjectIntegrationsStore({ bucket, registry, codec });
		expect(store.listKinds().map((k) => k.supports_test)).toEqual([false]);
		await expect(
			store.test(pid, { source: 'draft', kind: 'echo', config: { token: 'valid' } }),
		).rejects.toThrow(/testing is not enabled/i);
	});

	describe('schema migration in every read path', () => {
		const migrating = defineIntegration({
			kind: 'echo',
			title: 'Echo',
			description: 'test kind',
			category: 'other',
			brand: { color: '#000000' },
			schemaVersion: 2,
			configSchema: z.object({ greeting2: z.string(), token: zSecret() }),
			render({ config, instanceName }) {
				const seg = envSegment(instanceName);
				return {
					env: { [`ECHO_${seg}_GREETING`]: config.greeting2, [`ECHO_${seg}_TOKEN`]: config.token },
				};
			},
			migrate(stored, fromVersion) {
				expect(fromVersion).toBe(1);
				const old = stored as { greeting: string; token: unknown };
				return { greeting2: `${old.greeting}!`, token: old.token };
			},
		});

		function v2store() {
			const upgraded = new IntegrationRegistry();
			upgraded.register(migrating);
			return new ProjectIntegrationsStore({ bucket, registry: upgraded, codec });
		}

		async function createV1() {
			return makeStore(bucket).create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 'keep-me' } },
				ACTOR,
			);
		}

		it('masks reference metadata before migration and binds review to the migrated settings', async () => {
			const { id } = await makeStore(bucket, true, [vaultResolver]).create(
				pid,
				{
					kind: 'echo',
					name: 'prod',
					config: {
						token: { $secret: { kind: 'reference', backend: 'vault', locator: 'retired-locator' } },
					},
				},
				ACTOR,
			);
			const store = v2store();
			await store.update(pid, id, { config: { greeting2: 'active', token: 'live' } }, ACTOR);
			const original = await store.compareVersion(pid, id, 1);
			const registry = new IntegrationRegistry();
			registry.register(
				defineIntegration({
					...migrating,
					migrate(stored) {
						const old = stored as { token: unknown };
						return { greeting2: JSON.stringify(old.token), token: old.token };
					},
				}),
			);
			const changed = new ProjectIntegrationsStore({ bucket, registry, codec });
			expect(JSON.stringify(await changed.compareVersion(pid, id, 1))).not.toMatch(
				/retired-locator|vault/,
			);
			await expect(
				changed.restoreVersion(
					pid,
					id,
					1,
					{ token: { value: 'replacement' } },
					ACTOR,
					original.etag,
				),
			).rejects.toThrow(PreconditionFailedError);
		});

		it('compares migrated settings and rejects history without a migration', async () => {
			const { id } = await createV1();
			const store = v2store();
			await store.update(pid, id, { config: { greeting2: 'later', token: 'rotated' } }, ACTOR);
			const preview = await store.compareVersion(pid, id, 1);
			expect(preview.selected).toEqual({ greeting2: 'hi!', token: null });
			const registry = new IntegrationRegistry();
			registry.register(defineIntegration({ ...migrating, migrate: undefined }));
			const broken = new ProjectIntegrationsStore({ bucket, registry, codec });
			await expect(broken.compareVersion(pid, id, 1)).rejects.toThrow(/incompatible/);
			await expect(
				broken.restoreVersion(pid, id, 1, { token: 'keep' }, ACTOR, preview.etag),
			).rejects.toThrow(/incompatible/);
			const restored = await store.restoreVersion(
				pid,
				id,
				1,
				{ token: { value: 'new' } },
				ACTOR,
				preview.etag,
			);
			expect(restored.config.greeting2).toBe('hi!');
			expect(
				(await store.resolveForSession(pid, renderContext(createSessionId())))?.vars
					.ECHO_PROD_TOKEN,
			).toBe('new');
		});

		it('render migrates through the chain, or fails loudly without one', async () => {
			await createV1();
			const render = await v2store().resolveForSession(pid, renderContext(createSessionId()));
			expect(render?.vars.ECHO_PROD_GREETING).toBe('hi!');

			const noMigrate = new IntegrationRegistry();
			noMigrate.register(defineIntegration({ ...migrating, migrate: undefined }));
			const broken = new ProjectIntegrationsStore({ bucket, registry: noMigrate, codec });
			await expect(broken.resolveForSession(pid, renderContext(createSessionId()))).rejects.toThrow(
				/no migration path/,
			);
		});

		it('get() returns the migrated shape with current-path redaction', async () => {
			const created = await createV1();
			const detail = await v2store().get(pid, created.id);
			expect(detail.config).toEqual({
				greeting2: 'hi!',
				token: { $secret: { kind: 'managed', set: true } },
			});
		});

		it('migrates legacy authenticated HTTP S3 configs before stored validation', async () => {
			const store = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
			const cases = [
				{
					kind: 's3',
					name: 'legacy-s3',
					fromVersion: 1,
					config: {
						endpoint_url: 'http://objects.example.com',
						allow_insecure_transport: true,
						path_style: true,
						auth: {
							method: 'static',
							access_key_id: 'access-key',
							secret_access_key: 'secret-key',
						},
					},
				},
				{
					kind: 'iceberg_rest',
					name: 'legacy-iceberg',
					fromVersion: 2,
					config: {
						uri: 'https://catalog.example.com',
						allow_insecure_transport: true,
						auth: { method: 'none' },
						access_delegation: 'none',
						storage: {
							scheme: 's3',
							endpoint: 'http://objects.example.com',
							credentials: {
								method: 'static',
								access_key_id: 'access-key',
								secret_access_key: 'secret-key',
							},
						},
					},
				},
			] as const;

			for (const legacy of cases) {
				const created = await store.create(
					pid,
					{ kind: legacy.kind, name: legacy.name, config: legacy.config },
					ACTOR,
				);
				const key = paths.project(pid).integration(created.id).version(1);
				const record = await (await bucket.get(key))!
					.json()
					.then(z.record(z.string(), z.unknown()).parse);
				const config = record.config as Record<string, unknown>;
				await bucket.put(
					key,
					JSON.stringify({
						...record,
						kind_schema_version: legacy.fromVersion,
						config: { ...config, allow_insecure_transport: false },
					}),
				);

				await expect(store.get(pid, created.id)).resolves.toMatchObject({
					config: { allow_insecure_transport: true },
				});
			}
		});

		it('merge-keep resolves against the migrated previous config', async () => {
			const created = await createV1();
			const store = v2store();
			await store.update(
				pid,
				created.id,
				{ config: { greeting2: 'edited', token: { $secret: { set: true } } } },
				ACTOR,
			);
			const render = await store.resolveForSession(pid, renderContext(createSessionId()));
			expect(render?.vars.ECHO_PROD_TOKEN).toBe('keep-me');
			expect(render?.vars.ECHO_PROD_GREETING).toBe('edited');
		});

		it('get rejects migration output that does not satisfy the current schema', async () => {
			const created = await createV1();
			const invalid = new IntegrationRegistry();
			invalid.register(
				defineIntegration({
					...migrating,
					migrate: () => ({ greeting2: 42, token: { $secret: { set: true } } }),
				}),
			);
			const store = new ProjectIntegrationsStore({ bucket, registry: invalid, codec });

			await expect(store.get(pid, created.id)).rejects.toThrow(ValidationError);
		});

		it('rejects a config written by a NEWER kind schema than this deployment knows', async () => {
			const created = await makeStore(bucket).create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 't' } },
				ACTOR,
			);
			const key = paths.project(pid).integration(created.id).version(1);
			const record = await (
				await bucket.get(key)
			)
				?.json()
				.then(z.record(z.string(), z.unknown()).parse);
			await bucket.put(key, JSON.stringify({ ...record, kind_schema_version: 99 }));

			const store = makeStore(bucket);
			await expect(store.get(pid, created.id)).rejects.toThrow(/newer than/);
			await expect(store.resolveForSession(pid, renderContext(createSessionId()))).rejects.toThrow(
				/newer than/,
			);
		});
	});

	describe('name uniqueness claims', () => {
		it('does not restore a duplicate name when another create races a rename rollback', async () => {
			const store = makeStore(bucket);
			const input = { kind: 'echo', name: 'prod', config: { token: 'old' } };
			const created = await store.create(pid, input, ACTOR);
			const nextVersion = paths.project(pid).integration(created.id).version(2);
			const put = bucket.put.bind(bucket);
			const writes = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (key !== nextVersion) return put(key, value, options);
				writes.mockRestore();
				await makeStore(bucket)
					.create(pid, input, ACTOR)
					.catch((error: unknown) => {
						expect(error).toBeInstanceOf(ValidationError);
					});
				throw new UnavailableError('version write failed');
			});

			await expect(
				store.update(pid, created.id, { name: 'stage', config: { token: 'new' } }, ACTOR),
			).rejects.toThrow('version write failed');
			const names = (await store.list(pid)).map((entry) => entry.name);
			expect(names).toEqual([...new Set(names)]);
		});

		it('keeps a combined rename and config edit atomic when the first head response is lost', async () => {
			const store = makeStore(bucket);
			const created = await store.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 'old' } },
				ACTOR,
			);
			const head = paths.project(pid).integration(created.id).head;
			const lost = loseNextPutResponse(bucket, head, new UnavailableError('rename response lost'));

			await store
				.update(pid, created.id, { name: 'stage', config: { token: 'new' } }, ACTOR)
				.catch((error: unknown) => {
					expect(error).toBe(lost);
				});
			const detail = await makeStore(bucket).get(pid, created.id);
			expect([
				['prod', 1],
				['stage', 2],
			]).toContainEqual([detail.name, detail.current_version]);
		});

		it('concurrent same-name creates: exactly one wins, the loser leaves no objects', async () => {
			const store = makeStore(bucket);
			const results = await Promise.allSettled([
				store.create(pid, { kind: 'echo', name: 'prod', config: { token: 'a' } }, ACTOR),
				store.create(pid, { kind: 'echo', name: 'prod', config: { token: 'b' } }, ACTOR),
			]);
			expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
			expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);

			expect(await store.list(pid)).toHaveLength(1);
			const heads = (await bucket.list({ prefix: `projects/${pid}/integrations/` })).objects.filter(
				(o) => o.key.endsWith('/integration.json'),
			);
			expect(heads).toHaveLength(1);
		});

		it.each(['request', 'body'] as const)(
			'keeps the losing create hidden when the claim %s and readback fail',
			async (failure) => {
				const started = Promise.withResolvers<void>();
				const resume = Promise.withResolvers<void>();
				const put = bucket.put.bind(bucket);
				const writes = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
					const result = await put(key, value, options);
					if (key.endsWith('/versions/000001.json')) {
						writes.mockRestore();
						started.resolve();
						await resume.promise;
					}
					return result;
				});

				const create = () =>
					makeStore(bucket).create(
						pid,
						{ kind: 'echo', name: 'prod', config: { token: 't' } },
						ACTOR,
					);
				const losing = create();
				await started.promise;
				const winner = await create();
				const get = bucket.get.bind(bucket);
				const unavailable = async (): Promise<never> => {
					throw new UnavailableError('name storage offline');
				};
				const reads = vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
					if (key !== paths.project(pid).integrationNameClaim('prod')) return get(key);
					if (failure === 'request') return unavailable();
					const body = (await get(key))!;
					return { ...body, text: unavailable, json: unavailable, bytes: unavailable };
				});
				resume.resolve();
				try {
					await expect(losing).rejects.toMatchObject({ status: 503 });
				} finally {
					reads.mockRestore();
				}
				expect((await makeStore(bucket).list(pid)).map(({ id }) => id)).toEqual([winner.id]);
			},
		);

		it('holds the name while a claimed create is still hidden', async () => {
			const claimed = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const put = bucket.put.bind(bucket);
			const writes = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				const result = await put(key, value, options);
				if (key === paths.project(pid).integrationNameClaim('prod')) {
					writes.mockRestore();
					claimed.resolve();
					await resume.promise;
				}
				return result;
			});
			const create = () =>
				makeStore(bucket).create(
					pid,
					{ kind: 'echo', name: 'prod', config: { token: 't' } },
					ACTOR,
				);
			const owner = create();
			await claimed.promise;
			try {
				expect(await makeStore(bucket).list(pid)).toEqual([]);
				await expect(create()).rejects.toThrow(/already exists/);
			} finally {
				resume.resolve();
			}
			const winner = await owner;
			expect((await makeStore(bucket).list(pid)).map(({ id }) => id)).toEqual([winner.id]);
		});

		it('rename claims the new name, frees the old, and reverts on conflict', async () => {
			const store = makeStore(bucket);
			const a = await store.create(
				pid,
				{ kind: 'echo', name: 'aaa', config: { token: 't' } },
				ACTOR,
			);
			await store.create(pid, { kind: 'echo', name: 'bbb', config: { token: 't' } }, ACTOR);

			await expect(store.update(pid, a.id, { name: 'bbb' }, ACTOR)).rejects.toThrow(
				/already exists/,
			);
			expect((await store.get(pid, a.id)).name).toBe('aaa');

			await store.update(pid, a.id, { name: 'ccc' }, ACTOR);
			await store.create(pid, { kind: 'echo', name: 'aaa', config: { token: 't' } }, ACTOR);
		});

		it('delete frees the name for reuse', async () => {
			const store = makeStore(bucket);
			const created = await store.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 't' } },
				ACTOR,
			);
			await store.delete(pid, created.id);
			await store.create(pid, { kind: 'echo', name: 'prod', config: { token: 't' } }, ACTOR);
		});

		it.each(['intg-0000000000000000', 'invalid'])(
			'reclaims an integration name with stale holder %s',
			async (holder) => {
				await bucket.put(
					paths.project(pid).integrationNameClaim('ghost'),
					JSON.stringify({ integration_id: holder, claimed_at: 'x' }),
				);
				const store = makeStore(bucket);
				await store.create(pid, { kind: 'echo', name: 'ghost', config: { token: 't' } }, ACTOR);
			},
		);

		it('a rename+config PATCH with an INVALID config commits nothing (not even the rename)', async () => {
			const store = makeStore(bucket);
			const a = await store.create(
				pid,
				{ kind: 'echo', name: 'aaa', config: { token: 'ta' } },
				ACTOR,
			);
			// `token` is required — sealing fails before any write.
			await expect(
				store.update(pid, a.id, { name: 'renamed', config: { greeting: 'x' } }, ACTOR),
			).rejects.toThrow(/Invalid config/);

			const detail = await store.get(pid, a.id);
			expect(detail).toMatchObject({ name: 'aaa', current_version: 1 });
			expect((await store.listVersions(pid, a.id)).items.map((v) => v.version)).toEqual([1]);
			// The old name is still claimed; the target name never was.
			await expect(
				store.create(pid, { kind: 'echo', name: 'aaa', config: { token: 't' } }, ACTOR),
			).rejects.toThrow(/already exists/);
			await store.create(pid, { kind: 'echo', name: 'renamed', config: { token: 't' } }, ACTOR);
		});

		it('a combined rename+config update that loses the name commits NOTHING', async () => {
			const store = makeStore(bucket);
			const a = await store.create(
				pid,
				{ kind: 'echo', name: 'aaa', config: { token: 'ta' } },
				ACTOR,
			);
			await store.create(pid, { kind: 'echo', name: 'bbb', config: { token: 'tb' } }, ACTOR);
			await expect(
				store.update(
					pid,
					a.id,
					{ name: 'bbb', config: { greeting: 'oops', token: { $secret: { set: true } } } },
					ACTOR,
				),
			).rejects.toThrow(/already exists/);

			const detail = await store.get(pid, a.id);
			expect(detail).toMatchObject({ name: 'aaa', current_version: 1 });
			expect(detail.config.greeting).toBe('hi');
			expect((await store.listVersions(pid, a.id)).items.map((v) => v.version)).toEqual([1]);
		});

		it('an update racing a delete compensates its own appended version', async () => {
			const store = makeStore(bucket);
			const created = await store.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 't' } },
				ACTOR,
			);
			// Interleave: the delete completes while the update sits between its
			// version append and its head CAS.
			const raceBucket: Bucket = {
				get: (key) => bucket.get(key),
				head: (key) => bucket.head(key),
				delete: (key) => bucket.delete(key),
				list: (options) => bucket.list(options),
				put: async (key, value, options) => {
					if (key.endsWith('/versions/000002.json')) {
						await store.delete(pid, created.id);
					}
					return bucket.put(key, value, options);
				},
			};
			const registry = new IntegrationRegistry();
			registry.register(echoKind);
			const racing = new ProjectIntegrationsStore({
				bucket: raceBucket,
				registry,
				codec,
				probe: stubProbe,
			});
			await expect(
				racing.update(pid, created.id, { config: { token: 't2' } }, ACTOR),
			).rejects.toThrow(NotFoundError);
			const leftovers = await bucket.list({
				prefix: `projects/${pid}/integrations/${created.id}/`,
			});
			expect(leftovers.objects).toEqual([]);
		});

		it('a failed final head commit rolls back the rename, version, and new-name claim', async () => {
			const base = makeStore(bucket);
			const created = await base.create(
				pid,
				{ kind: 'echo', name: 'before', config: { token: 't' } },
				ACTOR,
			);
			let headCasWrites = 0;
			const failing: Bucket = {
				get: (key) => bucket.get(key),
				head: (key) => bucket.head(key),
				delete: (key) => bucket.delete(key),
				list: (options) => bucket.list(options),
				put: (key, value, options) => {
					if (key.endsWith('/integration.json') && options?.onlyIfEtagMatches) {
						headCasWrites += 1;
						if (headCasWrites === 2) {
							return Promise.reject(new Error('final head commit failed'));
						}
					}
					return bucket.put(key, value, options);
				},
			};
			const registry = new IntegrationRegistry();
			registry.register(echoKind);
			const store = new ProjectIntegrationsStore({
				bucket: failing,
				registry,
				codec,
				probe: stubProbe,
			});

			await expect(
				store.update(
					pid,
					created.id,
					{ name: 'after', config: { token: { $secret: { set: true } } } },
					ACTOR,
				),
			).rejects.toThrow(/final head commit failed/);
			expect(await base.get(pid, created.id)).toMatchObject({
				name: 'before',
				current_version: 1,
			});
			expect((await base.listVersions(pid, created.id)).items.map((v) => v.version)).toEqual([1]);
			await base.create(pid, { kind: 'echo', name: 'after', config: { token: 't' } }, ACTOR);
		});

		it('a rolled-back rename invalidates a token minted from the renamed head', async () => {
			const registry = new IntegrationRegistry();
			registry.register(echoKind);
			const base = new ProjectIntegrationsStore({
				bucket,
				registry,
				codec,
				probe: stubProbe,
				now: ticking(),
			});
			const created = await base.create(
				pid,
				{ kind: 'echo', name: 'before', config: { token: 't' } },
				ACTOR,
			);
			let headCasWrites = 0;
			let exposed: { name: string; updated_at: string } | undefined;
			const failing: Bucket = {
				get: (key) => bucket.get(key),
				head: (key) => bucket.head(key),
				delete: (key) => bucket.delete(key),
				list: (options) => bucket.list(options),
				put: async (key, value, options) => {
					if (key.endsWith('/integration.json') && options?.onlyIfEtagMatches) {
						headCasWrites += 1;
						if (headCasWrites === 2) {
							// The rename is committed and readable here: whatever a concurrent
							// reader sees now, it can echo back as an If-Match token.
							exposed = await (
								await bucket.get(key)
							)
								?.json()
								.then(z.object({ name: z.string(), updated_at: z.string() }).parse);
							throw new Error('final head commit failed');
						}
					}
					return bucket.put(key, value, options);
				},
			};
			const store = new ProjectIntegrationsStore({
				bucket: failing,
				registry,
				codec,
				probe: stubProbe,
				now: ticking(),
			});

			await expect(store.update(pid, created.id, { name: 'after' }, ACTOR)).rejects.toThrow(
				/final head commit failed/,
			);
			expect(exposed?.name).toBe('after');
			const reverted = await base.get(pid, created.id);
			expect(reverted.name).toBe('before');
			// The rollback changed the name back, so the token that described the
			// renamed head must no longer match.
			await expect(
				base.update(pid, created.id, { enabled: false }, ACTOR, exposed?.updated_at),
			).rejects.toThrow(PreconditionFailedError);
			await base.update(pid, created.id, { enabled: false }, ACTOR, reverted.updated_at);
		});
	});

	it('update honors the If-Match precondition (412 when the head changed underneath)', async () => {
		// A strictly ticking clock, so consecutive writes can never share an
		// `updated_at` (the version token) within one millisecond.
		let tick = 0;
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		const store = new ProjectIntegrationsStore({
			bucket,
			registry,
			codec,
			probe: stubProbe,
			now: () => new Date(1_700_000_000_000 + ++tick * 1000).toISOString(),
		});
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		const fresh = await store.update(pid, created.id, { enabled: false }, ACTOR);
		// Another editor's read from before that update is now stale.
		await expect(
			store.update(pid, created.id, { enabled: true }, ACTOR, created.updated_at),
		).rejects.toThrow(PreconditionFailedError);
		await store.update(pid, created.id, { enabled: true }, ACTOR, fresh.updated_at);
	});

	describe('If-Match under a losing head CAS', () => {
		/** A store whose head CAS lets `interloper` commit before its first attempt lands. */
		function racingStore(inner: ProjectIntegrationsStore, interloper: () => Promise<unknown>) {
			let raced = false;
			const wrapped: Bucket = {
				get: (key) => bucket.get(key),
				head: (key) => bucket.head(key),
				delete: (key) => bucket.delete(key),
				list: (options) => bucket.list(options),
				put: async (key, value, options) => {
					if (key.endsWith('/integration.json') && options?.onlyIfEtagMatches && !raced) {
						raced = true;
						await interloper();
					}
					return bucket.put(key, value, options);
				},
			};
			const registry = new IntegrationRegistry();
			registry.register(echoKind);
			return new ProjectIntegrationsStore({
				bucket: wrapped,
				registry,
				codec,
				probe: stubProbe,
				now: ticking(),
			});
		}

		function makeInner() {
			const registry = new IntegrationRegistry();
			registry.register(echoKind);
			return new ProjectIntegrationsStore({
				bucket,
				registry,
				codec,
				probe: stubProbe,
				now: ticking(),
			});
		}

		it('the CAS retry re-checks the token instead of clobbering the newer head', async () => {
			const inner = makeInner();
			const created = await inner.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 't' } },
				ACTOR,
			);
			// Both PATCHes carry the token from `created`; the interloper commits first.
			const store = racingStore(inner, () =>
				inner.update(pid, created.id, { name: 'winner' }, ACTOR, created.updated_at),
			);

			await expect(
				store.update(pid, created.id, { enabled: false }, ACTOR, created.updated_at),
			).rejects.toThrow(PreconditionFailedError);
			expect(await inner.get(pid, created.id)).toMatchObject({ name: 'winner', enabled: true });
		});

		it('a stale rename commits neither the name nor its claim', async () => {
			const inner = makeInner();
			const created = await inner.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 't' } },
				ACTOR,
			);
			const store = racingStore(inner, () =>
				inner.update(pid, created.id, { enabled: false }, ACTOR, created.updated_at),
			);

			await expect(
				store.update(pid, created.id, { name: 'renamed' }, ACTOR, created.updated_at),
			).rejects.toThrow(PreconditionFailedError);
			expect(await inner.get(pid, created.id)).toMatchObject({ name: 'prod', enabled: false });
			await inner.create(pid, { kind: 'echo', name: 'renamed', config: { token: 't' } }, ACTOR);
		});
	});

	it('delete honors the If-Match precondition and stays idempotent', async () => {
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		const store = new ProjectIntegrationsStore({
			bucket,
			registry,
			codec,
			probe: stubProbe,
			now: ticking(),
		});
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		const updated = await store.update(pid, created.id, { enabled: false }, ACTOR);

		await expect(store.delete(pid, created.id, created.updated_at)).rejects.toThrow(
			PreconditionFailedError,
		);
		expect(await store.get(pid, created.id)).toMatchObject({ name: 'prod' });

		await store.delete(pid, created.id, updated.updated_at);
		await expect(store.get(pid, created.id)).rejects.toThrow(NotFoundError);
		// Already gone: a stale token must not turn the idempotent replay into a 412.
		await store.delete(pid, created.id, created.updated_at);
	});

	describe('delete under a concurrent commit', () => {
		function storeOn(on: Bucket) {
			const registry = new IntegrationRegistry();
			registry.register(echoKind);
			return new ProjectIntegrationsStore({
				bucket: on,
				registry,
				codec,
				probe: stubProbe,
				now: ticking(),
			});
		}

		/** A store whose first head read is stale by the time it writes: `interloper` commits in between. */
		function racingDeleteStore(interloper: () => Promise<unknown>) {
			let raced = false;
			return storeOn({
				head: (key) => bucket.head(key),
				delete: (key) => bucket.delete(key),
				list: (options) => bucket.list(options),
				put: (key, value, options) => bucket.put(key, value, options),
				get: async (key) => {
					const body = await bucket.get(key);
					if (key.endsWith('/integration.json') && !raced) {
						raced = true;
						await interloper();
					}
					return body;
				},
			});
		}

		it('an update committing after the head read forces 412 and deletes nothing', async () => {
			const inner = storeOn(bucket);
			const created = await inner.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 't' } },
				ACTOR,
			);
			const store = racingDeleteStore(() =>
				inner.update(pid, created.id, { config: { token: 't2' } }, ACTOR, created.updated_at),
			);

			await expect(store.delete(pid, created.id, created.updated_at)).rejects.toThrow(
				PreconditionFailedError,
			);
			expect(await inner.get(pid, created.id)).toMatchObject({ name: 'prod', current_version: 2 });
			expect((await inner.listVersions(pid, created.id)).items.map((v) => v.version)).toEqual([
				2, 1,
			]);
			// The losing delete must not free the name it never deleted.
			await expect(
				inner.create(pid, { kind: 'echo', name: 'prod', config: { token: 't' } }, ACTOR),
			).rejects.toThrow(/already exists/);
		});

		it('without a precondition the delete retries past the update and removes everything', async () => {
			const inner = storeOn(bucket);
			const created = await inner.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 't' } },
				ACTOR,
			);
			const store = racingDeleteStore(() =>
				inner.update(pid, created.id, { enabled: false }, ACTOR),
			);

			await store.delete(pid, created.id);
			await expect(inner.get(pid, created.id)).rejects.toThrow(NotFoundError);
			expect(
				(await bucket.list({ prefix: `projects/${pid}/integrations/${created.id}/` })).objects,
			).toEqual([]);
			await inner.create(pid, { kind: 'echo', name: 'prod', config: { token: 't' } }, ACTOR);
		});

		it('a delete interrupted after the tombstone reads as gone and resumes', async () => {
			const store = storeOn(bucket);
			const created = await store.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 't' } },
				ACTOR,
			);
			const crashing = storeOn({
				get: (key) => bucket.get(key),
				head: (key) => bucket.head(key),
				list: (options) => bucket.list(options),
				put: (key, value, options) => bucket.put(key, value, options),
				delete: () => Promise.reject(new Error('bucket unavailable')),
			});
			await expect(crashing.delete(pid, created.id)).rejects.toThrow('bucket unavailable');

			await expect(store.get(pid, created.id)).rejects.toThrow(NotFoundError);
			expect(await store.list(pid)).toEqual([]);
			expect(await store.resolveForSession(pid, renderContext(createSessionId()))).toBeUndefined();
			await expect(store.update(pid, created.id, { enabled: false }, ACTOR)).rejects.toThrow(
				NotFoundError,
			);

			await store.delete(pid, created.id);
			expect(
				(await bucket.list({ prefix: `projects/${pid}/integrations/${created.id}/` })).objects,
			).toEqual([]);
			await store.create(pid, { kind: 'echo', name: 'prod', config: { token: 't' } }, ACTOR);
		});
	});

	it('listVersions pages newest-first and reads only the requested page', async () => {
		const versionReads: string[] = [];
		const counting: Bucket = {
			get: (key) => {
				if (key.includes('/versions/')) versionReads.push(key);
				return bucket.get(key);
			},
			head: (key) => bucket.head(key),
			delete: (key) => bucket.delete(key),
			list: (options) => bucket.list(options),
			put: (key, value, options) => bucket.put(key, value, options),
		};
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		const store = new ProjectIntegrationsStore({ bucket: counting, registry, codec });
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		for (const greeting of ['a', 'b', 'c']) {
			await store.update(
				pid,
				created.id,
				{ config: { greeting, token: { $secret: { set: true } } } },
				ACTOR,
			);
		}

		versionReads.length = 0;
		const first = await store.listVersions(pid, created.id, { limit: 2 });
		expect(first.items.map((v) => v.version)).toEqual([4, 3]);
		expect(first.next_cursor).not.toBeNull();
		// The whole history is 4 records; a 2-record page must cost 2 reads.
		expect(versionReads).toHaveLength(2);

		const rest = await store.listVersions(pid, created.id, {
			limit: 2,
			cursor: first.next_cursor ?? undefined,
		});
		expect(rest.items.map((v) => v.version)).toEqual([2, 1]);
		expect(rest.next_cursor).toBeNull();

		await expect(
			store.listVersions(pid, created.id, { limit: 2, cursor: 'not a cursor' }),
		).rejects.toThrow(BadRequestError);
	});

	describe('version history paging cost', () => {
		/**
		 * Writes `total` version records directly (cloning the real first one) and
		 * points the head at them — a long history without paying for `total` updates.
		 */
		async function withHistory(total: number) {
			const store = makeStore(bucket);
			const created = await store.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 't' } },
				ACTOR,
			);
			const integrationPaths = paths.project(pid).integration(created.id);
			const first = await (
				await bucket.get(integrationPaths.version(1))
			)
				?.json()
				.then(z.record(z.string(), z.unknown()).parse);
			for (let version = 2; version <= total; version++) {
				await bucket.put(integrationPaths.version(version), JSON.stringify({ ...first, version }));
			}
			const head = await (
				await bucket.get(integrationPaths.head)
			)
				?.json()
				.then(z.record(z.string(), z.unknown()).parse);
			await bucket.put(integrationPaths.head, JSON.stringify({ ...head, current_version: total }));
			return { id: created.id, integrationPaths };
		}

		it('projects history metadata before fetching the next batch of versions', async () => {
			const { id } = await withHistory(BUCKET_SCAN_CONCURRENCY * 3);
			const store = makeStore(bucket);
			const parse = IntegrationVersionRecordSchema.safeParse;
			let pending = 0;
			let peak = 0;
			const spy = vi
				.spyOn(IntegrationVersionRecordSchema, 'safeParse')
				.mockImplementation((value) => {
					const result = parse(value);
					if (result.success) {
						const record = result.data;
						peak = Math.max(peak, ++pending);
						const created = record.created_at;
						Object.defineProperty(record, 'created_at', {
							get() {
								pending--;
								return created;
							},
						});
					}
					return result;
				});
			try {
				const history = await store.listVersions(pid, id);
				expect(history.items).toHaveLength(BUCKET_SCAN_CONCURRENCY * 3);
				expect(pending).toBe(0);
				expect(peak).toBeLessThanOrEqual(BUCKET_SCAN_CONCURRENCY);
			} finally {
				spy.mockRestore();
			}
		});

		function countingStore() {
			const gets: string[] = [];
			const lists: unknown[] = [];
			const counting: Bucket = {
				get: (key) => {
					gets.push(key);
					return bucket.get(key);
				},
				head: (key) => bucket.head(key),
				delete: (key) => bucket.delete(key),
				list: (options) => {
					lists.push(options);
					return bucket.list(options);
				},
				put: (key, value, options) => bucket.put(key, value, options),
			};
			const registry = new IntegrationRegistry();
			registry.register(echoKind);
			return {
				gets,
				lists,
				store: new ProjectIntegrationsStore({ bucket: counting, registry, codec }),
			};
		}

		it('reads one head + one record per item and never lists the history', async () => {
			const { id } = await withHistory(400);
			const { store, gets, lists } = countingStore();

			const first = await store.listVersions(pid, id, { limit: 2 });
			expect(first.items.map((v) => v.version)).toEqual([400, 399]);
			// The page is COMPUTED from the head pointer: one head read, one read per
			// returned record, and no listing of the 400-record history.
			expect(lists).toEqual([]);
			expect(gets).toHaveLength(3);

			gets.length = 0;
			const rest = await store.listVersions(pid, id, {
				limit: 2,
				cursor: first.next_cursor ?? undefined,
			});
			expect(rest.items.map((v) => v.version)).toEqual([398, 397]);
			expect(rest.next_cursor).not.toBeNull();
			expect(lists).toEqual([]);
			expect(gets).toHaveLength(3);
		});

		/**
		 * A cursor above the head used to yield an empty page WITH a cursor: no
		 * progress toward version 1, `VERSION_PROBE_SLACK` reads burned per
		 * round-trip, and — for a value past 2^53, where `- 1` is a no-op — a cursor
		 * that re-encoded to itself, i.e. a genuinely non-terminating follow loop.
		 */
		it('rejects a forged out-of-range cursor instead of paging empty forever', async () => {
			const { id } = await withHistory(5);
			const { store, gets } = countingStore();
			for (const forged of [
				'1000000000',
				String(Number.MAX_SAFE_INTEGER),
				'9007199254740994', // past 2^53: decrementing it does nothing
				'1e300',
				'1e+300', // the shape `encodeVersionCursor` would round-trip
			]) {
				gets.length = 0;
				await expect(
					store.listVersions(pid, id, { limit: 2, cursor: btoa(forged) }),
					forged,
				).rejects.toThrow(BadRequestError);
				// Rejected before any version record is probed: one head read, no more.
				expect(gets, forged).toHaveLength(1);
			}
		});

		// The highest cursor the store can mint: resumes just under the head.
		it('accepts a cursor at the head and terminates', async () => {
			const { id } = await withHistory(3);
			const { store } = countingStore();

			const page = await store.listVersions(pid, id, { limit: 5, cursor: btoa('3') });
			expect(page.items.map((v) => v.version)).toEqual([2, 1]);
			expect(page.next_cursor).toBeNull();
		});

		it('every cursor it hands out walks the whole history down to version 1', async () => {
			const { id } = await withHistory(7);
			const { store } = countingStore();

			const seen: number[] = [];
			let cursor: string | undefined;
			for (let page = 0; page < 10; page++) {
				const result = await store.listVersions(pid, id, { limit: 2, cursor });
				seen.push(...result.items.map((v) => v.version));
				if (result.next_cursor === null) break;
				cursor = result.next_cursor;
			}
			expect(seen).toEqual([7, 6, 5, 4, 3, 2, 1]);
		});

		it('skips a missing record rather than returning a short page', async () => {
			const { id, integrationPaths } = await withHistory(5);
			await bucket.delete(integrationPaths.version(4));
			const { store } = countingStore();

			const first = await store.listVersions(pid, id, { limit: 2 });
			expect(first.items.map((v) => v.version)).toEqual([5, 3]);
			const rest = await store.listVersions(pid, id, {
				limit: 2,
				cursor: first.next_cursor ?? undefined,
			});
			expect(rest.items.map((v) => v.version)).toEqual([2, 1]);
			expect(rest.next_cursor).toBeNull();
		});
	});

	it('rejects a stale If-Match token when consecutive writes share a timestamp', async () => {
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		const frozen = '2025-01-01T00:00:00.000Z';
		const store = new ProjectIntegrationsStore({
			bucket,
			registry,
			codec,
			probe: stubProbe,
			now: () => frozen,
		});
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		await store.update(pid, created.id, { enabled: false }, ACTOR, created.updated_at);
		await expect(
			store.update(pid, created.id, { enabled: true }, ACTOR, created.updated_at),
		).rejects.toThrow(PreconditionFailedError);
	});

	it('rejects a head whose project id does not match its storage path', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		const key = paths.project(pid).integration(created.id).head;
		const head = await (
			await bucket.get(key)
		)
			?.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await bucket.put(key, JSON.stringify({ ...head, project_id: createProjectId() }));

		await expect(store.get(pid, created.id)).rejects.toThrow(ValidationError);
	});

	it('rejects version metadata that disagrees with its key or head kind', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		const key = paths.project(pid).integration(created.id).version(1);
		const version = await (
			await bucket.get(key)
		)
			?.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await bucket.put(key, JSON.stringify({ ...version, version: 99, kind: 'other' }));

		await expect(store.resolveForSession(pid, renderContext(createSessionId()))).rejects.toThrow(
			ValidationError,
		);
	});

	it('rejects a version record whose ENVELOPE schema_version is newer than this deployment', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		const key = paths.project(pid).integration(created.id).version(1);
		const record = await (
			await bucket.get(key)
		)
			?.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await bucket.put(key, JSON.stringify({ ...record, schema_version: 99 }));

		await expect(store.get(pid, created.id)).rejects.toThrow(/newer deployment/);
		await expect(store.resolveForSession(pid, renderContext(createSessionId()))).rejects.toThrow(
			/newer deployment/,
		);
	});

	it('rejects a stored config holding a secret box at an unregistered path', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		const key = paths.project(pid).integration(created.id).version(1);
		const record = await (
			await bucket.get(key)
		)
			?.json()
			.then(z.looseObject({ config: z.record(z.string(), z.unknown()) }).parse);
		record!.config.legacy_password = {
			$secret: {
				kind: 'managed',
				envelope: { kek_id: 'k', alg: 'A256GCM', iv: '', ciphertext: '' },
			},
		};
		await bucket.put(key, JSON.stringify(record));

		await expect(store.get(pid, created.id)).rejects.toThrow(/unregistered path/);
		await expect(store.resolveForSession(pid, renderContext(createSessionId()))).rejects.toThrow(
			/unregistered path/,
		);
	});

	it('get fails closed on a corrupt envelope at a registered secret path', async () => {
		const store = makeStore(bucket);
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 't' } },
			ACTOR,
		);
		const key = paths.project(pid).integration(created.id).version(1);
		const record = await (
			await bucket.get(key)
		)
			?.json()
			.then(z.looseObject({ config: z.record(z.string(), z.unknown()) }).parse);
		record!.config.token = {
			$secret: { kind: 'managed', envelope: { kek_id: 'k' } },
		};
		await bucket.put(key, JSON.stringify(record));

		await expect(store.get(pid, created.id)).rejects.toThrow(ValidationError);
		await expect(store.resolveForSession(pid, renderContext(createSessionId()))).rejects.toThrow(
			ValidationError,
		);
	});

	it('binds encrypted values to their integration and project context', async () => {
		const store = makeStore(bucket);
		const first = await store.create(
			pid,
			{ kind: 'echo', name: 'first', config: { token: 'first-secret' } },
			ACTOR,
		);
		const second = await store.create(
			pid,
			{ kind: 'echo', name: 'second', config: { token: 'second-secret' } },
			ACTOR,
		);
		const firstKey = paths.project(pid).integration(first.id).version(1);
		const secondKey = paths.project(pid).integration(second.id).version(1);
		const firstVersion = await (
			await bucket.get(firstKey)
		)
			?.json()
			.then(z.looseObject({ config: z.record(z.string(), z.unknown()) }).parse);
		const secondVersion = await (
			await bucket.get(secondKey)
		)
			?.json()
			.then(z.looseObject({ config: z.record(z.string(), z.unknown()) }).parse);
		secondVersion!.config.token = firstVersion!.config.token;
		await bucket.put(secondKey, JSON.stringify(secondVersion));

		await expect(store.resolveForSession(pid, renderContext(createSessionId()))).rejects.toThrow(
			ValidationError,
		);
	});

	it('keeps integration names isolated between projects', async () => {
		const store = makeStore(bucket);
		const other = createProjectId();
		const first = await store.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 'a' } },
			ACTOR,
		);
		const second = await store.create(
			other,
			{ kind: 'echo', name: 'prod', config: { token: 'b' } },
			ACTOR,
		);
		await store.delete(pid, first.id);
		expect((await store.get(other, second.id)).name).toBe('prod');
		await store.create(pid, { kind: 'echo', name: 'prod', config: { token: 'c' } }, ACTOR);
	});

	describe('copy between projects', () => {
		it('re-seals secrets for the destination: the copy outlives the source', async () => {
			const store = makeStore(bucket);
			const target = createProjectId();
			const source = await store.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { greeting: 'hello', token: 'sekret' } },
				ACTOR,
			);
			await store.update(pid, source.id, { config: { greeting: 'v2', token: 'sekret' } }, ACTOR);

			const copy = await store.copy(pid, source.id, target, {}, ACTOR);
			expect(copy.id).not.toBe(source.id);
			expect(copy).toMatchObject({
				name: 'prod',
				enabled: true,
				// The current config lands as a fresh history, not the source's numbering.
				current_version: 1,
				config: { greeting: 'v2', token: { $secret: { set: true } } },
			});
			expect(copy.change_note).toContain(`from project ${pid}`);
			// Plaintext still never reaches the bucket.
			for (const object of (await bucket.list({})).objects) {
				const body = await bucket.get(object.key);
				expect(await body?.text(), object.key).not.toContain('sekret');
			}

			// Deleting the source must not break the copy — a byte-copied envelope
			// (bound to the source head path) would have.
			await store.delete(pid, source.id);
			const render = await store.resolveForSession(target, renderContext(createSessionId()));
			expect(render?.vars.ECHO_PROD_TOKEN).toBe('sekret');
			expect(render?.vars.ECHO_PROD_GREETING).toBe('v2');
		});

		it('preserves external references without resolving them during copy', async () => {
			const resolve = vi.fn(vaultResolver.resolve);
			const store = makeStore(bucket, true, [{ ...vaultResolver, resolve }]);
			const target = createProjectId();
			const source = await store.create(
				pid,
				{
					kind: 'echo',
					name: 'prod',
					config: {
						token: {
							$secret: { kind: 'reference', backend: 'vault', locator: 'apps/prod#token' },
						},
					},
				},
				ACTOR,
			);
			const copy = await store.copy(pid, source.id, target, {}, ACTOR);
			expect(resolve).not.toHaveBeenCalled();
			expect(copy.config.token).toEqual({
				$secret: { kind: 'reference', backend: 'vault', locator: 'apps/prod#token' },
			});
			const rendered = await store.resolveForSession(target, renderContext(createSessionId()));
			expect(rendered?.vars.ECHO_PROD_TOKEN).toBe('resolved:apps/prod#token');
		});

		it('honors a rename and rejects a name already taken in the destination', async () => {
			const store = makeStore(bucket);
			const target = createProjectId();
			const source = await store.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 't' } },
				ACTOR,
			);
			await store.create(target, { kind: 'echo', name: 'prod', config: { token: 'x' } }, ACTOR);

			await expect(store.copy(pid, source.id, target, {}, ACTOR)).rejects.toThrow(
				/already exists in this project/,
			);
			const renamed = await store.copy(pid, source.id, target, { name: 'prod-copy' }, ACTOR);
			expect(renamed.name).toBe('prod-copy');
		});

		it('404s on an unknown source and fails without a codec for secret configs', async () => {
			const store = makeStore(bucket);
			const target = createProjectId();
			await expect(
				store.copy(pid, 'intg-0000000000000000' as never, target, {}, ACTOR),
			).rejects.toThrow(NotFoundError);

			const source = await store.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { token: 't' } },
				ACTOR,
			);
			await expect(
				makeStore(bucket, false).copy(pid, source.id, target, {}, ACTOR),
			).rejects.toThrow(/MARIMOHUB_SECRETS_KEK/);
		});

		it('the copy and the source evolve independently', async () => {
			const store = makeStore(bucket);
			const target = createProjectId();
			const source = await store.create(
				pid,
				{ kind: 'echo', name: 'prod', config: { greeting: 'a', token: 't' } },
				ACTOR,
			);
			const copy = await store.copy(pid, source.id, target, {}, ACTOR);

			await store.update(
				pid,
				source.id,
				{ config: { greeting: 'source-edit', token: 't' } },
				ACTOR,
			);
			expect((await store.get(target, copy.id)).config.greeting).toBe('a');
			await store.update(target, copy.id, { config: { greeting: 'copy-edit', token: 't' } }, ACTOR);
			expect((await store.get(pid, source.id)).config.greeting).toBe('source-edit');
		});
	});

	it('inherits a chat server, fences stale calls, and excludes its credentials from sessions', async () => {
		const options = { bucket, registry: defaultRegistry(), codec };
		const project = new ProjectIntegrationsStore(options);
		const org = new OrgIntegrationsStore(options);
		const input = {
			kind: 'mcp_server',
			name: 'wandb',
			config: {
				url: 'https://wandb.example/mcp',
				bearer_token: 'scope-secret',
				allowed_tools: [{ name: 'list_items' }],
			},
		};
		const created = await org.create(input, ACTOR);
		expect(JSON.stringify(created)).not.toContain('scope-secret');
		const [inherited] = await project.listChatServers(pid);
		const decrypt = vi.spyOn(codec, 'decrypt');
		await expect(inherited.open(['https://other.example/mcp'])).rejects.toThrow('endpoint');
		expect(decrypt).not.toHaveBeenCalled();
		decrypt.mockRestore();
		expect(await inherited.open([input.config.url])).toEqual(input.config);
		expect(
			await project.resolveForSession(pid, {
				workload: { kind: 'session', id: createSessionId() },
				principal: { userId: ACTOR, email: 'actor@example.com' },
			}),
		).toBeUndefined();
		const renamed = await org.update(created.id, { name: 'other' }, ACTOR);
		expect(renamed.current_version).toBe(created.current_version);
		await expect(inherited.assertCurrent()).rejects.toThrow('configuration changed');
		await org.update(created.id, { name: input.name }, ACTOR);
		const [restored] = await project.listChatServers(pid);
		expect(restored.revision).not.toBe(inherited.revision);
		await expect(inherited.open([input.config.url])).rejects.toThrow('configuration changed');
		const local = await project.create(pid, input, ACTOR);
		await expect(restored.open([input.config.url])).rejects.toThrow();
		const [override] = await project.listChatServers(pid);
		expect(override.id).toBe(local.id);
		await project.update(pid, local.id, { config: { ...input.config, allowed_tools: [] } }, ACTOR);
		await expect(override.open([input.config.url])).rejects.toThrow();
		await project.update(pid, local.id, { enabled: false }, ACTOR);
		expect(await project.listChatServers(pid)).toEqual([]);
	});

	it('resolves Weave routing, checks the endpoint before decrypting, and fences rotation', async () => {
		const options = { bucket, registry: defaultRegistry(), codec };
		const project = new ProjectIntegrationsStore(options);
		const org = new OrgIntegrationsStore(options);
		const destination = {
			type: 'weave',
			entity: 'team',
			project: 'assistant',
			api_key: 'private-key',
		};
		const created = await org.create(
			{ kind: 'otlp_traces', name: 'weave', config: { destination } },
			ACTOR,
		);
		expect(JSON.stringify(created)).not.toContain('private-key');
		const [recipient] = await project.listChatTraceDestinations(pid);
		const decrypt = vi.spyOn(codec, 'decrypt');
		await expect(recipient.open([])).rejects.toThrow('endpoint');
		expect(decrypt).not.toHaveBeenCalled();
		decrypt.mockRestore();
		const url = 'https://trace.wandb.ai/agents/otel/v1/traces';
		expect(await recipient.open([url])).toEqual({
			url,
			weave: true,
			headers: { 'wandb-api-key': 'private-key' },
			attributes: { 'wandb.entity': 'team', 'wandb.project': 'assistant' },
		});
		expect(
			await project.resolveForSession(pid, {
				workload: { kind: 'session', id: createSessionId() },
				principal: { userId: ACTOR, email: 'actor@example.com' },
			}),
		).toBeUndefined();
		await org.update(
			created.id,
			{ config: { destination: { ...destination, api_key: 'rotated' } } },
			ACTOR,
		);
		await expect(recipient.open([url])).rejects.toThrow('changed');
	});

	it.each(['otlp_traces', 'mcp_server'] as const)(
		'drops an inherited %s integration disabled while its credential is being resolved',
		async (kind) => {
			const options = { bucket, registry: defaultRegistry(), codec };
			const project = new ProjectIntegrationsStore(options);
			const org = new OrgIntegrationsStore(options);
			const url = 'https://receiver.example/endpoint';
			const config =
				kind === 'otlp_traces'
					? {
							destination: {
								type: 'weave',
								entity: 'team',
								project: 'chat',
								api_key: 'private-key',
								url,
							},
						}
					: { url, bearer_token: 'private-key', allowed_tools: [{ name: 'list_items' }] };
			const record = await org.create({ kind, name: 'receiver', config }, ACTOR);
			const [recipient] =
				kind === 'otlp_traces'
					? await project.listChatTraceDestinations(pid)
					: await project.listChatServers(pid);
			const started = Promise.withResolvers<void>();
			const credential = Promise.withResolvers<string>();
			const decrypt = vi.spyOn(codec, 'decrypt').mockImplementationOnce(() => {
				started.resolve();
				return credential.promise;
			});
			try {
				const opening = recipient.open([url]);
				await started.promise;
				await org.update(record.id, { enabled: false }, ACTOR);
				credential.resolve('private-key');
				await expect(opening).rejects.toThrow('changed');
			} finally {
				credential.resolve('private-key');
				decrypt.mockRestore();
			}
		},
	);

	it('listKinds describes every built-in kind serializably in kind order', () => {
		const store = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		const kinds = store.listKinds();
		expect(kinds.map((k) => k.kind)).toEqual([
			'agent_context',
			'athena',
			'aws_codeartifact',
			'azure_artifacts',
			'azure_blob',
			'bigquery',
			'clickhouse',
			'custom_css',
			'custom_env',
			'databricks',
			'duckdb_http',
			'ducklake',
			'gcs',
			'gitlab_packages',
			'google_sheets',
			'html_head',
			'huggingface',
			'iceberg_bigquery',
			'iceberg_dynamodb',
			'iceberg_glue',
			'iceberg_hive',
			'iceberg_rest',
			'iceberg_sql',
			'jfrog_artifactory',
			'marimo_studio',
			'mcp_server',
			'mongodb',
			'motherduck',
			'mysql',
			'otlp_logs',
			'otlp_traces',
			'postgres',
			'pyspark',
			'python_package_index',
			'redshift',
			's3',
			'snowflake',
			'sqlserver',
			'startup_script',
			'trino',
			'wandb',
		]);
		for (const kind of kinds) {
			expect(kind.json_schema).toMatchObject({ type: 'object' });
			expect(() => JSON.stringify(kind)).not.toThrow();
		}
	});

	it('advertises object browsing only for the exact wired provider', () => {
		const browser = {
			provider: 's3' as const,
		} as ObjectBrowser<'s3'>;
		const kinds = new ProjectIntegrationsStore({
			bucket,
			registry: defaultRegistry(),
			codec,
			objectBrowsers: { s3: browser },
		}).listKinds();
		expect(kinds.find(({ kind }) => kind === 's3')?.browse_surfaces).toContain('objects');
		expect(kinds.find(({ kind }) => kind === 'gcs')?.browse_surfaces).not.toContain('objects');
		expect(kinds.find(({ kind }) => kind === 'azure_blob')?.browse_surfaces).not.toContain(
			'objects',
		);
	});

	it('tests PostgreSQL drafts through the wired database adapter', async () => {
		const testConnection = vi.fn(async () => ({
			ok: true,
			latency_ms: 4,
			details: 'PostgreSQL connection succeeded.',
		}));
		const store = new ProjectIntegrationsStore({
			bucket,
			registry: defaultRegistry(),
			codec,
			probe: stubProbe,
			databaseTesters: { postgres: { provider: 'postgres', testConnection } },
		});

		expect(store.listKinds().find(({ kind }) => kind === 'postgres')?.supports_test).toBe(true);
		await expect(
			store.test(pid, {
				source: 'draft',
				kind: 'postgres',
				config: {
					host: 'database.example.test',
					database: 'analytics',
					username: 'reader',
					password: 'database-secret',
				},
			}),
		).resolves.toEqual({
			ok: true,
			latency_ms: 4,
			details: 'PostgreSQL connection succeeded.',
		});
		expect(testConnection).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: 'postgres',
				host: 'database.example.test',
				database: 'analytics',
				password: 'database-secret',
			}),
			{ signal: undefined },
		);
	});

	it('forwards the caller signal to the database adapter and caps tests per minute', async () => {
		const testConnection = vi.fn(async () => ({ ok: true, details: 'ok' }));
		let clock = Date.parse('2026-03-01T00:00:00.000Z');
		const store = new ProjectIntegrationsStore({
			bucket,
			registry: defaultRegistry(),
			codec,
			probe: stubProbe,
			now: () => new Date(clock).toISOString(),
			databaseTesters: { postgres: { provider: 'postgres', testConnection } },
			databaseTestBudget: createSlidingWindowBudget({
				limit: 30,
				windowMs: 60_000,
				now: () => clock,
			}),
		});
		const request = {
			source: 'draft' as const,
			kind: 'postgres',
			config: {
				host: 'database.example.test',
				database: 'analytics',
				username: 'reader',
				password: 'database-secret',
			},
		};
		const controller = new AbortController();

		await store.test(pid, request, undefined, { signal: controller.signal });
		expect(testConnection).toHaveBeenLastCalledWith(expect.anything(), {
			signal: controller.signal,
		});

		for (let attempt = 1; attempt < 30; attempt++) await store.test(pid, request);
		await expect(store.test(pid, request)).rejects.toThrow(ResourceExhaustedError);
		expect(testConnection).toHaveBeenCalledTimes(30);

		clock += 60_001;
		await expect(store.test(pid, request)).resolves.toMatchObject({ ok: true });
	});

	it('shares one default database test budget between the project and org facades', async () => {
		vi.useFakeTimers();
		try {
			// The default budget is process-wide, so first age out whatever earlier
			// tests in this module consumed.
			vi.advanceTimersByTime(60_001);
			const testConnection = vi.fn(async () => ({ ok: true, details: 'ok' }));
			const options = {
				bucket,
				registry: defaultRegistry(),
				codec,
				probe: stubProbe,
				databaseTesters: { postgres: { provider: 'postgres' as const, testConnection } },
			};
			const project = new ProjectIntegrationsStore(options);
			const org = new OrgIntegrationsStore(options);
			const request = {
				source: 'draft' as const,
				kind: 'postgres',
				config: {
					host: 'database.example.test',
					database: 'analytics',
					username: 'reader',
					password: 'database-secret',
				},
			};

			for (let attempt = 0; attempt < 15; attempt++) {
				await project.test(pid, request);
				await org.test(request);
			}
			expect(testConnection).toHaveBeenCalledTimes(30);
			await expect(project.test(pid, request)).rejects.toThrow(ResourceExhaustedError);
			await expect(org.test(request)).rejects.toThrow(ResourceExhaustedError);

			vi.advanceTimersByTime(60_001);
			await expect(org.test(request)).resolves.toMatchObject({ ok: true });
		} finally {
			vi.useRealTimers();
		}
	});

	it('rejects invalid custom_env values without disrupting session rendering', async () => {
		const store = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		await expect(
			store.create(
				pid,
				{
					kind: 'custom_env',
					name: 'multiline',
					config: { vars: { CERT: 'line1\nline2' } },
				},
				ACTOR,
			),
		).rejects.toThrow(/control character/);
		await expect(
			store.resolveForSession(pid, renderContext(createSessionId())),
		).resolves.toBeUndefined();
	});
});

describe('OrgIntegrationsStore + project inheritance', () => {
	let bucket: MemoryBucket;
	let pid: ProjectId;
	let org: OrgIntegrationsStore;
	let project: ProjectIntegrationsStore;

	beforeEach(() => {
		bucket = new MemoryBucket();
		pid = createProjectId();
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		const options = { bucket, registry, codec, probe: stubProbe };
		org = new OrgIntegrationsStore(options);
		project = new ProjectIntegrationsStore(options);
	});

	it('stores org instances under _system/integrations/ with no project_id', async () => {
		const detail = await org.create(
			{ kind: 'echo', name: 'warehouse', config: { token: 'sekret' } },
			ACTOR,
		);
		expect(detail.scope).toBe('org');
		expect(detail.config).toMatchObject({ token: { $secret: { set: true } } });

		const head = await bucket.get(paths.orgIntegration(detail.id).head);
		expect(head).not.toBeNull();
		expect(await head?.json()).not.toHaveProperty('project_id');
		expect(await bucket.head(paths.orgIntegrationNameClaim('warehouse'))).toBeTruthy();
		// Plaintext must never reach any bucket object.
		for (const object of (await bucket.list({})).objects) {
			const body = await bucket.get(object.key);
			expect(await body?.text(), object.key).not.toContain('sekret');
		}
	});

	it('org CRUD round-trips: update appends a version, delete frees the name', async () => {
		const created = await org.create(
			{ kind: 'echo', name: 'warehouse', config: { token: 'one' } },
			ACTOR,
		);
		const updated = await org.update(
			created.id,
			{ config: { greeting: 'hello', token: 'two' }, change_note: 'rotate' },
			ACTOR,
		);
		expect(updated.current_version).toBe(2);
		expect((await org.listVersions(created.id)).items.map((v) => v.version)).toEqual([2, 1]);

		await org.delete(created.id);
		await expect(org.get(created.id)).rejects.toThrow(NotFoundError);
		await org.create({ kind: 'echo', name: 'warehouse', config: { token: 'three' } }, ACTOR);
	});

	it('rejects stale org edits, toggles and deletes after a concurrent metadata change', async () => {
		const created = await org.create(
			{ kind: 'echo', name: 'shared', config: { token: 'o' } },
			ACTOR,
		);
		const [preview] = await project.list(pid);
		const renamed = await org.update(created.id, { name: 'renamed' }, ACTOR, preview.updated_at);
		expect(renamed.current_version).toBe(preview.current_version);
		for (const change of [{ enabled: false }, { config: { token: 'stale' } }]) {
			await expect(org.update(created.id, change, ACTOR, preview.updated_at)).rejects.toThrow(
				PreconditionFailedError,
			);
		}
		await expect(org.delete(created.id, preview.updated_at)).rejects.toThrow(
			PreconditionFailedError,
		);
		expect(await org.list()).toMatchObject([{ name: 'renamed', enabled: true }]);
	});

	it.each(['save', 'disable', 'delete'])(
		'preserves a competing org edit during %s at the head CAS',
		async (action) => {
			const created = await org.create(
				{ kind: 'echo', name: 'shared', config: { token: 'original' } },
				ACTOR,
			);
			const [preview] = await project.list(pid);
			const put = bucket.put.bind(bucket);
			const writes = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (key === paths.orgIntegration(created.id).head && options?.onlyIfEtagMatches) {
					writes.mockRestore();
					await org.update(created.id, { config: { token: 'winner' } }, ACTOR, preview.updated_at);
				}
				return put(key, value, options);
			});
			const pending =
				action === 'delete'
					? org.delete(created.id, preview.updated_at)
					: org.update(
							created.id,
							action === 'disable' ? { enabled: false } : { config: { token: 'loser' } },
							ACTOR,
							preview.updated_at,
						);
			await expect(pending).rejects.toThrow(PreconditionFailedError);
			const render = await project.resolveForSession(pid, renderContext(createSessionId()));
			expect(render?.vars.ECHO_SHARED_TOKEN).toBe('winner');
			expect((await org.listVersions(created.id)).items).toHaveLength(2);
			await expect(
				org.create({ kind: 'echo', name: 'shared', config: { token: 'duplicate' } }, ACTOR),
			).rejects.toThrow(/already exists/);
		},
	);

	it('org names are claimed independently of project names', async () => {
		await org.create({ kind: 'echo', name: 'prod', config: { token: 'o' } }, ACTOR);
		// Same name in a project is allowed — that is the shadowing override.
		await project.create(pid, { kind: 'echo', name: 'prod', config: { token: 'p' } }, ACTOR);
		await expect(
			org.create({ kind: 'echo', name: 'prod', config: { token: 'x' } }, ACTOR),
		).rejects.toThrow(/already exists at the org level/);
	});

	it('project list appends inherited org entries, marking shadowed names', async () => {
		await org.create({ kind: 'echo', name: 'shared', config: { token: 'o' } }, ACTOR);
		await org.create({ kind: 'echo', name: 'aaa', config: { token: 'o' } }, ACTOR);
		await project.create(pid, { kind: 'echo', name: 'shared', config: { token: 'p' } }, ACTOR);

		const entries = await project.list(pid);
		expect(entries.map((e) => ({ name: e.name, scope: e.scope, shadowed: e.shadowed }))).toEqual([
			{ name: 'aaa', scope: 'org', shadowed: undefined },
			{ name: 'shared', scope: 'project', shadowed: undefined },
			{ name: 'shared', scope: 'org', shadowed: true },
		]);
	});

	it('projects each config ambient_env switch into list entries, and only for kinds that have one', async () => {
		const options = { bucket: new MemoryBucket(), registry: defaultRegistry(), codec };
		const builtInOrg = new OrgIntegrationsStore(options);
		const builtInProject = new ProjectIntegrationsStore(options);
		await builtInOrg.create(
			{ kind: 's3', name: 'lake', config: { bucket: 'lake', ambient_env: false } },
			ACTOR,
		);
		await builtInProject.create(
			pid,
			{ kind: 'bigquery', name: 'warehouse', config: { project_id: 'analytics' } },
			ACTOR,
		);
		await builtInProject.create(
			pid,
			{ kind: 'wandb', name: 'tracking', config: { api_key: 'wandb-key' } },
			ACTOR,
		);

		const entries = await builtInProject.list(pid);
		expect(entries.map(({ name, ambient_env }) => ({ name, ambient_env }))).toEqual([
			{ name: 'lake', ambient_env: false },
			{ name: 'tracking', ambient_env: undefined },
			{ name: 'warehouse', ambient_env: false },
		]);
		expect(entries.find(({ name }) => name === 'tracking')).not.toHaveProperty('ambient_env');
		expect((await builtInOrg.list()).map(({ ambient_env }) => ambient_env)).toEqual([false]);
	});

	it('names the shared-environment group when two W&B integrations conflict at launch', async () => {
		const options = { bucket: new MemoryBucket(), registry: defaultRegistry(), codec };
		await new OrgIntegrationsStore(options).create(
			{ kind: 'wandb', name: 'org-tracking', config: { api_key: 'org-key' } },
			ACTOR,
		);
		const builtInProject = new ProjectIntegrationsStore(options);
		await builtInProject.create(
			pid,
			{ kind: 'wandb', name: 'tracking', config: { api_key: 'project-key' } },
			ACTOR,
		);
		await expect(
			builtInProject.resolveForSession(pid, renderContext(createSessionId())),
		).rejects.toThrow(
			'For Weights & Biases connections: Give them the same settings or enable only one of them.',
		);
	});

	it('a disabled project instance still shadows in listings — matching what renders', async () => {
		await org.create({ kind: 'echo', name: 'shared', config: { token: 'o' } }, ACTOR);
		const override = await project.create(
			pid,
			{ kind: 'echo', name: 'shared', config: { token: 'p' } },
			ACTOR,
		);
		await project.update(pid, override.id, { enabled: false }, ACTOR);

		const entries = await project.list(pid);
		expect(
			entries.map((e) => ({ scope: e.scope, enabled: e.enabled, shadowed: e.shadowed })),
		).toEqual([
			{ scope: 'project', enabled: false, shadowed: undefined },
			{ scope: 'org', enabled: true, shadowed: true },
		]);
	});

	it('resolveForSession renders org instances into the project session', async () => {
		await org.create({ kind: 'echo', name: 'warehouse', config: { token: 'org-tok' } }, ACTOR);
		await project.create(pid, { kind: 'echo', name: 'db', config: { token: 'proj-tok' } }, ACTOR);

		const sessionId = createSessionId();
		const render = await project.resolveForSession(pid, renderContext(sessionId));
		expect(render?.vars.ECHO_WAREHOUSE_TOKEN).toBe('org-tok');
		expect(render?.vars.ECHO_DB_TOKEN).toBe('proj-tok');
		expect(render?.attachments.map((a) => a.name)).toEqual(['db', 'warehouse']);

		const manifest = render?.files.find((f) => f.path === `${INTEGRATIONS_DIR}/manifest.json`);
		expect(JSON.parse(manifest?.content ?? '')).toMatchObject({
			integrations: [{ name: 'db' }, { name: 'warehouse' }],
		});
	});

	it('authorizes inherited references as organization-owned', async () => {
		const contexts: SecretResolutionContext[] = [];
		const resolver: SecretResolver = {
			...vaultResolver,
			resolve: async (_ref, context) => {
				contexts.push(context);
				return 'valid';
			},
		};
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		const options = { bucket, registry, codec, probe: stubProbe, resolvers: [resolver] };
		const scopedOrg = new OrgIntegrationsStore(options);
		const scopedProject = new ProjectIntegrationsStore(options);
		const created = await scopedOrg.create(
			{
				kind: 'echo',
				name: 'shared',
				config: {
					token: { $secret: { kind: 'reference', backend: 'vault', locator: 'shared' } },
				},
			},
			ACTOR,
		);

		await expect(scopedOrg.test({ source: 'stored', id: created.id })).resolves.toMatchObject({
			ok: true,
		});
		expect(contexts).toEqual([{ scope: 'org', integrationId: created.id }]);
		contexts.length = 0;
		await scopedProject.resolveForSession(pid, renderContext(createSessionId()));
		expect(contexts).toEqual([
			{ scope: 'org', integrationId: created.id, operation: expect.any(Object) },
		]);
	});

	it('passes organization ownership without an integration id for a new draft', async () => {
		const resolve = vi.fn(async () => 'valid');
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		const scopedOrg = new OrgIntegrationsStore({
			bucket,
			registry,
			codec,
			probe: stubProbe,
			resolvers: [{ ...vaultResolver, resolve }],
		});
		await expect(
			scopedOrg.test({
				source: 'draft',
				kind: 'echo',
				config: {
					token: { $secret: { kind: 'reference', backend: 'vault', locator: 'draft' } },
				},
			}),
		).resolves.toMatchObject({ ok: true });
		expect(resolve).toHaveBeenCalledWith({ backend: 'vault', locator: 'draft' }, { scope: 'org' });
	});

	it('a same-name project instance shadows the org one — enabled overrides, disabled opts out', async () => {
		await org.create({ kind: 'echo', name: 'warehouse', config: { token: 'org-tok' } }, ACTOR);
		const override = await project.create(
			pid,
			{ kind: 'echo', name: 'warehouse', config: { token: 'proj-tok' } },
			ACTOR,
		);

		let render = await project.resolveForSession(pid, renderContext(createSessionId()));
		expect(render?.vars.ECHO_WAREHOUSE_TOKEN).toBe('proj-tok');
		expect(render?.attachments).toHaveLength(1);

		// Disabling the override does NOT resurrect the org instance: the
		// same-name project instance is the opt-out.
		const disabled = await project.update(
			pid,
			override.id,
			{ enabled: false },
			ACTOR,
			override.updated_at,
		);
		render = await project.resolveForSession(pid, renderContext(createSessionId()));
		expect(render).toBeUndefined();

		// Other projects are unaffected.
		const other = createProjectId();
		render = await project.resolveForSession(other, renderContext(createSessionId()));
		expect(render?.vars.ECHO_WAREHOUSE_TOKEN).toBe('org-tok');

		await project.delete(pid, override.id, disabled.updated_at);
		expect(await project.list(pid)).toMatchObject([{ scope: 'org', name: 'warehouse' }]);
		render = await project.resolveForSession(pid, renderContext(createSessionId()));
		expect(render?.vars.ECHO_WAREHOUSE_TOKEN).toBe('org-tok');
	});

	it('disabled org instances are skipped everywhere', async () => {
		const created = await org.create(
			{ kind: 'echo', name: 'warehouse', config: { token: 'o' } },
			ACTOR,
		);
		await org.update(created.id, { enabled: false }, ACTOR);
		expect(await project.resolveForSession(pid, renderContext(createSessionId()))).toBeUndefined();
		expect((await project.list(pid)).map((e) => e.enabled)).toEqual([false]);
	});

	it('the project tier cannot reach an org instance by id', async () => {
		const created = await org.create(
			{ kind: 'echo', name: 'warehouse', config: { token: 'o' } },
			ACTOR,
		);
		await expect(project.get(pid, created.id)).rejects.toThrow(NotFoundError);
		// Idempotent success, but reported as a no-op — the org instance survives.
		await expect(project.delete(pid, created.id)).resolves.toBe(false);
		expect((await org.get(created.id)).name).toBe('warehouse');
	});

	it('a project head cannot be smuggled into the org tier', async () => {
		const created = await project.create(
			pid,
			{ kind: 'echo', name: 'prod', config: { token: 'p' } },
			ACTOR,
		);
		const head = await bucket.get(paths.project(pid).integration(created.id).head);
		await bucket.put(paths.orgIntegration(created.id).head, (await head?.text()) ?? '');
		await expect(org.get(created.id)).rejects.toThrow(/does not match its storage path/);
	});
});

describe('data browsing', () => {
	/** Browsable test kind; ops are network-free so the probe is never touched. */
	const browsyKind = defineIntegration({
		kind: 'browsy',
		title: 'Browsy',
		description: 'test kind',
		category: 'catalog',
		brand: { color: '#000000' },
		schemaVersion: 1,
		configSchema: z.object({
			mode: z.enum(['open', 'sandbox_only']).default('open'),
			token: zSecret(),
		}),
		render: () => ({}),
		browse: {
			available: (config) =>
				config.mode === 'open' ? { ok: true } : { ok: false, reason: 'sandbox only' },
			listNamespaces: async () => ({ items: [['sales', 'eu']], next_cursor: 'more' }),
			// Echoes the decrypted token so tests can assert the open() path ran.
			listTables: async (config, _probe, namespace) => ({
				items: [`${namespace.join('/')}::${config.token}`],
				next_cursor: null,
			}),
			getTableSchema: async () => ({
				columns: [{ name: 'id', type: 'long', nullable: false }],
			}),
			snippet: (name, namespace, table) => `load ${name}:${namespace.join('.')}.${table}`,
		},
	});
	const objectKind = defineIntegration({
		kind: 'objecty',
		title: 'Objecty',
		description: 'test kind',
		category: 'storage',
		brand: { color: '#000000' },
		schemaVersion: 1,
		configSchema: z.object({ discover: z.boolean().default(false), token: zSecret() }),
		render: () => ({}),
		objectBrowse: {
			provider: 's3',
			source: (config) => ({
				provider: 's3',
				configured_bucket: config.discover ? undefined : 'lake',
				path_style: true,
				auth: {
					method: 'static',
					access_key_id: 'key',
					secret_access_key: config.token,
				},
			}),
			snippet: (name, bucket, key) => `open ${name}:s3://${bucket}/${key}`,
		},
	});
	const objectBrowser: ObjectBrowser<'s3'> = {
		provider: 's3',
		capability: () => ({
			provider: 's3',
			root_kind: 'bucket',
			uri_scheme: 's3',
			available: true,
			preview: true,
			download: true,
			search: 'bounded-key-name',
			versions: true,
			preview_formats: ['csv'],
		}),
		listBuckets: async (source) => ({
			items: [{ name: source.configured_bucket!, configured: true }],
			next_cursor: null,
		}),
		listObjects: async () => ({ items: [], next_cursor: null }),
		searchObjects: async () => ({ items: [], next_cursor: null, scanned: 0, complete: true }),
		headObject: async (_source, _context, request) => ({
			...request,
			size: 3,
			checksums: [],
			metadata: {},
			tags_available: false,
		}),
		listVersions: async () => ({ items: [], next_cursor: null }),
		previewObject: async () => ({
			kind: 'text',
			format: 'text',
			text: 'abc',
			truncated: false,
			bytes_read: 3,
			total_bytes: 3,
			warnings: [],
		}),
		openObject: async () => ({
			body: new ReadableStream(),
			status: 200,
			content_type: 'text/plain',
			content_length: 3,
			total_size: 3,
			close: () => {},
		}),
	};

	const previewBrowsyKind = defineIntegration({
		kind: 'preview_browsy',
		title: 'Preview browsy',
		description: 'test kind',
		category: 'catalog',
		brand: { color: '#000000' },
		schemaVersion: 1,
		configSchema: z.object({
			preview: z.enum(['available', 'blocked', 'duckdb', 'incompatible']),
			token: zSecret(),
		}),
		render: () => ({}),
		preview: {
			available: (config) => {
				if (config.preview === 'blocked') {
					return { ok: false, reason: 'preview authentication is unsupported' };
				}
				return {
					ok: true,
					programs:
						config.preview === 'duckdb'
							? { duckdbWasm: [] as const, python: true }
							: { python: true },
				};
			},
			programs: (input) =>
				input.config.preview === 'incompatible'
					? {}
					: {
							...(input.config.preview === 'duckdb'
								? {
										duckdbWasm: {
											setup: [],
											query: { text: 'SELECT 1 AS id' },
										},
									}
								: {}),
							python: {
								script: 'preview',
								input: { credentialVars: input.credentialVars },
								maxRows: input.limit,
								render: {},
								integration: input.integration,
								sessionId: input.sessionId,
								credentialVars: input.credentialVars,
							},
						},
		},
		browse: {
			available: () => ({ ok: true }),
			listNamespaces: async () => ({ items: [], next_cursor: null }),
			listTables: async () => ({ items: [], next_cursor: null }),
			getTableSchema: async () => ({ columns: [] }),
			snippet: () => 'load',
		},
	});

	let bucket: MemoryBucket;
	let pid: ProjectId;
	let store: ProjectIntegrationsStore;
	let orgStore: OrgIntegrationsStore;

	beforeEach(() => {
		bucket = new MemoryBucket();
		pid = createProjectId();
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		registry.register(browsyKind);
		registry.register(objectKind);
		const options = {
			bucket,
			registry,
			codec,
			probe: stubProbe,
			browseProbe: stubProbe,
			objectBrowsers: { s3: objectBrowser },
		};
		store = new ProjectIntegrationsStore(options);
		orgStore = new OrgIntegrationsStore(options);
	});

	const createBrowsy = (config: Record<string, unknown> = { token: 'plain-token' }) =>
		store.create(pid, { kind: 'browsy', name: 'lake', config }, ACTOR);
	const objectContext = (): ObjectBrowseContext => ({
		project_id: pid,
		user_id: ACTOR,
		user_email: 'actor@example.com',
		allow_server_ambient: {},
	});

	it('gates object-only integrations by provider and keeps table operations separate', async () => {
		const created = await store.create(
			pid,
			{ kind: 'objecty', name: 'objects', config: { token: 'provider-secret' } },
			ACTOR,
		);
		expect(await store.browseCapability(pid, created.id, objectContext())).toMatchObject({
			metadata: false,
			hub_preview: false,
			surfaces: { objects: { available: true, preview: true, download: true } },
		});
		expect(
			await store.browseObjectBuckets(pid, created.id, objectContext(), { limit: 10 }),
		).toEqual({ items: [{ name: 'lake', configured: true }], next_cursor: null });
		expect(
			await store.browseObjectDetail(pid, created.id, objectContext(), {
				bucket: 'lake',
				key: 'a.csv',
			}),
		).toMatchObject({ snippet: 'open objects:s3://lake/a.csv' });
		await expect(store.browseNamespaces(pid, created.id, { limit: 10 })).rejects.toThrow(
			/object browsing|does not support browsing/,
		);

		const registry = new IntegrationRegistry();
		registry.register(objectKind);
		const bare = new ProjectIntegrationsStore({ bucket, registry, codec, browseProbe: stubProbe });
		expect(await bare.browseCapability(pid, created.id, objectContext())).toMatchObject({
			surfaces: { objects: { available: false, reason: expect.stringContaining('not enabled') } },
		});
		await expect(
			bare.browseObjectBuckets(pid, created.id, objectContext(), { limit: 10 }),
		).rejects.toThrow(/not enabled/);
	});

	it.each([false, true])(
		'cancels an unread upload body when write access is denied (cleanup rejects: %s)',
		async (cleanupRejects) => {
			const created = await store.create(
				pid,
				{ kind: 'objecty', name: 'objects', config: { token: 'provider-secret' } },
				ACTOR,
			);
			const pull = vi.fn();
			const cancel = vi.fn(async () => {
				if (cleanupRejects) throw new Error('source cleanup failed');
			});
			const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });

			await expect(
				store.putObject(pid, created.id, objectContext(), {
					bucket: 'lake',
					key: 'data',
					size: 1,
					contentType: 'text/plain',
					body,
				}),
			).rejects.toEqual(new ForbiddenError('Object uploads are not enabled for this integration'));
			expect(pull).not.toHaveBeenCalled();
			expect(cancel).toHaveBeenCalledOnce();
			expect(body.locked).toBe(false);
		},
	);

	it('cancels an unread upload body when the integration no longer exists', async () => {
		const id = createIntegrationId();
		const pull = vi.fn();
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
		await expect(
			store.putObject(pid, id, objectContext(), {
				bucket: 'lake',
				key: 'data',
				size: 1,
				contentType: 'text/plain',
				body,
			}),
		).rejects.toEqual(new NotFoundError(`Integration ${id} not found`));
		expect(pull).not.toHaveBeenCalled();
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
	});

	it('probes a configured object-store bucket through its guarded browser', async () => {
		const listBuckets = vi.fn(async () => ({ items: [], next_cursor: null }));
		const listObjects = vi.fn(objectBrowser.listObjects);
		const registry = new IntegrationRegistry();
		registry.register(objectKind);
		const probeStore = new ProjectIntegrationsStore({
			bucket,
			registry,
			codec,
			probe: stubProbe,
			objectBrowsers: { s3: { ...objectBrowser, listBuckets, listObjects } },
		});

		expect(probeStore.listKinds().find(({ kind }) => kind === 'objecty')?.supports_test).toBe(true);
		await expect(
			probeStore.test(
				pid,
				{ source: 'draft', kind: 'objecty', config: { token: 'provider-secret' } },
				objectContext(),
			),
		).resolves.toMatchObject({ ok: true, details: 'bucket reachable' });
		expect(listObjects).toHaveBeenCalledWith(
			expect.objectContaining({ configured_bucket: 'lake' }),
			objectContext(),
			{ bucket: 'lake', limit: 1 },
		);
		await expect(
			probeStore.test(
				pid,
				{
					source: 'draft',
					kind: 'objecty',
					config: { discover: true, token: 'provider-secret' },
				},
				objectContext(),
			),
		).resolves.toMatchObject({ ok: true, details: 'bucket discovery succeeded' });
		expect(listBuckets).toHaveBeenCalledWith(
			expect.objectContaining({ configured_bucket: undefined }),
			objectContext(),
			{ limit: 1 },
		);

		listObjects.mockRejectedValueOnce(
			new ObjectBrowseError('not_found', 'provider-secret must never reach the response'),
		);
		await expect(
			probeStore.test(
				pid,
				{ source: 'draft', kind: 'objecty', config: { token: 'provider-secret' } },
				objectContext(),
			),
		).resolves.toMatchObject({ ok: false, details: 'bucket not found' });
	});

	it('does not expose provider exceptions containing resolved object credentials', async () => {
		const registry = new IntegrationRegistry();
		registry.register(objectKind);
		const leakingBrowser = {
			...objectBrowser,
			listBuckets: async () => {
				throw new Error('provider rejected provider-secret');
			},
		};
		const guarded = new ProjectIntegrationsStore({
			bucket,
			registry,
			codec,
			objectBrowsers: { s3: leakingBrowser },
		});
		const created = await guarded.create(
			pid,
			{ kind: 'objecty', name: 'guarded', config: { token: 'provider-secret' } },
			ACTOR,
		);
		await expect(
			guarded.browseObjectBuckets(pid, created.id, objectContext(), { limit: 10 }),
		).rejects.toThrow('The object-store request failed.');
	});

	it('scrubs capability exceptions before returning them or running an operation', async () => {
		const registry = new IntegrationRegistry();
		registry.register(objectKind);
		const listBuckets = vi.fn(objectBrowser.listBuckets);
		const leakingBrowser: ObjectBrowser<'s3'> = {
			...objectBrowser,
			capability: async () => {
				throw new Error('provider rejected provider-secret');
			},
			listBuckets,
		};
		const guarded = new ProjectIntegrationsStore({
			bucket,
			registry,
			codec,
			objectBrowsers: { s3: leakingBrowser },
		});
		const created = await guarded.create(
			pid,
			{ kind: 'objecty', name: 'guarded-capability', config: { token: 'provider-secret' } },
			ACTOR,
		);

		await expect(guarded.browseCapability(pid, created.id, objectContext())).rejects.toEqual(
			expect.objectContaining({
				name: 'UnavailableError',
				message: 'The object-store request failed.',
			}),
		);
		await expect(
			guarded.browseObjectBuckets(pid, created.id, objectContext(), { limit: 10 }),
		).rejects.toEqual(
			expect.objectContaining({
				name: 'UnavailableError',
				message: 'The object-store request failed.',
			}),
		);
		expect(listBuckets).not.toHaveBeenCalled();
	});

	it.each([
		['User credentials are unavailable.', 'User credentials are unavailable.'],
		[undefined, 'This integration cannot be browsed as an object store.'],
	] as const)(
		'rejects object operations when the browser capability reason is %s',
		async (reason, expected) => {
			const registry = new IntegrationRegistry();
			registry.register(objectKind);
			const listBuckets = vi.fn(objectBrowser.listBuckets);
			const unavailableBrowser: ObjectBrowser<'s3'> = {
				...objectBrowser,
				capability: () => ({
					provider: 's3',
					root_kind: 'bucket',
					uri_scheme: 's3',
					available: false,
					preview: false,
					download: false,
					search: 'none',
					versions: false,
					preview_formats: [],
					...(reason ? { reason } : {}),
				}),
				listBuckets,
			};
			const guarded = new ProjectIntegrationsStore({
				bucket,
				registry,
				codec,
				objectBrowsers: { s3: unavailableBrowser },
			});
			const created = await guarded.create(
				pid,
				{ kind: 'objecty', name: 'unavailable', config: { token: 'provider-secret' } },
				ACTOR,
			);

			await expect(
				guarded.browseObjectBuckets(pid, created.id, objectContext(), { limit: 10 }),
			).rejects.toThrow(expected);
			expect(listBuckets).not.toHaveBeenCalled();
		},
	);

	function makePreviewStore(
		available: () => boolean,
		preview: NonNullable<ConstructorParameters<typeof DataPreviewService>[0]['sandbox']>['preview'],
	) {
		const registry = new IntegrationRegistry();
		registry.register(previewBrowsyKind);
		return new ProjectIntegrationsStore({
			bucket,
			registry,
			codec,
			probe: stubProbe,
			browseProbe: stubProbe,
			dataPreview: new DataPreviewService({
				maxConcurrent: 2,
				maxConcurrentPerUser: 1,
				sandbox: {
					available,
					preview,
					close: async () => {},
				},
			}),
		});
	}

	function makeDuckDbPreviewStore(
		preview: NonNullable<
			ConstructorParameters<typeof DataPreviewService>[0]['duckdbWasm']
		>['preview'],
	) {
		const registry = new IntegrationRegistry();
		registry.register(previewBrowsyKind);
		return new ProjectIntegrationsStore({
			bucket,
			registry,
			codec,
			probe: stubProbe,
			browseProbe: stubProbe,
			dataPreview: new DataPreviewService({
				maxConcurrent: 2,
				maxConcurrentPerUser: 1,
				duckdbWasm: {
					available: () => true,
					supports: () => true,
					supportsFeatures: () => true,
					status: () => ({ available: true, runtime: 'inline', features: [] }),
					check: async () => {},
					preview,
					close: async () => {},
				},
			}),
		});
	}

	it('reports the capability verdict without resolving secrets', async () => {
		const created = await createBrowsy();
		expect(await store.browseCapability(pid, created.id)).toEqual({
			integration_kind: 'browsy',
			metadata: true,
			hub_preview: false,
			surfaces: { tables: { available: true, preview: false } },
			current_version: 1,
			updated_at: expect.any(String),
		});

		const closed = await store.create(
			pid,
			{ kind: 'browsy', name: 'closed', config: { mode: 'sandbox_only', token: 't' } },
			ACTOR,
		);
		expect(await store.browseCapability(pid, closed.id)).toEqual({
			integration_kind: 'browsy',
			metadata: false,
			hub_preview: false,
			surfaces: {
				tables: { available: false, preview: false, reason: 'sandbox only' },
			},
			current_version: 1,
			updated_at: expect.any(String),
			reason: 'sandbox only',
		});

		const echo = await store.create(
			pid,
			{ kind: 'echo', name: 'plain', config: { token: 'valid' } },
			ACTOR,
		);
		expect(await store.browseCapability(pid, echo.id)).toMatchObject({
			metadata: false,
			reason: expect.stringContaining('does not support browsing'),
		});
	});

	it('rejects invalid SQL before resolving or rendering integration secrets', async () => {
		const resolve = vi.fn(vaultResolver.resolve);
		const render = vi.fn(() => ({}));
		const registry = new IntegrationRegistry();
		registry.register(
			defineIntegration({
				kind: 'query_source',
				title: 'Query source',
				description: 'test kind',
				category: 'catalog',
				brand: { color: '#000000' },
				schemaVersion: 1,
				configSchema: z.object({ token: zSecret() }),
				render,
				query: {
					readiness: () => [],
					available: () => ({ ok: true }),
					plan: () => ({ setup: [] }),
				},
			}),
		);
		const dataQuery = new DataQueryService({
			executorFactory: {
				create: async () => ({
					runtime: 'worker',
					execute: async () => ({ columns: [], rows: [], truncated: false }),
					terminate: () => {},
				}),
			},
			maxConcurrent: 1,
			maxConcurrentPerUser: 1,
			maxRows: 10,
			maxBytes: 1024,
			executionTimeoutMs: 1000,
		});
		const queryStore = new ProjectIntegrationsStore({
			bucket,
			registry,
			codec,
			resolvers: [{ ...vaultResolver, resolve }],
			dataQuery,
		});
		const created = await queryStore.create(
			pid,
			{
				kind: 'query_source',
				name: 'query-source',
				config: {
					token: {
						$secret: { kind: 'reference', backend: 'vault', locator: 'query/token' },
					},
				},
			},
			ACTOR,
		);
		expect(await queryStore.browseCapability(pid, created.id)).toMatchObject({
			metadata: false,
			surfaces: { query: { available: true } },
		});

		await expect(
			queryStore.runDataQuery(
				pid,
				created.id,
				{ userId: ACTOR, email: 'actor@example.com' },
				createSessionId(),
				'   ',
			),
		).rejects.toThrow('SQL must not be empty');
		expect(resolve).not.toHaveBeenCalled();
		expect(render).not.toHaveBeenCalled();

		const deploymentGate = {
			id: 'deployment-query-gate',
			label: 'Enable this query integration',
			ready: false,
			field: '',
			reason: 'This query integration is disabled on this deployment.',
		} as const;
		const gatedStore = new ProjectIntegrationsStore({
			bucket,
			registry,
			codec,
			resolvers: [{ ...vaultResolver, resolve }],
			dataQuery,
			queryGate: () => deploymentGate,
		});
		expect(
			gatedStore.queryReadiness({
				kind: 'query_source',
				config: { token: 'placeholder' },
			}),
		).toEqual([deploymentGate]);
		expect(await gatedStore.browseCapability(pid, created.id)).toMatchObject({
			surfaces: {
				query: {
					available: false,
					reason: 'This query integration is disabled on this deployment.',
				},
			},
		});
		await expect(
			gatedStore.runDataQuery(
				pid,
				created.id,
				{ userId: ACTOR, email: 'actor@example.com' },
				createSessionId(),
				'SELECT 1',
			),
		).rejects.toThrow('This query integration is disabled on this deployment.');
		expect(resolve).not.toHaveBeenCalled();
		expect(render).not.toHaveBeenCalled();
	});

	it('refuses a runtime preview when the resolved config is not supported', async () => {
		const execute = vi.fn(async () => ({ columns: [], rows: [] }));
		const previewStore = makePreviewStore(() => true, execute);
		const created = await previewStore.create(
			pid,
			{
				kind: 'preview_browsy',
				name: 'blocked-preview',
				config: { preview: 'blocked', token: 'plain-token' },
			},
			ACTOR,
		);
		const credentials = vi.fn(async () => ({ AWS_ACCESS_KEY_ID: 'temporary-key' }));

		await expect(
			previewStore.browseTablePreview(
				pid,
				created.id,
				{ userId: ACTOR, email: 'user@example.com' },
				createSessionId(),
				['sales'],
				'orders',
				{ limit: 20 },
				credentials,
			),
		).rejects.toThrow('preview authentication is unsupported');
		expect(credentials).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
	});

	it('refuses a preview program that no configured runtime can execute', async () => {
		const execute = vi.fn(async () => ({ columns: [], rows: [] }));
		const previewStore = makePreviewStore(() => false, execute);
		const created = await previewStore.create(
			pid,
			{
				kind: 'preview_browsy',
				name: 'unavailable-preview',
				config: { preview: 'available', token: 'plain-token' },
			},
			ACTOR,
		);
		const credentials = vi.fn(async () => ({ AWS_ACCESS_KEY_ID: 'temporary-key' }));

		await expect(
			previewStore.browseTablePreview(
				pid,
				created.id,
				{ userId: ACTOR, email: 'user@example.com' },
				createSessionId(),
				['sales'],
				'orders',
				{ limit: 20 },
				credentials,
			),
		).rejects.toThrow('does not support row preview');
		expect(credentials).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
	});

	it('resolves credentials inside the selected Python preview path', async () => {
		const execute = vi.fn(async (program) => {
			const credentialVars =
				typeof program.credentialVars === 'function'
					? await program.credentialVars()
					: program.credentialVars;
			expect(credentialVars).toEqual({ AWS_ACCESS_KEY_ID: 'temporary-key' });
			return { columns: ['id'], rows: [[1]] };
		});
		const previewStore = makePreviewStore(() => true, execute);
		const created = await previewStore.create(
			pid,
			{
				kind: 'preview_browsy',
				name: 'available-preview',
				config: { preview: 'available', token: 'plain-token' },
			},
			ACTOR,
		);
		const { signal } = new AbortController();
		const credentials = vi.fn(async () => ({ AWS_ACCESS_KEY_ID: 'temporary-key' }));

		expect(
			await previewStore.browseTablePreview(
				pid,
				created.id,
				{ userId: ACTOR, email: 'user@example.com' },
				createSessionId(),
				['sales'],
				'orders',
				{ limit: 20, signal },
				credentials,
			),
		).toEqual({ columns: ['id'], rows: [[1]] });
		expect(credentials).toHaveBeenCalledOnce();
		expect(execute).toHaveBeenCalledWith(
			expect.objectContaining({
				credentialVars: credentials,
			}),
			signal,
		);
	});

	it('does not resolve Python credentials when DuckDB executes the preview', async () => {
		const execute = vi.fn(async () => ({ columns: ['id'], rows: [[1]] }));
		const previewStore = makeDuckDbPreviewStore(execute);
		const created = await previewStore.create(
			pid,
			{
				kind: 'preview_browsy',
				name: 'duckdb-preview',
				config: { preview: 'duckdb', token: 'plain-token' },
			},
			ACTOR,
		);
		const { signal } = new AbortController();
		const credentials = vi.fn(async () => {
			throw new Error('WIF exchange failed');
		});

		await expect(
			previewStore.browseTablePreview(
				pid,
				created.id,
				{ userId: ACTOR, email: 'user@example.com' },
				createSessionId(),
				['sales'],
				'orders',
				{ limit: 20, signal },
				credentials,
			),
		).resolves.toEqual({ columns: ['id'], rows: [[1]] });
		expect(credentials).not.toHaveBeenCalled();
		expect(execute).toHaveBeenCalledExactlyOnceWith(expect.anything(), signal);
	});

	it('refuses generated programs that do not match an available runtime', async () => {
		const execute = vi.fn(async () => ({ columns: [], rows: [] }));
		const previewStore = makePreviewStore(() => true, execute);
		const created = await previewStore.create(
			pid,
			{
				kind: 'preview_browsy',
				name: 'incompatible-preview',
				config: { preview: 'incompatible', token: 'plain-token' },
			},
			ACTOR,
		);

		await expect(
			previewStore.browseTablePreview(
				pid,
				created.id,
				{ userId: ACTOR, email: 'user@example.com' },
				createSessionId(),
				['sales'],
				'orders',
				{ limit: 20 },
			),
		).rejects.toThrow('does not support row preview');
		expect(execute).not.toHaveBeenCalled();
	});

	it('a disabled instance is not browsable', async () => {
		const created = await createBrowsy();
		await store.update(pid, created.id, { enabled: false }, ACTOR);
		expect(await store.browseCapability(pid, created.id)).toMatchObject({
			metadata: false,
			reason: expect.stringContaining('disabled'),
		});
		await expect(store.browseTables(pid, created.id, ['ns'], { limit: 10 })).rejects.toThrow(
			ValidationError,
		);
	});

	it('without a browse probe, kinds report supports_browse: false and ops refuse', async () => {
		const bare = new ProjectIntegrationsStore({
			bucket,
			registry: (() => {
				const registry = new IntegrationRegistry();
				registry.register(browsyKind);
				return registry;
			})(),
			codec,
			probe: stubProbe,
		});
		const created = await bare.create(
			pid,
			{ kind: 'browsy', name: 'b', config: { token: 't' } },
			ACTOR,
		);
		expect(bare.listKinds().find((k) => k.kind === 'browsy')?.supports_browse).toBe(false);
		expect(await bare.browseCapability(pid, created.id)).toMatchObject({
			metadata: false,
			reason: expect.stringContaining('not enabled'),
		});
		await expect(bare.browseNamespaces(pid, created.id, { limit: 10 })).rejects.toThrow(
			ValidationError,
		);
	});

	it('browse ops decrypt the stored config, attach the snippet, and never write', async () => {
		const created = await createBrowsy();
		const put = vi.spyOn(bucket, 'put');
		const del = vi.spyOn(bucket, 'delete');

		expect(await store.browseNamespaces(pid, created.id, { limit: 10 })).toEqual({
			items: [['sales', 'eu']],
			next_cursor: 'more',
		});
		expect(await store.browseTables(pid, created.id, ['sales', 'eu'], { limit: 10 })).toEqual({
			items: ['sales/eu::plain-token'],
			next_cursor: null,
		});
		expect(await store.browseTableSchema(pid, created.id, ['sales'], 'orders')).toEqual({
			columns: [{ name: 'id', type: 'long', nullable: false }],
			snippet: 'load lake:sales.orders',
		});

		expect(put).not.toHaveBeenCalled();
		expect(del).not.toHaveBeenCalled();
	});

	it('resolves an org instance project-first-then-org, and shadowing hides it', async () => {
		const orgInstance = await orgStore.create(
			{ kind: 'browsy', name: 'lake', config: { token: 'org-token' } },
			ACTOR,
		);

		expect(await store.browseCapability(pid, orgInstance.id)).toEqual({
			integration_kind: 'browsy',
			metadata: true,
			hub_preview: false,
			surfaces: { tables: { available: true, preview: false } },
			current_version: 1,
			updated_at: expect.any(String),
		});
		expect(await store.browseTables(pid, orgInstance.id, ['ns'], { limit: 10 })).toEqual({
			items: ['ns::org-token'],
			next_cursor: null,
		});

		// A same-name project instance shadows the org one; the org id must now
		// read as absent through the project browse surface.
		await createBrowsy();
		await expect(store.browseCapability(pid, orgInstance.id)).rejects.toThrow(NotFoundError);
		await expect(store.browseTables(pid, orgInstance.id, ['ns'], { limit: 10 })).rejects.toThrow(
			NotFoundError,
		);
	});

	it('an unknown id answers NotFound', async () => {
		await expect(store.browseCapability(pid, createIntegrationId())).rejects.toThrow(NotFoundError);
	});

	// Shadowing keys off existence, not `enabled` — the same rule sessions use,
	// so a disabled project override is the org opt-out here too.
	it('a DISABLED same-name project instance still shadows the org one', async () => {
		const orgInstance = await orgStore.create(
			{ kind: 'browsy', name: 'lake', config: { token: 'org-token' } },
			ACTOR,
		);
		const project = await createBrowsy();
		await store.update(pid, project.id, { enabled: false }, ACTOR);

		await expect(store.browseCapability(pid, orgInstance.id)).rejects.toThrow(NotFoundError);
		await expect(store.browseNamespaces(pid, orgInstance.id, { limit: 10 })).rejects.toThrow(
			NotFoundError,
		);
		expect(await store.browseCapability(pid, project.id)).toMatchObject({
			metadata: false,
			reason: expect.stringContaining('disabled'),
		});
	});
});

describe('bounded integration discovery', () => {
	it('bounds directory discovery before reading heads', async () => {
		const bucket = new MemoryBucket();
		const store = makeStore(bucket);
		const projectId = createProjectId();
		for (let i = 0; i < 4; i++)
			await bucket.put(paths.project(projectId).integration(createIntegrationId()).head, '{}');
		const get = vi.spyOn(bucket, 'get');
		await expect(store.list(projectId, { maxHeads: 2 })).rejects.toThrow('discovery budget');
		expect(get).not.toHaveBeenCalled();
	});
	it('counts headless history directories against the discovery budget', async () => {
		const bucket = new MemoryBucket();
		const store = makeStore(bucket);
		const projectId = createProjectId();
		for (let i = 0; i < 3; i++) {
			const head = paths.project(projectId).integration(createIntegrationId()).head;
			await bucket.put(head.replace('integration.json', 'versions/1.json'), '{}');
		}
		const get = vi.spyOn(bucket, 'get');
		await expect(store.list(projectId, { maxHeads: 2 })).rejects.toThrow('discovery budget');
		expect(get).not.toHaveBeenCalled();
	});
	it('does not list or read after cancellation', async () => {
		const bucket = new MemoryBucket();
		const store = makeStore(bucket);
		const controller = new AbortController();
		controller.abort();
		const list = vi.spyOn(bucket, 'list');
		await expect(
			store.list(createProjectId(), { maxHeads: 2, signal: controller.signal }),
		).rejects.toMatchObject({ name: 'AbortError' });
		expect(list).not.toHaveBeenCalled();
	});
});

describe('session integration input caches', () => {
	async function createFixture() {
		const bucket = new MemoryBucket();
		const store = makeStore(bucket);
		const pid = createProjectId();
		const created = await store.create(
			pid,
			{ kind: 'echo', name: 'cached', config: { token: 'secret' } },
			ACTOR,
		);
		return {
			bucket,
			store,
			pid,
			created,
			key: paths.project(pid).integration(created.id).version(1),
		};
	}

	it('caches encrypted versions, clones reads, and observes head changes', async () => {
		const { bucket, store, pid, created, key } = await createFixture();
		const get = vi.spyOn(bucket, 'get');
		const first = await store.get(pid, created.id);
		first.config.greeting = 'mutated';
		const render = () => store.resolveForSession(pid, renderContext(createSessionId()));
		expect((await render())?.vars?.ECHO_CACHED_GREETING).toBe('hi');
		expect((await render())?.vars?.ECHO_CACHED_TOKEN).toBe('secret');
		expect(get.mock.calls.filter(([k]) => k === key)).toHaveLength(1);
		await store.update(pid, created.id, { enabled: false }, ACTOR);
		expect(await render()).toBeUndefined();
	});

	it('protects cached records from an in-place kind migration', async () => {
		const { bucket, pid, created, key } = await createFixture();
		const registry = new IntegrationRegistry();
		registry.register(
			defineIntegration({
				...echoKind,
				schemaVersion: 2,
				migrate(config) {
					const stored = config as Record<string, unknown>;
					stored.greeting = `${String(stored.greeting)}!`;
					return stored;
				},
			}),
		);
		const store = new ProjectIntegrationsStore({ bucket, registry, codec });
		const get = vi.spyOn(bucket, 'get');
		expect((await store.get(pid, created.id)).config.greeting).toBe('hi!');
		expect((await store.get(pid, created.id)).config.greeting).toBe('hi!');
		expect(get.mock.calls.filter(([path]) => path === key)).toHaveLength(1);
	});

	it.each([
		'missing',
		'malformed JSON',
		'invalid schema',
		'wrong identity',
		'newer schema',
	] as const)('retries a version after a %s read failure', async (failure) => {
		const { bucket, store, pid, created, key } = await createFixture();
		const original = await (await bucket.get(key))!.text();
		if (failure === 'missing') await bucket.delete(key);
		else if (failure === 'malformed JSON') await bucket.put(key, '{');
		else if (failure === 'invalid schema') await bucket.put(key, '{}');
		else {
			const record = IntegrationVersionRecordSchema.parse(JSON.parse(original));
			await bucket.put(
				key,
				JSON.stringify({
					...record,
					...(failure === 'wrong identity' ? { version: 999 } : { schema_version: 999 }),
				}),
			);
		}
		await expect(store.get(pid, created.id)).rejects.toThrow(
			{
				missing: NotFoundError,
				'malformed JSON': StoredObjectError,
				'invalid schema': StoredObjectError,
				'wrong identity': ValidationError,
				'newer schema': ValidationError,
			}[failure],
		);
		await bucket.put(key, original);
		const get = vi.spyOn(bucket, 'get');
		expect((await store.get(pid, created.id)).config.greeting).toBe('hi');
		expect((await store.get(pid, created.id)).config.greeting).toBe('hi');
		expect(get.mock.calls.filter(([path]) => path === key)).toHaveLength(1);
	});

	it('stops rendering disabled and deleted org heads even with a warm version cache', async () => {
		const bucket = new MemoryBucket();
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		const org = new OrgIntegrationsStore({ bucket, registry, codec });
		const store = makeStore(bucket);
		const pid = createProjectId();
		const created = await org.create(
			{ kind: 'echo', name: 'shared', config: { token: 'secret' } },
			ACTOR,
		);
		const render = () => store.resolveForSession(pid, renderContext(createSessionId()));
		expect((await render())?.vars.ECHO_SHARED_TOKEN).toBe('secret');
		await org.update(created.id, { enabled: false }, ACTOR);
		expect(await render()).toBeUndefined();
		await org.update(created.id, { enabled: true }, ACTOR);
		expect((await render())?.vars.ECHO_SHARED_TOKEN).toBe('secret');
		await org.delete(created.id);
		expect(await render()).toBeUndefined();
	});

	it('resolves secrets again after rotation and does not return an old render after resolver failure', async () => {
		const resolve = vi
			.fn<SecretResolver['resolve']>()
			.mockResolvedValueOnce('old-secret')
			.mockRejectedValueOnce(new SecretResolutionError('unavailable', 'backend unavailable'))
			.mockResolvedValue('rotated-secret');
		const store = makeStore(new MemoryBucket(), true, [{ ...vaultResolver, resolve }]);
		const pid = createProjectId();
		await store.create(
			pid,
			{
				kind: 'echo',
				name: 'cached',
				config: { token: { $secret: { kind: 'reference', backend: 'vault', locator: 'shared' } } },
			},
			ACTOR,
		);
		const render = () => store.resolveForSession(pid, renderContext(createSessionId()));
		expect((await render())?.vars.ECHO_CACHED_TOKEN).toBe('old-secret');
		await expect(render()).rejects.toThrow(UnavailableError);
		expect((await render())?.vars.ECHO_CACHED_TOKEN).toBe('rotated-secret');
		expect(resolve).toHaveBeenCalledTimes(3);
	});

	it('bounds cached version bytes and skips oversized bundles without evicting other entries', async () => {
		const bucket = new MemoryBucket();
		const registry = defaultRegistry();
		const pid = createProjectId();
		const writer = new ProjectIntegrationsStore({ bucket, registry });
		async function bundle(name: string, size: number) {
			const files = [{ path: 'assets/data', base64: btoa('a'.repeat(size)) }];
			const created = await writer.create(
				pid,
				{ kind: 'agent_context', name, config: { skills: [{ name, content: 'demo', files }] } },
				ACTOR,
			);
			return created.id;
		}
		const first = await bundle('first', 8192);
		const second = await bundle('second', 8192);
		const oversized = await bundle('oversized', 16384);
		const reader = new ProjectIntegrationsStore({
			bucket,
			registry,
			versionCacheMaxBytes: 16 * 1024,
		});
		const get = vi.spyOn(bucket, 'get');
		for (const id of [first, oversized, oversized, first, second, first]) await reader.get(pid, id);
		const reads = (id: typeof first) =>
			get.mock.calls.filter(([key]) => key === paths.project(pid).integration(id).version(1))
				.length;
		expect(reads(first)).toBe(2);
		expect(reads(oversized)).toBe(2);
	});

	it('evicts least recently used versions at the configured bound', async () => {
		const bucket = new MemoryBucket();
		const registry = new IntegrationRegistry();
		registry.register(echoKind);
		const store = new ProjectIntegrationsStore({
			bucket,
			registry,
			codec,
			versionCacheMaxEntries: 2,
		});
		const pid = createProjectId();
		const instances: { id: ReturnType<typeof createIntegrationId> }[] = [];
		for (const name of ['one', 'two', 'three']) {
			instances.push(
				await store.create(pid, { kind: 'echo', name, config: { token: 'secret' } }, ACTOR),
			);
		}
		const get = vi.spyOn(bucket, 'get');
		for (const index of [0, 1, 0, 2, 0, 1]) await store.get(pid, instances[index].id);
		expect(
			get.mock.calls.filter(
				([key]) => key === paths.project(pid).integration(instances[0].id).version(1),
			),
		).toHaveLength(1);
		expect(
			get.mock.calls.filter(
				([key]) => key === paths.project(pid).integration(instances[1].id).version(1),
			),
		).toHaveLength(2);
	});

	it('shares read identity across integrations without sharing authorization contexts or renders', async () => {
		const contexts: SecretResolutionContext[] = [];
		const resolver: SecretResolver = {
			...vaultResolver,
			resolve: async (_ref, context) => {
				contexts.push(context);
				return 'resolved';
			},
		};
		const bucket = new MemoryBucket();
		const store = makeStore(bucket, true, [resolver]);
		const pid = createProjectId();
		const ids = [];
		for (const name of ['one', 'two']) {
			const created = await store.create(
				pid,
				{
					kind: 'echo',
					name,
					config: {
						token: { $secret: { kind: 'reference', backend: 'vault', locator: 'shared' } },
					},
				},
				ACTOR,
			);
			ids.push(created.id);
		}
		await store.resolveForSession(pid, renderContext(createSessionId()));
		expect(contexts.map((context) => context.integrationId)).toEqual(ids);
		expect(contexts[0]).not.toBe(contexts[1]);
		expect(contexts[0].operation).toBeDefined();
		expect(contexts[0].operation).toBe(contexts[1].operation);
		await store.resolveForSession(pid, renderContext(createSessionId()));
		expect(contexts[2].operation).not.toBe(contexts[0].operation);
	});
});
