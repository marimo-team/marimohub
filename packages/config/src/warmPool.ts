import { createHash } from 'node:crypto';
import { sameComputeResources } from '@marimo-hub/core';
import type { ComputeResources, Millis, SandboxProvider, WarmPoolConfig } from '@marimo-hub/core';
import type { ComputeProfilesConfig } from './computeProfiles';
import type { Env } from './env';
import { parseBool, parseEnum, parseIntEnv } from './env';
import { ConfigError } from './errors';

function parsePoolTargets(
	raw: string | undefined,
	selected: readonly { name?: string }[],
	images: readonly string[],
) {
	type ImageTargets = Map<string | undefined, number | undefined>;
	const targets = new Map<string | undefined, ImageTargets>();
	for (const { name } of selected) targets.set(name, new Map([[images[0], undefined]]));
	if (!raw?.trim()) return targets;
	const variable = 'MARIMOHUB_COMPUTE_WARM_POOL_SIZES';
	const invalid = (message: string) => new ConfigError(`${variable}: ${message}`, { variable });
	for (const entry of raw.split(',')) {
		const match = /^([^@:\s]*)(?:@([^\s]+))?\s*:\s*(\d+)$/.exec(entry.trim());
		if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(Number(match[3]))) {
			throw invalid(`invalid entry "${entry}": expected profile[@image]:nonnegative-integer`);
		}
		const [, name, imageRef, count] = match;
		const sizes = targets.get(name || undefined);
		if (!sizes) throw invalid(`"${name || '(unnamed)'}" is not a selected warm pool profile`);
		if (imageRef && !images.includes(imageRef))
			throw invalid(`"${imageRef}" is not an offered image`);
		const image = imageRef ?? images[0];
		if (sizes.get(image) !== undefined) throw invalid(`duplicate pool target "${entry}"`);
		sizes.set(image, Number(count));
	}
	return targets;
}

export function parseWarmPoolConfig(
	env: Env,
	options: {
		backend: string;
		compute: SandboxProvider;
		images: readonly string[];
		profiles: ComputeProfilesConfig;
		appProfiles?: ComputeProfilesConfig['profiles'];
		sessionMaxLifetimeMs: Millis;
		startupTimeoutMs?: Millis;
	},
): { backend: string; config: WarmPoolConfig } | undefined {
	const enabled = parseBool(env, 'MARIMOHUB_COMPUTE_WARM_POOL_ENABLED');
	const support = options.compute.warmPool;
	if (!support || !options.compute.connectExisting) {
		if (enabled)
			throw new ConfigError(`The ${options.backend} compute backend does not support warm pools`, {
				variable: 'MARIMOHUB_COMPUTE_WARM_POOL_ENABLED',
			});
		return;
	}
	const size = enabled ? (parseIntEnv(env, 'MARIMOHUB_COMPUTE_WARM_POOL_SIZE') ?? 1) : 1;
	if (!Number.isSafeInteger(size) || size < 0) {
		throw new ConfigError('MARIMOHUB_COMPUTE_WARM_POOL_SIZE must be a nonnegative safe integer', {
			variable: 'MARIMOHUB_COMPUTE_WARM_POOL_SIZE',
		});
	}
	const selection = enabled
		? parseEnum(env, 'MARIMOHUB_COMPUTE_WARM_POOL_PROFILES', {
				allowed: ['default', 'all'] as const,
				fallback: 'default',
			})
		: 'default';
	const creationTimeoutMs = 5 * 60_000;
	const minimumRemainingMs =
		options.sessionMaxLifetimeMs + (options.startupTimeoutMs ?? 120_000) + 10 * 60_000;
	const providerLifetimeMs = support.maxLifetimeMs ?? undefined;
	if (
		enabled &&
		support.maxLifetimeMs !== null &&
		(options.startupTimeoutMs === 0 ||
			!Number.isFinite(providerLifetimeMs) ||
			support.maxLifetimeMs <= minimumRemainingMs + creationTimeoutMs)
	) {
		throw new ConfigError(
			'Warm pools require a finite startup timeout and a provider lifetime longer than the session lifetime plus startup, ten minutes for teardown, and five minutes for warm creation.',
			{ variable: 'MARIMOHUB_COMPUTE_WARM_POOL_ENABLED' },
		);
	}
	const configuration = {
		version: 1,
		backend: options.backend,
		image: options.images[0],
		env: Object.fromEntries(
			Object.entries(env)
				.filter(
					([key]) =>
						(key.startsWith('MARIMOHUB_COMPUTE_') &&
							!key.startsWith('MARIMOHUB_COMPUTE_WARM_POOL_')) ||
						key.startsWith('MARIMOHUB_SANDBOX_') ||
						key.startsWith('MARIMOHUB_SURFACE_') ||
						key === 'MARIMOHUB_SURFACES',
				)
				.sort(([a], [b]) => a.localeCompare(b)),
		),
		provider: support.configuration,
		providerLifetimeMs,
		minimumRemainingMs,
		// Keep the deployed hash format stable; idle policy changes do not change sandbox identity.
		maxIdleMs: 30 * 60_000,
	};
	const configured: readonly { name?: string; resources: ComputeResources }[] =
		options.profiles.profiles.length > 0
			? options.profiles.profiles
			: [{ name: undefined, resources: {} }];
	const appProfiles = options.appProfiles ?? [];
	const candidates =
		selection === 'all'
			? [...configured, ...appProfiles]
			: [...configured.slice(0, 1), ...appProfiles.slice(0, 1)];
	const selected = candidates.filter(
		(profile, index) =>
			candidates.findIndex(
				(candidate) =>
					candidate.name === profile.name &&
					sameComputeResources(candidate.resources, profile.resources),
			) === index,
	);
	const targets = parsePoolTargets(
		enabled ? env.MARIMOHUB_COMPUTE_WARM_POOL_SIZES : undefined,
		selected,
		options.images,
	);
	const profiles = selected.flatMap((profile) =>
		Array.from(targets.get(profile.name)!, ([image, size]) => ({
			...profile,
			image,
			size,
			key: createHash('sha256')
				.update(JSON.stringify({ ...configuration, image }))
				.update(JSON.stringify(profile))
				.digest('hex'),
		})),
	);
	return {
		backend: options.backend,
		config: {
			enabled,
			preconnect: parseBool(env, 'MARIMOHUB_COMPUTE_WARM_POOL_PRECONNECT', true),
			size,
			creationTimeoutMs,
			minimumRemainingMs,
			providerLifetimeMs,
			profiles,
		},
	};
}
