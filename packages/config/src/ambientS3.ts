import { asRecord } from '@marimo-hub/core/validation';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { isValidS3Bucket } from '@marimo-hub/core';
import type { IntegrationQueryGate } from '@marimo-hub/core';
import { parseBool } from './env';
import type { Env } from './env';

const AMBIENT_S3 = {
	iceberg_rest: {
		optIn: 'MARIMOHUB_DATA_BROWSER_ALLOW_SERVER_AMBIENT_CREDENTIALS',
		auth: 'storage.credentials',
		endpoint: 'storage.endpoint',
		locations: 'storage.broker_read_locations',
	},
	s3: {
		optIn: 'MARIMOHUB_S3_SQL_ALLOW_SERVER_AMBIENT_CREDENTIALS',
		auth: 'auth',
		endpoint: 'endpoint_url',
		locations: 'broker_read_locations',
	},
} as const;
type AmbientKind = keyof typeof AMBIENT_S3;

interface AmbientS3Policy {
	blockedBucket?: string;
}

export interface AmbientS3Access extends AmbientS3Policy {
	credentials: () => Promise<{
		accessKeyId: string;
		secretAccessKey: string;
		sessionToken?: string;
		expiration?: Date;
	}>;
}

export function ambientS3Blocker(
	kind: AmbientKind,
	policy: AmbientS3Policy | undefined,
	{
		endpoint,
		locations,
	}: { endpoint: string | undefined; locations: readonly { bucket: string }[] },
): { field: string; reason: string } | undefined {
	const fields = AMBIENT_S3[kind];
	if (!policy) {
		return {
			field: fields.auth,
			reason: `Ambient credentials use the server’s AWS identity. Ask a deployment administrator to set ${fields.optIn}=true and restart the server. Alternatively, configure static credentials.`,
		};
	}
	if (!isAmbientS3ServiceEndpoint(endpoint)) {
		return {
			field: fields.endpoint,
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
			field: fields.locations,
			reason:
				'Ambient SQL requires ordinary S3 bucket names in read locations. Access-point aliases and directory buckets are not supported.',
		};
	}
	if (locations.some(({ bucket }) => bucket === policy.blockedBucket)) {
		return {
			field: fields.locations,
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

function policyFromEnv(env: Env, kind: AmbientKind): AmbientS3Policy | undefined {
	if (!parseBool(env, AMBIENT_S3[kind].optIn)) return;
	return { blockedBucket: env.MARIMOHUB_STORAGE_S3_BUCKET };
}

export function ambientS3FromEnv(env: Env, kind: AmbientKind): AmbientS3Access | undefined {
	const policy = policyFromEnv(env, kind);
	return policy && { ...policy, credentials: defaultProvider() };
}

export function ambientS3QueryGate(env: Env): IntegrationQueryGate {
	const policies = {
		s3: policyFromEnv(env, 's3'),
		iceberg_rest: policyFromEnv(env, 'iceberg_rest'),
	};
	return ({ kind, config }) => {
		if (kind !== 'iceberg_rest' && kind !== 's3') return;
		const storage = kind === 's3' ? asRecord(config) : asRecord(asRecord(config)?.storage);
		if (!storage) return;
		if (kind === 'iceberg_rest' && (storage.scheme !== 's3' || storage.anonymous)) return;
		const auth = kind === 's3' ? storage.auth : storage.credentials;
		if (asRecord(auth)?.method !== 'ambient') return;
		const endpoint = kind === 's3' ? storage.endpoint_url : storage.endpoint;
		const locations = storage.broker_read_locations;
		const blocker = ambientS3Blocker(kind, policies[kind], {
			endpoint: typeof endpoint === 'string' ? endpoint : undefined,
			locations: Array.isArray(locations)
				? locations.map((location) => {
						const bucket = asRecord(location)?.bucket;
						return { bucket: typeof bucket === 'string' ? bucket : '' };
					})
				: [],
		});
		if (blocker)
			return {
				id: 'ambient-s3-access',
				label: 'Allow server ambient S3 credentials',
				ready: false,
				...blocker,
			};
	};
}
