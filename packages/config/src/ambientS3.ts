import { asRecord } from '@marimo-hub/core/validation';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { isValidS3Bucket } from '@marimo-hub/core';
import type { IntegrationQueryGate } from '@marimo-hub/core';
import { parseBool } from './env';
import type { Env } from './env';

const OPT_IN = {
	iceberg_rest: 'MARIMOHUB_DATA_BROWSER_ALLOW_SERVER_AMBIENT_CREDENTIALS',
	s3: 'MARIMOHUB_S3_SQL_ALLOW_SERVER_AMBIENT_CREDENTIALS',
} as const;
type AmbientKind = keyof typeof OPT_IN;

export interface AmbientS3Access {
	credentials: () => Promise<{
		accessKeyId: string;
		secretAccessKey: string;
		sessionToken?: string;
		expiration?: Date;
	}>;
	blockedBucket?: string;
}

export function ambientS3Blocker(
	kind: AmbientKind,
	enabled: boolean,
	blockedBucket: string | undefined,
	locations: readonly { bucket: string }[],
	endpoint: string | undefined,
): { field: string; reason: string } | undefined {
	if (!enabled) {
		return {
			field: kind === 's3' ? 'auth' : 'storage.credentials',
			reason: `Ambient credentials use the server’s AWS identity. Ask a deployment administrator to set ${OPT_IN[kind]}=true and restart the server. Alternatively, configure static credentials.`,
		};
	}
	if (!isAmbientS3ServiceEndpoint(endpoint)) {
		return {
			field: kind === 's3' ? 'endpoint_url' : 'storage.endpoint',
			reason:
				'Ambient SQL requires an HTTPS AWS S3 service endpoint, such as https://s3.us-east-1.amazonaws.com. Remove any bucket name from the endpoint. For custom storage endpoints, use static credentials.',
		};
	}
	if (
		locations.length === 0 ||
		locations.some(
			({ bucket }) =>
				!isValidS3Bucket(bucket) || /(?:-s3alias|--ol-s3|--x-s3|--table-s3|\.mrap)$/.test(bucket),
		)
	) {
		return {
			field: kind === 's3' ? 'broker_read_locations' : 'storage.broker_read_locations',
			reason:
				'Ambient SQL requires ordinary S3 bucket names in read locations. Access-point aliases and directory buckets are not supported.',
		};
	}
	if (blockedBucket && locations.some(({ bucket }) => bucket === blockedBucket)) {
		return {
			field: kind === 's3' ? 'broker_read_locations' : 'storage.broker_read_locations',
			reason: 'Control-plane storage is not available through ambient credentials.',
		};
	}
}

// On bucket-qualified hosts, path-style bucket names become object-key prefixes.
function isAmbientS3ServiceEndpoint(value: string | undefined): boolean {
	if (!value) return false;
	try {
		const url = new URL(value);
		return (
			url.protocol === 'https:' &&
			!url.username &&
			!url.password &&
			!url.port &&
			url.pathname === '/' &&
			!url.search &&
			!url.hash &&
			(url.hostname === 's3.amazonaws.com' ||
				/^s3(?:-fips)?\.(?:dualstack\.)?[a-z]{2}(?:-[a-z]+)+-\d+\.amazonaws\.com(?:\.cn)?$/.test(
					url.hostname,
				))
		);
	} catch {
		return false;
	}
}

export function ambientS3FromEnv(env: Env, kind: AmbientKind): AmbientS3Access | undefined {
	if (!parseBool(env, OPT_IN[kind])) return;
	return {
		credentials: defaultProvider(),
		blockedBucket: env.MARIMOHUB_STORAGE_S3_BUCKET,
	};
}

export function ambientS3QueryGate(env: Env): IntegrationQueryGate {
	const enabled = {
		s3: parseBool(env, OPT_IN.s3),
		iceberg_rest: parseBool(env, OPT_IN.iceberg_rest),
	};
	return ({ kind, config }) => {
		if (kind !== 'iceberg_rest' && kind !== 's3') return;
		const storage = kind === 's3' ? asRecord(config) : asRecord(asRecord(config)?.storage);
		if (!storage) return;
		if (kind === 'iceberg_rest' && (storage.scheme !== 's3' || storage.anonymous)) return;
		const auth = kind === 's3' ? storage.auth : storage.credentials;
		if (asRecord(auth)?.method !== 'ambient') return;
		const endpoint = kind === 's3' ? storage.endpoint_url : storage.endpoint;
		const locations = storage.broker_read_locations ?? [];
		const blocker = ambientS3Blocker(
			kind,
			enabled[kind],
			env.MARIMOHUB_STORAGE_S3_BUCKET,
			Array.isArray(locations)
				? locations.map((location) => {
						const bucket = asRecord(location)?.bucket;
						return { bucket: typeof bucket === 'string' ? bucket : '' };
					})
				: [{ bucket: '' }],
			typeof endpoint === 'string' ? endpoint : undefined,
		);
		if (blocker)
			return {
				id: 'ambient-s3-access',
				label: 'Allow server ambient S3 credentials',
				ready: false,
				...blocker,
			};
	};
}
