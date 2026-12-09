import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Millis } from '@marimo-hub/core';
import { parseComputeProfiles } from './computeProfiles';
import { parseWarmPoolConfig } from './warmPool';
import { makeCompute } from './compute';
import { makeFakeSandbox } from '@marimo-hub/core/testing';
import type { SandboxProvider } from '@marimo-hub/core';

const options = {
	backend: 'kubernetes',
	compute: makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'kubernetes' }),
	images: ['default-image', 'other-image'],
	profiles: parseComputeProfiles('small:cpu=1;mem=2Gi,large:cpu=4;mem=8Gi'),
	sessionMaxLifetimeMs: Millis.hours(4),
};
const enabled = { MARIMOHUB_COMPUTE_WARM_POOL_ENABLED: 'true' };

function coreWeaveOptions(maxLifetimeSeconds?: number) {
	return {
		...options,
		backend: 'coreweave',
		compute: makeCompute(
			{
				MARIMOHUB_COMPUTE_BACKEND: 'coreweave',
				MARIMOHUB_COMPUTE_COREWEAVE_API_KEY: 'test-key',
				...(maxLifetimeSeconds === undefined
					? {}
					: {
							MARIMOHUB_COMPUTE_COREWEAVE_MAX_LIFETIME_SECONDS: String(maxLifetimeSeconds),
						}),
			},
			{ sessionMaxLifetimeSeconds: Millis.toSeconds(options.sessionMaxLifetimeMs) },
		),
	};
}

describe('warm pool configuration', () => {
	it.each(['default', 'all'])(
		'includes app profiles and separates same-name resources: %s',
		(selection) => {
			const parsed = parseWarmPoolConfig(
				{ ...enabled, MARIMOHUB_COMPUTE_WARM_POOL_PROFILES: selection },
				{
					...options,
					appProfiles: parseComputeProfiles('small:cpu=2;mem=4Gi,large:cpu=4;mem=8Gi').profiles,
				},
			)!;
			const profiles = parsed.config.profiles;
			expect(profiles.filter((p) => p.name === 'small').map((p) => p.resources.cpu)).toEqual([
				1, 2,
			]);
			expect(new Set(profiles.map((p) => p.key)).size).toBe(profiles.length);
			expect(profiles).toHaveLength(selection === 'all' ? 3 : 2);
		},
	);

	it('applies overrides to every matching pool after profile selection and deduplication', () => {
		const parsed = parseWarmPoolConfig(
			{
				...enabled,
				MARIMOHUB_COMPUTE_WARM_POOL_PROFILES: 'all',
				MARIMOHUB_COMPUTE_WARM_POOL_SIZE: '2',
				MARIMOHUB_COMPUTE_WARM_POOL_SIZES: 'small:3, large:0',
			},
			{
				...options,
				appProfiles: parseComputeProfiles('small:cpu=2,large:cpu=4;mem=8Gi,other:cpu=1').profiles,
			},
		)!;
		expect(parsed.config.profiles.map(({ name, size }) => [name, size])).toEqual([
			['small', 3],
			['large', 0],
			['small', 3],
			['other', undefined],
		]);
	});

	it('preserves default keys and assigns independent counts per image and resource variant', () => {
		const images = ['image-a:v1', `registry:5000/image-b@sha256:${'a'.repeat(64)}`];
		const config = {
			...options,
			images,
			appProfiles: parseComputeProfiles('small:cpu=2').profiles,
		};
		const pools = (sizes?: string) =>
			parseWarmPoolConfig({ ...enabled, MARIMOHUB_COMPUTE_WARM_POOL_SIZES: sizes }, config)!.config
				.profiles;
		const original = pools();
		const targets = pools(`small@${images[1]}:3, small@${images[0]}:1`);
		expect(targets.map(({ resources, image, size }) => [resources.cpu, image, size])).toEqual([
			[1, images[0], 1],
			[1, images[1], 3],
			[2, images[0], 1],
			[2, images[1], 3],
		]);
		expect(new Set(targets.map((p) => p.key)).size).toBe(4);
		expect(targets.filter((p) => p.image === images[0]).map((p) => p.key)).toEqual(
			original.map((p) => p.key),
		);
		expect(pools(`small:2,small@${images[1]}:0`).map((p) => p.key)).toEqual(
			targets.map((p) => p.key),
		);
	});

	it('adds an image target for the unnamed profile', () => {
		const { config } = parseWarmPoolConfig(
			{ ...enabled, MARIMOHUB_COMPUTE_WARM_POOL_SIZES: '@other-image:2' },
			{ ...options, profiles: parseComputeProfiles(undefined) },
		)!;
		expect(config.profiles.map(({ name, image, size }) => [name, image, size])).toEqual([
			[undefined, 'default-image', undefined],
			[undefined, 'other-image', 2],
		]);
	});

	it('warms only the named app profile with a zero default', () => {
		const parsed = parseWarmPoolConfig(
			{
				...enabled,
				MARIMOHUB_COMPUTE_WARM_POOL_SIZE: '0',
				MARIMOHUB_COMPUTE_WARM_POOL_SIZES: 'app:3',
			},
			{
				...options,
				profiles: parseComputeProfiles(undefined),
				appProfiles: parseComputeProfiles('app:cpu=1').profiles,
			},
		)!;
		expect(parsed.config.size).toBe(0);
		expect(parsed.config.profiles.map(({ name, size }) => [name, size])).toEqual([
			[undefined, undefined],
			['app', 3],
		]);
	});

	it.each([
		'small@missing:1',
		'small@:1',
		'@other-image:1',
		'small@default-image:2,small:1',
		'small@other-image:0,small@other-image:1',
		'large@other-image:1',
		'unknown:2',
		'large:1',
		'small:1,small:0',
		'small:',
		':1',
		'small:-1',
		'small:1.5',
		'small:1e2',
		'small:9007199254740992',
		'small:2:3',
		'small:1,',
	])('rejects invalid size override %s', (sizes) => {
		expect(() =>
			parseWarmPoolConfig({ ...enabled, MARIMOHUB_COMPUTE_WARM_POOL_SIZES: sizes }, options),
		).toThrow('MARIMOHUB_COMPUTE_WARM_POOL_SIZES');
	});

	it.each([
		['small@image-b:v1:', 'expected profile[@image]:nonnegative-integer'],
		['small@image-b:v1:-1', 'expected profile[@image]:nonnegative-integer'],
		['small@image-b:v1:1.5', 'expected profile[@image]:nonnegative-integer'],
		['small@image-b:v1:9007199254740992', 'expected profile[@image]:nonnegative-integer'],
		['small:0,small@image-a:v1:1', 'duplicate pool target'],
		['small@image-b:v2:0', '"image-b:v2" is not an offered image'],
	])('reports the cause of an invalid tagged-image target %s', (sizes, reason) => {
		expect(() =>
			parseWarmPoolConfig(
				{ ...enabled, MARIMOHUB_COMPUTE_WARM_POOL_SIZES: sizes },
				{ ...options, images: ['image-a:v1', 'image-b:v1'] },
			),
		).toThrow(reason);
	});

	it('allows an implicit adapter image but rejects an explicit target with no offered images', () => {
		const config = { ...options, images: [] };
		const parse = (sizes: string) =>
			parseWarmPoolConfig({ ...enabled, MARIMOHUB_COMPUTE_WARM_POOL_SIZES: sizes }, config);
		expect(parse('small:2')!.config.profiles).toMatchObject([
			{ name: 'small', image: undefined, size: 2 },
		]);
		expect(() => parse('small@image-b:v1:2')).toThrow('"image-b:v1" is not an offered image');
	});

	it('accepts an external provider through capabilities without a backend allowlist', () => {
		const sandbox = makeFakeSandbox().instance;
		const compute: SandboxProvider = {
			create: () => sandbox,
			connectExisting: () => sandbox,
			proxy: async () => null,
			warmPool: { maxLifetimeMs: null, configuration: { deployment: 'external', revision: 1 } },
		};
		const parsed = parseWarmPoolConfig(enabled, { ...options, backend: 'library', compute })!;
		expect(parsed.backend).toBe('library');
		expect(parsed.config.enabled).toBe(true);
		expect(parsed.config.providerLifetimeMs).toBeUndefined();
		const changed = parseWarmPoolConfig(enabled, {
			...options,
			backend: 'library',
			compute: {
				...compute,
				warmPool: { maxLifetimeMs: null, configuration: { deployment: 'external', revision: 2 } },
			},
		})!;
		expect(changed.config.profiles[0].key).not.toBe(parsed.config.profiles[0].key);
	});

	it('requires strict reconnect even if a provider advertises pooling', () => {
		expect(() =>
			parseWarmPoolConfig(enabled, {
				...options,
				compute: { ...options.compute, connectExisting: undefined },
			}),
		).toThrow('does not support warm pools');
	});

	it.each([0, -1, Number.NaN, Infinity])(
		'rejects invalid provider lifetime %s on any backend',
		(maxLifetimeMs) => {
			const sandbox = makeFakeSandbox().instance;
			const compute: SandboxProvider = {
				create: () => sandbox,
				connectExisting: () => sandbox,
				proxy: async () => null,
				warmPool: { maxLifetimeMs },
			};
			expect(() =>
				parseWarmPoolConfig(enabled, { ...options, backend: 'library', compute }),
			).toThrow('provider lifetime longer');
		},
	);
	it('is disabled by default with size one and the first profile', () => {
		const parsed = parseWarmPoolConfig({}, options)!;
		expect(parsed.config.enabled).toBe(false);
		expect(parsed.config.size).toBe(1);
		expect(parsed.config.profiles.map((profile) => profile.name)).toEqual(['small']);
		expect(parsed.config.profiles[0].image).toBe('default-image');
	});

	it('selects all profiles with the requested size', () => {
		const parsed = parseWarmPoolConfig(
			{
				...enabled,
				MARIMOHUB_COMPUTE_WARM_POOL_PROFILES: 'all',
				MARIMOHUB_COMPUTE_WARM_POOL_SIZE: '3',
			},
			options,
		)!;
		expect(parsed.config.enabled).toBe(true);
		expect(parsed.config.size).toBe(3);
		expect(parsed.config.profiles.map((profile) => profile.name)).toEqual(['small', 'large']);
		expect(parsed.config.profiles[0].key).not.toBe(parsed.config.profiles[1].key);
	});

	it.each([
		['default', [undefined, 'app-small']],
		['all', [undefined, 'app-small', 'app-large']],
	])('adds an adapter-default pool when only app profiles exist: %s', (selection, names) => {
		const parsed = parseWarmPoolConfig(
			{ ...enabled, MARIMOHUB_COMPUTE_WARM_POOL_PROFILES: selection },
			{
				...options,
				profiles: parseComputeProfiles(undefined),
				appProfiles: parseComputeProfiles('app-small:cpu=1,app-large:cpu=4').profiles,
			},
		)!;
		expect(parsed.config.profiles.map((profile) => profile.name)).toEqual(names);
		expect(parsed.config.profiles[0].resources).toEqual({});
	});

	it('uses one adapter-default pool with no profiles or images', () => {
		const parsed = parseWarmPoolConfig(enabled, {
			...options,
			profiles: parseComputeProfiles(undefined),
			images: [],
		})!;
		expect(parsed.config.profiles).toEqual([
			{ key: expect.any(String), name: undefined, image: undefined, resources: {} },
		]);
	});

	it.each(['-1', '1.5', 'NaN', '9007199254740992'])('rejects invalid size %s', (size) => {
		expect(() =>
			parseWarmPoolConfig({ ...enabled, MARIMOHUB_COMPUTE_WARM_POOL_SIZE: size }, options),
		).toThrow('MARIMOHUB_COMPUTE_WARM_POOL_SIZE');
	});

	it.each([undefined, 'false'])('ignores unused pool settings when enabled is %s', (value) => {
		const env = {
			MARIMOHUB_COMPUTE_WARM_POOL_ENABLED: value,
			MARIMOHUB_COMPUTE_WARM_POOL_SIZE: 'not-a-number',
			MARIMOHUB_COMPUTE_WARM_POOL_SIZES: 'invalid',
			MARIMOHUB_COMPUTE_WARM_POOL_PROFILES: 'unknown',
		};
		const parsed = parseWarmPoolConfig(env, options)!;
		expect(parsed.config.enabled).toBe(false);
		expect(parsed.config.size).toBe(1);
		expect(parsed.config.profiles.map((profile) => profile.name)).toEqual(['small']);
		expect(
			parseWarmPoolConfig(env, {
				...options,
				compute: { ...options.compute, warmPool: undefined },
			}),
		).toBeUndefined();
	});

	it('rejects unknown profile selection and providers without warm-pool support', () => {
		expect(() =>
			parseWarmPoolConfig({ ...enabled, MARIMOHUB_COMPUTE_WARM_POOL_PROFILES: 'small' }, options),
		).toThrow('MARIMOHUB_COMPUTE_WARM_POOL_PROFILES');
		const unsupported = { ...options, compute: { ...options.compute, warmPool: undefined } };
		expect(() => parseWarmPoolConfig(enabled, unsupported)).toThrow('does not support warm pools');
		expect(parseWarmPoolConfig({}, unsupported)).toBeUndefined();
	});

	it('uses the lifetime already resolved by compute wiring', () => {
		const cw = coreWeaveOptions();
		const parsed = parseWarmPoolConfig(enabled, cw)!;
		expect(parsed.config.providerLifetimeMs).toBe(Millis.hours(8));
		expect(parsed.config.minimumRemainingMs).toBe(Millis.hours(4) + Millis.minutes(2 + 10));
		expect(
			parseWarmPoolConfig(enabled, { ...cw, startupTimeoutMs: Millis.minutes(5) })!.config
				.minimumRemainingMs,
		).toBe(Millis.hours(4) + Millis.minutes(5 + 10));
		expect(() => parseWarmPoolConfig(enabled, coreWeaveOptions(14400))).toThrow(
			'provider lifetime longer',
		);
		expect(() => parseWarmPoolConfig(enabled, { ...cw, startupTimeoutMs: Millis.of(0) })).toThrow(
			'finite startup timeout',
		);
	});

	it('preserves the deployed profile key when the idle retirement policy changes', () => {
		const sandbox = makeFakeSandbox().instance;
		const compute: SandboxProvider = {
			create: () => sandbox,
			connectExisting: () => sandbox,
			proxy: async () => null,
			warmPool: { maxLifetimeMs: null, configuration: { revision: 1 } },
		};
		const parsed = parseWarmPoolConfig(enabled, {
			...options,
			backend: 'external',
			compute,
			profiles: { profiles: [], defaultProfile: undefined },
		})!;
		// Golden key from the deployed 30-minute policy, including its original JSON field order.
		expect(parsed.config.profiles[0].key).toBe(
			'5cddeedd53b5ad60ab88500169554fe23e928d88f3eff948d6c06422f1ade356',
		);
	});

	it('keeps fingerprints stable across replicas and size changes, and changes them with creation configuration', () => {
		const cw = coreWeaveOptions();
		const key = (env: Record<string, string>) =>
			parseWarmPoolConfig(env, cw)!.config.profiles[0].key;
		expect(key({ PORT: '3000', ...enabled })).toBe(
			key({
				PORT: '3001',
				...enabled,
				MARIMOHUB_COMPUTE_WARM_POOL_SIZE: '2',
				MARIMOHUB_COMPUTE_WARM_POOL_PRECONNECT: 'false',
				MARIMOHUB_COMPUTE_WARM_POOL_SIZES: 'small:3',
			}),
		);
		expect(key(enabled)).not.toBe(
			key({ ...enabled, MARIMOHUB_COMPUTE_COREWEAVE_TEMPLATE_ID: 'changed' }),
		);
		expect(key(enabled)).not.toBe(key({ ...enabled, MARIMOHUB_SURFACES: 'vscode' }));
		expect(key(enabled)).not.toBe(key({ ...enabled, MARIMOHUB_SURFACE_VSCODE_PORT: '8444' }));
	});

	it('rejects the exact lifetime boundary and accepts one second more', () => {
		const { config } = parseWarmPoolConfig(enabled, coreWeaveOptions())!;
		const seconds = (config.minimumRemainingMs + config.creationTimeoutMs) / 1000;
		expect(() => parseWarmPoolConfig(enabled, coreWeaveOptions(seconds))).toThrow(
			'provider lifetime longer',
		);
		expect(parseWarmPoolConfig(enabled, coreWeaveOptions(seconds + 1))!.config.enabled).toBe(true);
	});

	it('allows disabling a pool whose lifetime no longer permits warm creation', () => {
		const parsed = parseWarmPoolConfig(
			{},
			{
				...coreWeaveOptions(14400),
				startupTimeoutMs: Millis.of(0),
			},
		)!;
		expect(parsed.backend).toBe('coreweave');
		expect(parsed.config.enabled).toBe(false);
	});

	it('changes the fingerprint when the effective default image changes', () => {
		const original = parseWarmPoolConfig(enabled, options)!.config.profiles[0].key;
		const changed = parseWarmPoolConfig(enabled, { ...options, images: ['new-default'] })!;
		expect(changed.config.profiles[0].key).not.toBe(original);
	});

	it('changes the fingerprint when a pod template is edited at the same path', () => {
		const dir = mkdtempSync(join(tmpdir(), 'warm-pool-template-'));
		try {
			const path = join(dir, 'pod.yaml');
			const env = {
				...enabled,
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_KUBERNETES_POD_TEMPLATE_FILE: path,
			};
			const key = () =>
				parseWarmPoolConfig(env, { ...options, compute: makeCompute(env) })!.config.profiles[0].key;
			writeFileSync(path, 'spec: {nodeSelector: {pool: first}}');
			const original = key();
			writeFileSync(path, 'spec: {nodeSelector: {pool: second}}');
			expect(key()).not.toBe(original);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('keeps existing profile fingerprints stable when selecting all profiles', () => {
		const first = parseWarmPoolConfig(enabled, options)!.config.profiles[0];
		const all = parseWarmPoolConfig(
			{ ...enabled, MARIMOHUB_COMPUTE_WARM_POOL_PROFILES: 'all' },
			options,
		)!;
		expect(all.config.profiles[0]).toEqual(first);
	});
});
