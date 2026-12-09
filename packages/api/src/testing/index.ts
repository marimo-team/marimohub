import { z } from 'zod';
import { ErrorResponseSchema } from '../shared';
import { validateResponse } from './responseData';
import type { DefaultOperation, Operation, ResponseData, SuccessStatus } from './responseData';
import { expect } from 'vitest';
import { CatalogService, createServices, SessionId } from '@marimo-hub/core';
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
	jwks?: WorkloadIdentityIssuer['jwks'];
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
		},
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

type Decoder<T> = (value: unknown) => T;
type Expected = number | Operation | Decoder<unknown>;
const successEnvelope = z.looseObject({ success: z.literal(true) });
const page = z.object({ items: z.array(z.unknown()), next_cursor: z.string().nullable() });

export function expectOk(res: Response, status?: number): Promise<unknown>;
export function expectOk<T>(res: Response, decode: Decoder<T>, status?: number): Promise<T>;
export function expectOk<K extends DefaultOperation>(
	res: Response,
	operation: K,
): Promise<ResponseData<K, 200>>;
export function expectOk<K extends Operation, S extends SuccessStatus<K>>(
	res: Response,
	operation: K,
	status: S,
): Promise<ResponseData<K, S>>;
export function expectOk(res: Response, expected: Expected = 200, status = 200): Promise<unknown> {
	return readOk(res, expected, status);
}
async function readOk(res: Response, expected: Expected, status: number): Promise<unknown> {
	const code = typeof expected === 'number' ? expected : status;
	expect(res.status).toBe(code);
	const envelope: unknown = await res.json();
	const { data } = successEnvelope.parse(envelope);
	// Preserve extra wire fields so tests can detect leaked data.
	if (typeof expected === 'string') validateResponse(expected, code, envelope);
	return typeof expected === 'function' ? expected(data) : data;
}
export async function expectCreatedSession(response: Response) {
	const session = await expectOk(response, 'sessions.create');
	return { ...session, session_id: SessionId.parse(session.session_id) };
}

export async function expectAppAdmission(response: Response) {
	const session = await expectCreatedSession(response);
	if (!session.app_assignment) throw new Error('Missing app assignment');
	return { ...session, app_assignment: session.app_assignment };
}

type Items<T> = T extends { items: (infer I)[] } ? I[] : never;
export function expectPage(res: Response, status?: number): Promise<unknown[]>;
export function expectPage<T>(res: Response, decodeItem: Decoder<T>, status?: number): Promise<T[]>;
export function expectPage<K extends DefaultOperation>(
	res: Response,
	operation: K,
): Promise<Items<ResponseData<K, 200>>>;
export function expectPage<K extends Operation, S extends SuccessStatus<K>>(
	res: Response,
	operation: K,
	status: S,
): Promise<Items<ResponseData<K, S>>>;
export async function expectPage(
	res: Response,
	expected: Expected = 200,
	status = 200,
): Promise<unknown[]> {
	const { items } = page.parse(
		await readOk(res, typeof expected === 'function' ? status : expected, status),
	);
	return typeof expected === 'function' ? items.map((item) => expected(item)) : items;
}
const errorEnvelope = ErrorResponseSchema.extend({
	error: ErrorResponseSchema.shape.error.loose(),
});
export async function expectError(res: Response, status: number, code?: string) {
	expect(res.status).toBe(status);
	const { error } = errorEnvelope.parse(await res.json());
	if (code) expect(error.code).toBe(code);
	return error;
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
