import { expect } from 'vitest';
import { CatalogService, createServices } from '@marimo-hub/core';
import type {
	AuthenticatedPrincipal,
	Authenticator,
	CredentialBroker,
	FederationTarget,
	SandboxProvider,
	SourceControlPublisher,
	SourceControlReader,
	SourceControlRegistry,
	UserId,
	WorkloadIdentityIssuer,
} from '@marimo-hub/core';
import { ACTOR, MemoryBucket, noopCompute } from '@marimo-hub/core/testing';
import { DEFAULT_JOBS_CONFIG } from '../context';
import type { ApiDeps, ResolvedApiDeps, WifConfig } from '../context';
import { createApi, resolveApiDeps } from '../createApi';

/**
 * Build the `ApiDeps` bundle every API test needs. Defaults to a no-op compute
 * and a deny-all authenticator; `overrides` swaps in a `compute`/`authenticator`
 * (or anything else) per test.
 */
export function makeTestDeps(
	bucket: MemoryBucket,
	overrides: Partial<ApiDeps> = {},
): ResolvedApiDeps {
	const sandbox: ApiDeps['sandbox'] = {
		notebookBridge: {
			launcher: 'marimo-bridge.py',
			files: [
				{ name: 'marimo-bridge.py', content: '# Fake compute does not execute the launcher.' },
			],
		},
		bucket: { name: 'test', endpoint: '' },
		hostname: 'localhost',
		workdir: '/workspace',
		persistWorkspace: 'source',
		...overrides.sandbox,
	};
	return resolveApiDeps({
		services: createServices(bucket, undefined, { sourceControl: overrides.sourceControl }),
		bucket,
		compute: noopCompute,
		authenticator: { authenticate: async () => null },
		// Alive by default so reused sessions resume; override per test for the dead path.
		kernelProbe: async () => 'alive',
		policy: {},
		// On in tests; pass `jobs: undefined` for the off-deployment paths.
		jobs: { ...DEFAULT_JOBS_CONFIG },
		...overrides,
		sandbox,
	});
}

export interface TestWifOptions {
	defaultEnabled?: boolean;
	exchange?: CredentialBroker['exchange'];
	mint?: () => Promise<string>;
	jwks?: () => Promise<unknown>;
	issuerUrl?: string;
	audience?: string;
	storage?: FederationTarget['storage'];
	credentialsEndpoint?: boolean;
}

/** A fresh `WifConfig` per call; the issuer is a stub exposing only `mint` and `jwks`. */
export function makeTestWif(options: TestWifOptions = {}): WifConfig {
	return {
		...(options.credentialsEndpoint
			? { credentialsEndpoint: { keyMaterial: 'test-wif-signing-key' } }
			: {}),
		defaultEnabled: options.defaultEnabled ?? false,
		issuer: {
			mint: options.mint ?? (async () => 'jwt'),
			jwks: options.jwks ?? (async () => ({ keys: [] })),
		} as unknown as WorkloadIdentityIssuer,
		issuerUrl: options.issuerUrl ?? 'https://hub.example.com',
		target: {
			broker: {
				exchange: options.exchange ?? (async () => ({ accessKeyId: 'AK', secretAccessKey: 'SK' })),
			},
			audience: options.audience ?? 'aud',
			storage: options.storage ?? { endpoint: 'https://s3.example.com', region: 'us-east-1' },
		},
	};
}

/**
 * A `SourceControlRegistry` serving the given publisher and/or reader under
 * their own provider ids — the deps stub for change-request and sync tests.
 */
export function stubSourceControl(
	options: { publisher?: SourceControlPublisher; reader?: SourceControlReader } = {},
): SourceControlRegistry {
	const { publisher, reader } = options;
	return {
		assertRepositoryAllowed: () => {},
		getPublisher: (provider) => (provider === publisher?.provider ? publisher : undefined),
		getReader: (provider) => (provider === reader?.provider ? reader : undefined),
		publisherProviders: () => (publisher ? [publisher.provider] : []),
		readerProviders: () => (reader ? [reader.provider] : []),
		pullSourceProviders: () => (reader?.fetchGitDirectory ? [reader.provider] : []),
	};
}

/** A `MemoryBucket` with the catalog initialized (no default project seeded). */
export async function createInitializedBucket(): Promise<MemoryBucket> {
	const bucket = new MemoryBucket();
	await new CatalogService(bucket).initialize(ACTOR);
	return bucket;
}

export interface TestApiOptions {
	/** Shared bucket — pass one to seed fixtures or wire multiple users together. */
	bucket?: MemoryBucket;
	/** The id the stub authenticator returns for every request. Defaults to ACTOR. */
	userId?: UserId;
	/** Compute provider — defaults to `noopCompute`. */
	compute?: SandboxProvider;
	/** Per-user concurrent-session cap to wire into deps (default: unlimited). */
	maxConcurrentSessionsPerUser?: number;
	/** Fields merged over the stub principal, e.g. `groups`, `entitlements`, or `credential`. */
	subject?: Partial<Omit<AuthenticatedPrincipal, 'id'>>;
	/** Arbitrary extra `ApiDeps` overrides (e.g. WIF issuer/broker) merged last. */
	deps?: Partial<ApiDeps>;
}

/**
 * Spin up the REAL `createApi` app over a `MemoryBucket`, authenticated as
 * `userId`. Because it's the production app, the real `onError` mapping, auth
 * guard, and auto-init middleware are all exercised — no mirrored handler to
 * drift. `request` prepends the `/api/v1` mount prefix so callers write paths like
 * `/projects/{pid}`.
 */
export function createTestApi(options: TestApiOptions = {}) {
	const bucket = options.bucket ?? new MemoryBucket();
	const userId = options.userId ?? ACTOR;
	const authenticator: Authenticator = {
		authenticate: async () => ({
			id: userId,
			email: `${userId}@example.com`,
			credential: { kind: 'development' },
			...options.subject,
		}),
	};
	const deps = makeTestDeps(bucket, {
		authenticator,
		...(options.compute ? { compute: options.compute } : {}),
		...(options.maxConcurrentSessionsPerUser !== undefined
			? { policy: { maxConcurrentSessionsPerUser: options.maxConcurrentSessionsPerUser } }
			: {}),
		...options.deps,
	});
	const app = createApi(deps);

	function request(method: string, path: string, body?: unknown, headers?: Record<string, string>) {
		const init: RequestInit = { method };
		const h: Record<string, string> = { ...headers };
		if (body) {
			h['Content-Type'] = 'application/json';
			init.body = JSON.stringify(body);
		}
		if (Object.keys(h).length > 0) init.headers = h;
		return app.request(`/api/v1${path}`, init);
	}

	return { app, bucket, deps, request };
}

/**
 * Assert a `{ success: true, data }` envelope at `status` (default 200) and
 * return `data`.
 */
export async function expectOk<T = any>(res: Response, status = 200): Promise<T> {
	expect(res.status).toBe(status);
	const json = (await res.json()) as { success: boolean; data: T };
	expect(json.success).toBe(true);
	return json.data;
}

/**
 * Assert a paginated `{ success, data: { items, next_cursor } }` envelope and
 * return the `items` array.
 */
export async function expectPage<T = any>(res: Response, status = 200): Promise<T[]> {
	const data = await expectOk<{ items: T[]; next_cursor: string | null }>(res, status);
	return data.items;
}

/**
 * Assert a `{ success: false, error }` envelope at `status`, optionally checking
 * `error.code`. Returns the error object.
 */
export async function expectError(res: Response, status: number, code?: string): Promise<any> {
	expect(res.status).toBe(status);
	const json = (await res.json()) as { success: boolean; error: { code: string } };
	expect(json.success).toBe(false);
	if (code) expect(json.error.code).toBe(code);
	return json.error;
}

interface RequestableApp {
	request(path: string, init?: RequestInit): Response | Promise<Response>;
}

export interface McpRequestBody {
	method: string;
	params?: unknown;
	id?: number | string;
}

export function postMcp(
	app: RequestableApp,
	body: McpRequestBody,
	headers: Record<string, string> = {},
	signal?: AbortSignal,
) {
	return app.request('/mcp', {
		method: 'POST',
		signal,
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			...headers,
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, params: {}, ...body }),
	});
}
