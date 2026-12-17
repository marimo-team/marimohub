import type { Bucket, BucketConfig } from '@marimo-hub/core';
// Narrow import (not the `/testing` barrel) so the server bundle doesn't pull in
// the barrel's vitest-dependent test helpers.
import { MemoryBucket } from '@marimo-hub/core/testing/memory-bucket';
import { AzureStorage } from '@marimo-hub/storage-azure';
import { S3Storage } from '@marimo-hub/storage-s3';
import { GcsStorage } from '@marimo-hub/storage-gcs';
import { FsStorage } from '@marimo-hub/storage-fs';
import { parseBool, parseEnumOr, parseIntEnv, requiredVar } from './env';
import type { Env } from './env';
import { ConfigError } from './errors';
import type { LoadedAdapterLibraries } from './library';
import { resolveSecretFiles } from './secretFiles';
import { CONFIG_SPEC } from './spec';

const STORAGE_CONFIG = CONFIG_SPEC.find((g) => g.selector === 'MARIMOHUB_STORAGE_BACKEND');
if (!STORAGE_CONFIG?.selectorDefault) {
	throw new Error('Storage CONFIG_SPEC must define selectorDefault');
}

export const DEFAULT_STORAGE_BACKEND = STORAGE_CONFIG.selectorDefault;

const STORAGE_BACKEND_VALUES = STORAGE_CONFIG.backends.map((b) => b.selectorValue).filter(Boolean);

export function storageBackend(env: Env): string {
	return parseEnumOr(
		env,
		'MARIMOHUB_STORAGE_BACKEND',
		STORAGE_BACKEND_VALUES,
		DEFAULT_STORAGE_BACKEND,
		{
			remediation: 'Supported backends: s3, gcs, azure, fs, library, memory (dev), r2 (Workers).',
			docs: 'docs/configuration.md#storage',
		},
	);
}

function s3Credentials(env: Env, target: 'storage' | 'sandbox') {
	const accessKeyId = env.MARIMOHUB_STORAGE_S3_ACCESS_KEY_ID;
	const secretAccessKey = env.MARIMOHUB_STORAGE_S3_SECRET_ACCESS_KEY;
	if (accessKeyId && secretAccessKey) return { accessKeyId, secretAccessKey };
	if (target === 'sandbox' || (!accessKeyId && !secretAccessKey)) return;
	// Partial credentials would silently select a different identity via the AWS SDK.
	throw new ConfigError(
		'Partial S3 credentials: set both MARIMOHUB_STORAGE_S3_ACCESS_KEY_ID and ' +
			'MARIMOHUB_STORAGE_S3_SECRET_ACCESS_KEY, or neither to use the AWS credential chain.',
		{ variable: 'MARIMOHUB_STORAGE_S3_ACCESS_KEY_ID', docs: 'docs/configuration.md#storage' },
	);
}

// Recovery commands construct storage directly, outside createFromEnv.
export function makeStorage(input: Env, libraries?: LoadedAdapterLibraries): Bucket {
	const env = resolveSecretFiles(input, (id) => id.startsWith('MARIMOHUB_STORAGE_'));
	const backend = storageBackend(env);
	switch (backend) {
		case 's3': {
			const credentials = s3Credentials(env, 'storage');
			const maxSockets = parseIntEnv(env, 'MARIMOHUB_STORAGE_S3_MAX_SOCKETS');
			if (maxSockets !== undefined && (!Number.isSafeInteger(maxSockets) || maxSockets < 1)) {
				throw new ConfigError('MARIMOHUB_STORAGE_S3_MAX_SOCKETS must be a positive safe integer', {
					variable: 'MARIMOHUB_STORAGE_S3_MAX_SOCKETS',
				});
			}
			return new S3Storage({
				directTransfers: parseBool(env, 'MARIMOHUB_STORAGE_S3_DIRECT_TRANSFERS'),
				maxSockets,
				bucket: requiredVar(env, 'MARIMOHUB_STORAGE_S3_BUCKET', {
					remediation:
						'Set it to the name of the bucket that backs the hub (e.g. orgname-marimohub).',
					docs: 'docs/configuration.md#storage',
				}),
				endpoint: env.MARIMOHUB_STORAGE_S3_ENDPOINT,
				region: env.MARIMOHUB_STORAGE_S3_REGION,
				credentials,
				forcePathStyle: parseBool(env, 'MARIMOHUB_STORAGE_S3_FORCE_PATH_STYLE'),
			});
		}
		case 'gcs':
			// Google Cloud Storage via its native JSON API (generation-based CAS).
			// Auth: a service-account key JSON (MARIMOHUB_STORAGE_GCS_SA_KEY) minted
			// into access tokens, or a static MARIMOHUB_STORAGE_GCS_ACCESS_TOKEN.
			return new GcsStorage({
				bucket: requiredVar(env, 'MARIMOHUB_STORAGE_GCS_BUCKET', {
					remediation: 'Set it to the name of the GCS bucket that backs the hub.',
					docs: 'docs/configuration.md#storage',
				}),
				apiEndpoint: env.MARIMOHUB_STORAGE_GCS_API_ENDPOINT,
				serviceAccountKey: env.MARIMOHUB_STORAGE_GCS_SA_KEY,
				accessToken: env.MARIMOHUB_STORAGE_GCS_ACCESS_TOKEN,
			});
		case 'azure': {
			const container = requiredVar(env, 'MARIMOHUB_STORAGE_AZURE_CONTAINER', {
				remediation: 'Set it to the Azure Blob Storage container that backs the hub.',
				docs: 'docs/configuration.md#storage',
			});
			if (
				env.MARIMOHUB_STORAGE_AZURE_CONNECTION_STRING &&
				env.MARIMOHUB_STORAGE_AZURE_ACCOUNT_URL
			) {
				throw new ConfigError(
					'MARIMOHUB_STORAGE_AZURE_CONNECTION_STRING and MARIMOHUB_STORAGE_AZURE_ACCOUNT_URL are mutually exclusive',
					{
						variable: 'MARIMOHUB_STORAGE_AZURE_CONNECTION_STRING',
						remediation: 'Set one Azure authentication mode and remove the other variable.',
						docs: 'docs/configuration.md#storage',
					},
				);
			}
			if (env.MARIMOHUB_STORAGE_AZURE_CONNECTION_STRING) {
				return new AzureStorage({
					container,
					connectionString: env.MARIMOHUB_STORAGE_AZURE_CONNECTION_STRING,
				});
			}
			return new AzureStorage({
				container,
				accountUrl: requiredVar(env, 'MARIMOHUB_STORAGE_AZURE_ACCOUNT_URL', {
					remediation:
						'Set it to the Blob service URL, or provide MARIMOHUB_STORAGE_AZURE_CONNECTION_STRING.',
					docs: 'docs/configuration.md#storage',
				}),
			});
		}
		case 'fs': {
			const root = requiredVar(env, 'MARIMOHUB_STORAGE_FS_ROOT', {
				remediation:
					'Set it to a writable host directory that will hold all hub state (e.g. /var/lib/marimohub/storage).',
				docs: 'docs/configuration.md#storage',
			});
			try {
				return new FsStorage({ root });
			} catch (err) {
				throw new ConfigError(
					`Could not initialize the filesystem storage root "${root}": ${err instanceof Error ? err.message : String(err)}`,
					{ variable: 'MARIMOHUB_STORAGE_FS_ROOT', docs: 'docs/configuration.md#storage' },
				);
			}
		}
		case 'memory':
			// The in-memory bucket is NON-DURABLE — all state is lost on restart. It
			// exists for local dev and tests only. Refuse it unless the operator
			// explicitly opts in, so it can never back a real deployment by accident
			// (the supported durable backends are `s3`, `gcs`, `azure`, and, in Workers, `r2`).
			if (!parseBool(env, 'MARIMOHUB_ALLOW_EPHEMERAL_STORAGE')) {
				throw new ConfigError(
					'MARIMOHUB_STORAGE_BACKEND=memory is non-durable (all state is lost on restart) and is for ' +
						'local dev/tests only. Set MARIMOHUB_ALLOW_EPHEMERAL_STORAGE=true to use it, or choose a ' +
						'durable backend (s3, gcs, azure, fs).',
					{
						variable: 'MARIMOHUB_ALLOW_EPHEMERAL_STORAGE',
						docs: 'docs/configuration.md#storage',
					},
				);
			}
			return new MemoryBucket();
		case 'library':
			if (libraries?.bucket) return libraries.bucket;
			throw new ConfigError(
				'MARIMOHUB_STORAGE_BACKEND=library requires a preloaded adapter; use createFromEnvAsync().',
				{
					variable: 'MARIMOHUB_STORAGE_LIBRARY',
					remediation: 'Use createFromEnvAsync() in the Node server composition root.',
					docs: 'development_docs/ports.md#external-adapter-libraries',
				},
			);
		case 'r2':
			throw new ConfigError(
				'MARIMOHUB_STORAGE_BACKEND=r2 requires a Cloudflare R2 binding; wire it in examples/cloudflare-worker.',
				{ variable: 'MARIMOHUB_STORAGE_BACKEND' },
			);
		default:
			throw new ConfigError(`Unknown MARIMOHUB_STORAGE_BACKEND: ${backend}`, {
				variable: 'MARIMOHUB_STORAGE_BACKEND',
				remediation: 'Supported backends: s3, gcs, azure, fs, library, memory (dev), r2 (Workers).',
				docs: 'docs/configuration.md#storage',
			});
	}
}

/** The S3 connection info a sandbox uses to read/write notebook files. */
export function makeSandboxBucketConfig(input: Env): BucketConfig {
	const env = resolveSecretFiles(input, (id) => id.startsWith('MARIMOHUB_STORAGE_S3_'));
	return {
		name: env.MARIMOHUB_STORAGE_S3_BUCKET ?? '',
		endpoint: env.MARIMOHUB_STORAGE_S3_ENDPOINT ?? '',
		...(storageBackend(env) === 'library' ? { mountable: false } : {}),
		credentials: s3Credentials(env, 'sandbox'),
	};
}
