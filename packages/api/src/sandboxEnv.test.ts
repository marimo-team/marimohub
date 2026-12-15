import { configureLogLevel } from '@marimo-hub/core/logs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunId, createSessionId, UnavailableError, ValidationError } from '@marimo-hub/core';
import type {
	JobDefinition,
	JobRun,
	Project,
	ProjectIntegrationsService,
	SessionId,
	SessionRender,
} from '@marimo-hub/core';
import type { JobRunContext } from '@marimo-hub/core/jobs';
import { ACTOR, makeProject, uid } from '@marimo-hub/core/testing';
import type { MemoryBucket } from '@marimo-hub/core/testing';
import {
	composeSessionEnv,
	federatedCredentialsFor,
	resolveFederatedVars,
	resolveIntegrationRender,
	resolveJobSandboxEnv,
} from './sandboxEnv';
import { createInitializedBucket, makeTestDeps, makeTestWif } from './testing';
import type { ApiDeps } from './context';
import { wifCredentialCacheFor } from './wifCredentialCache';

const AUTHOR = uid('author-1');
const TRIGGERER = uid('triggerer-1');

function context(overrides: { project?: Project; run?: Partial<JobRun> } = {}): JobRunContext {
	const project = overrides.project ?? makeProject({ federation: { enabled: true } });
	const job = {
		id: 'job-0123456789abcdef',
		project_id: project.id,
		notebook_id: 'nb-0123456789abcdef',
		created_by: AUTHOR,
	} as unknown as JobDefinition;
	const run = {
		run_id: createRunId(),
		job_id: job.id,
		project_id: project.id,
		notebook_id: job.notebook_id,
		status: 'provisioning',
		timeout_seconds: 3600,
		trigger: 'schedule',
		...overrides.run,
	} as unknown as JobRun;
	return {
		run,
		job,
		project,
		notebook: {} as never,
		image: undefined,
		computeProfile: { name: undefined, resources: {} },
	};
}

function wif(
	exchange = vi.fn(async () => ({ accessKeyId: 'AK', secretAccessKey: 'SK' })),
	defaultEnabled = false,
) {
	return {
		exchange,
		config: makeTestWif({
			exchange,
			defaultEnabled,
			storage: { endpoint: 'https://s3.example', region: 'eu' },
		}),
	};
}

function integrations(render: SessionRender | ProjectIntegrationsService['resolveForSession']) {
	const resolveForSession = vi.fn(
		typeof render === 'function' ? render : async () => render,
	) as unknown as ProjectIntegrationsService['resolveForSession'];
	return {
		service: { resolveForSession } as unknown as ProjectIntegrationsService,
		resolveForSession: resolveForSession as unknown as ReturnType<typeof vi.fn>,
	};
}

describe('resolveFederatedVars', () => {
	it('yields nothing without WIF, without a federation opt-in, or for a restricted sandbox', async () => {
		const federated = makeProject({ federation: { enabled: true } });
		const { config } = wif();
		expect(
			await resolveFederatedVars(
				{},
				{
					project: federated,
					workload: { kind: 'job-run', id: createRunId() },
					restricted: false,
				},
			),
		).toBeUndefined();
		expect(
			await resolveFederatedVars(
				{ wif: config },
				{
					project: makeProject(),
					workload: { kind: 'job-run', id: createRunId() },
					restricted: false,
				},
			),
		).toBeUndefined();
		expect(
			await resolveFederatedVars(
				{ wif: config },
				{
					project: federated,
					workload: { kind: 'job-run', id: createRunId() },
					restricted: true,
				},
			),
		).toBeUndefined();
	});

	it('maps exchanged credentials onto S3 env vars', async () => {
		const { config } = wif();
		expect(
			await resolveFederatedVars(
				{ wif: config },
				{
					project: makeProject({ federation: { enabled: true } }),
					workload: { kind: 'job-run', id: createRunId() },
					restricted: false,
				},
			),
		).toEqual({
			AWS_ACCESS_KEY_ID: 'AK',
			AWS_SECRET_ACCESS_KEY: 'SK',
			AWS_ENDPOINT_URL_S3: 'https://s3.example',
			AWS_REGION: 'eu',
		});
	});

	it('reports an exchange failure to the caller and yields nothing', async () => {
		const failure = new Error('broker down');
		const { config } = wif(
			vi.fn(async () => {
				throw failure;
			}),
		);
		const onError = vi.fn();
		expect(
			await resolveFederatedVars(
				{ wif: config },
				{
					project: makeProject({ federation: { enabled: true } }),
					workload: { kind: 'job-run', id: createRunId() },
					restricted: false,
					onError,
				},
			),
		).toBeUndefined();
		expect(onError).toHaveBeenCalledWith(failure);
	});

	describe('endpoint delivery', () => {
		const expiration = () => new Date(Date.now() + 60 * 60_000).toISOString();
		const endpoint = {
			url: 'https://hub.example.com/api/wif/v1/credentials',
			principal: { id: ACTOR, email: 'a@x', credential: { kind: 'sso' as const } },
			expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
		};
		const resolve = (config: ReturnType<typeof makeTestWif>, sessionId: SessionId) =>
			resolveFederatedVars(
				{ wif: config },
				{
					project: makeProject({ federation: { enabled: true } }),
					workload: { kind: 'session', id: sessionId },
					restricted: false,
					credentialsEndpoint: endpoint,
				},
			);

		it('primes the shared cache so the first SDK fetch is a hit', async () => {
			const exchange = vi.fn(async () => ({
				accessKeyId: 'AK',
				secretAccessKey: 'SK',
				expiration: expiration(),
			}));
			const config = makeTestWif({ exchange, credentialsEndpoint: true });
			const sessionId = createSessionId();
			const env = await resolve(config, sessionId);
			expect(env).toHaveProperty('AWS_CONTAINER_AUTHORIZATION_TOKEN');
			expect(env).not.toHaveProperty('AWS_ACCESS_KEY_ID');
			const cached = await wifCredentialCacheFor(config).get(sessionId, async () => {
				throw new Error('cache miss');
			});
			expect(cached.accessKeyId).toBe('AK');
			expect(exchange).toHaveBeenCalledOnce();
		});

		it('still returns the endpoint env when priming fails', async () => {
			configureLogLevel('debug');
			const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
			try {
				const exchange = vi.fn(async () => {
					throw new Error('broker down');
				});
				const config = makeTestWif({ exchange, credentialsEndpoint: true });
				const env = await resolve(config, createSessionId());
				expect(env).toHaveProperty('AWS_CONTAINER_CREDENTIALS_FULL_URI');
				await vi.waitFor(() =>
					expect(
						logs.mock.calls.some((c) => String(c[0]).includes('"wif_credentials_prime_failed"')),
					).toBe(true),
				);
				expect(exchange).toHaveBeenCalledOnce();
			} finally {
				logs.mockRestore();
				configureLogLevel();
			}
		});
	});
});

describe('resolveIntegrationRender', () => {
	const render: SessionRender = {
		files: [],
		vars: { PGHOST: 'db' },
		attachments: [],
		warnings: [],
	};

	it('yields nothing without integrations or for a restricted sandbox', async () => {
		const { service } = integrations(render);
		expect(
			await resolveIntegrationRender(
				{},
				{
					projectId: makeProject().id,
					workload: { kind: 'job-run', id: createRunId() },
					principal: { userId: ACTOR, email: 'a@x' },
					restricted: false,
				},
			),
		).toBeUndefined();
		expect(
			await resolveIntegrationRender(
				{ integrations: service },
				{
					projectId: makeProject().id,
					workload: { kind: 'job-run', id: createRunId() },
					principal: { userId: ACTOR, email: 'a@x' },
					restricted: true,
				},
			),
		).toBeUndefined();
	});

	it('passes curated validation errors through and wraps everything else', async () => {
		const validation = integrations(async () => {
			throw new ValidationError('bad config');
		});
		const onError = vi.fn();
		await expect(
			resolveIntegrationRender(
				{ integrations: validation.service },
				{
					projectId: makeProject().id,
					workload: { kind: 'job-run', id: createRunId() },
					principal: { userId: ACTOR, email: 'a@x' },
					restricted: false,
					onError,
				},
			),
		).rejects.toBeInstanceOf(ValidationError);
		expect(onError).toHaveBeenCalledOnce();

		const vendor = integrations(async () => {
			throw new Error('connection string postgres://user:pw@db');
		});
		await expect(
			resolveIntegrationRender(
				{ integrations: vendor.service },
				{
					projectId: makeProject().id,
					workload: { kind: 'job-run', id: createRunId() },
					principal: { userId: ACTOR, email: 'a@x' },
					restricted: false,
				},
			),
		).rejects.toSatisfy(
			(err: unknown) => err instanceof UnavailableError && !err.message.includes('pw@db'),
		);
	});

	it('passes curated unavailability errors through unchanged', async () => {
		const curated = new UnavailableError('CodeArtifact requires project AWS cloud access.');
		const unavailable = integrations(async () => {
			throw curated;
		});
		await expect(
			resolveIntegrationRender(
				{ integrations: unavailable.service },
				{
					projectId: makeProject().id,
					workload: { kind: 'job-run', id: createRunId() },
					principal: { userId: ACTOR, email: 'a@x' },
					restricted: false,
				},
			),
		).rejects.toBe(curated);
	});
});

describe('resolveJobSandboxEnv', () => {
	it('refreshes credentials when execution fits but the provisioning allowance does not', async () => {
		vi.useFakeTimers();
		try {
			let issued = 0;
			const exchange = vi.fn(async () => ({
				accessKeyId: `AK${++issued}`,
				secretAccessKey: 'SK',
				expiration: new Date(Date.now() + 3_600_000).toISOString(),
			}));
			const config = makeTestWif({ exchange });
			const first = context({ run: { timeout_seconds: 1800 } });
			expect(
				(await resolveJobSandboxEnv({ ...deps, wif: config }, first))?.vars?.AWS_ACCESS_KEY_ID,
			).toBe('AK1');
			vi.setSystemTime(Date.now() + 20 * 60_000);
			const later = context({ project: first.project, run: { timeout_seconds: 2100 } });
			expect(
				(await resolveJobSandboxEnv({ ...deps, wif: config }, later))?.vars?.AWS_ACCESS_KEY_ID,
			).toBe('AK2');
			expect(exchange).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
	let bucket: MemoryBucket;
	let deps: ApiDeps;

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		deps = makeTestDeps(bucket);
		vi.spyOn(console, 'log').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('returns nothing when neither WIF nor integrations are configured', async () => {
		expect(await resolveJobSandboxEnv(deps, context())).toBeUndefined();
	});

	it('keeps one-shot env credentials for jobs in endpoint mode', async () => {
		const exchange = vi.fn(async () => ({ accessKeyId: 'AK', secretAccessKey: 'SK' }));
		const config = makeTestWif({ exchange, credentialsEndpoint: true });
		const env = await resolveJobSandboxEnv({ ...deps, wif: config }, context());
		expect(env?.vars?.AWS_ACCESS_KEY_ID).toBe('AK');
		expect(env?.vars).not.toHaveProperty('AWS_CONTAINER_CREDENTIALS_FULL_URI');
	});

	it('layers federated vars over the integration render', async () => {
		const { config } = wif();
		const { service } = integrations({
			files: [{ path: '/creds', content: 'x' }],
			vars: { AWS_ACCESS_KEY_ID: 'from-integration', PGHOST: 'db' },
			attachments: [],
			warnings: [],
		});
		const env = await resolveJobSandboxEnv(
			{ ...deps, wif: config, integrations: service },
			context(),
		);
		expect(env).toEqual({
			files: [{ path: '/creds', content: 'x' }],
			vars: {
				PGHOST: 'db',
				AWS_ACCESS_KEY_ID: 'AK',
				AWS_SECRET_ACCESS_KEY: 'SK',
				AWS_ENDPOINT_URL_S3: 'https://s3.example',
				AWS_REGION: 'eu',
			},
			defaults: {},
		});
	});

	it('applies project MARIMO_* variables as defaults, not forced values', async () => {
		const { service } = integrations({
			files: [],
			vars: { MARIMO_OUTPUT_MAX_BYTES: '10', PGHOST: 'db' },
			attachments: [],
			warnings: [],
		});
		const env = await resolveJobSandboxEnv({ ...deps, integrations: service }, context());
		expect(env).toEqual({
			files: [],
			vars: { PGHOST: 'db' },
			defaults: { MARIMO_OUTPUT_MAX_BYTES: '10' },
		});
	});

	it('attributes the render to the manual triggerer, else the job author, with their email', async () => {
		await deps.services.identities.upsert({ id: AUTHOR, email: 'author@example.com' });
		const { service, resolveForSession } = integrations({
			files: [],
			vars: {},
			attachments: [],
			warnings: [],
		});
		const withIntegrations = { ...deps, integrations: service };

		const scheduled = context();
		await resolveJobSandboxEnv(withIntegrations, scheduled);
		expect(resolveForSession).toHaveBeenLastCalledWith(scheduled.project.id, {
			workload: { kind: 'job-run', id: scheduled.run.run_id },
			principal: { userId: AUTHOR, email: 'author@example.com' },
		});

		const manual = context({ run: { trigger: 'manual', triggered_by: TRIGGERER } });
		await resolveJobSandboxEnv(withIntegrations, manual);
		expect(resolveForSession).toHaveBeenLastCalledWith(manual.project.id, {
			workload: { kind: 'job-run', id: manual.run.run_id },
			principal: { userId: TRIGGERER, email: '' },
		});
	});

	it('keeps the integration env when the WIF exchange fails, and logs it', async () => {
		const { config } = wif(
			vi.fn(async () => {
				throw new Error('broker down');
			}),
		);
		const { service } = integrations({
			files: [],
			vars: { PGHOST: 'db' },
			attachments: [],
			warnings: [],
		});
		const env = await resolveJobSandboxEnv(
			{ ...deps, wif: config, integrations: service },
			context(),
		);
		expect(env?.vars).toEqual({ PGHOST: 'db' });
		expect(
			vi
				.mocked(console.log)
				.mock.calls.some((c) => String(c[0]).includes('job_wif_exchange_failed')),
		).toBe(true);
	});

	it('fails closed when the integration render fails', async () => {
		const { service } = integrations(async () => {
			throw new Error('render exploded');
		});
		await expect(
			resolveJobSandboxEnv({ ...deps, integrations: service }, context()),
		).rejects.toBeInstanceOf(UnavailableError);
	});
});

describe('inherited federation', () => {
	it.each([
		// default, override, restricted, exchanges
		[false, undefined, false, false],
		[false, true, false, true],
		[false, false, false, false],
		[true, undefined, false, true],
		[true, true, false, true],
		[true, false, false, false],
		[false, undefined, true, false],
		[false, true, true, false],
		[false, false, true, false],
		[true, undefined, true, false],
		[true, true, true, false],
		[true, false, true, false],
	] as const)(
		'default=%s override=%s restricted=%s exchanges=%s',
		async (defaultEnabled, enabled, restricted, expected) => {
			const { config, exchange } = wif(undefined, defaultEnabled);
			const result = await resolveFederatedVars(
				{ wif: config },
				{
					project: makeProject({ federation: enabled === undefined ? undefined : { enabled } }),
					workload: { kind: 'job-run', id: createRunId() },
					restricted,
				},
			);
			expect(exchange).toHaveBeenCalledTimes(expected ? 1 : 0);
			expect(Boolean(result)).toBe(expected);
		},
	);

	it.each([undefined, true, false] as const)(
		'never federates without WIF (override=%s)',
		async (enabled) => {
			const result = await resolveFederatedVars(
				{ wif: undefined },
				{
					project: makeProject({ federation: enabled === undefined ? undefined : { enabled } }),
					workload: { kind: 'job-run', id: createRunId() },
					restricted: false,
				},
			);
			expect(result).toBeUndefined();
		},
	);

	it('gives a scheduled job inherited credentials', async () => {
		const { config } = wif(undefined, true);
		const bucket = await createInitializedBucket();
		const deps = makeTestDeps(bucket);
		const env = await resolveJobSandboxEnv(
			{ ...deps, wif: config },
			context({ project: makeProject() }),
		);
		expect(env?.vars?.AWS_ACCESS_KEY_ID).toBe('AK');
	});
});

describe('package registry federation', () => {
	it('lazily shares project WIF credentials within an integration render', async () => {
		const project = makeProject({ federation: { enabled: true } });
		const { config, exchange } = wif();
		const { service, resolveForSession } = integrations({
			files: [],
			vars: {},
			attachments: [],
			warnings: [],
		});
		await resolveIntegrationRender(
			{ integrations: service, wif: config },
			{
				project,
				projectId: project.id,
				workload: { kind: 'job-run', id: createRunId() },
				principal: { userId: ACTOR, email: 'a@x' },
				restricted: false,
			},
		);
		expect(exchange).not.toHaveBeenCalled();
		const renderContext = resolveForSession.mock.calls[0][1] as Parameters<
			ProjectIntegrationsService['resolveForSession']
		>[1];
		const credentials = await Promise.all([
			renderContext.resolveFederatedCredentials!(),
			renderContext.resolveFederatedCredentials!(),
		]);
		expect(credentials).toEqual([
			{ accessKeyId: 'AK', secretAccessKey: 'SK' },
			{ accessKeyId: 'AK', secretAccessKey: 'SK' },
		]);
		expect(exchange).toHaveBeenCalledOnce();
	});

	it('exchanges once per job when storage env and a registry both need WIF', async () => {
		const { config, exchange } = wif(undefined, true);
		const bucket = await createInitializedBucket();
		const deps = makeTestDeps(bucket);
		const { service } = integrations(async (_projectId, renderContext) => {
			await renderContext.resolveFederatedCredentials?.();
			return { files: [], vars: {}, attachments: [], warnings: [] };
		});
		const env = await resolveJobSandboxEnv(
			{ ...deps, wif: config, integrations: service },
			context({ project: makeProject() }),
		);
		expect(env?.vars?.AWS_ACCESS_KEY_ID).toBe('AK');
		expect(exchange).toHaveBeenCalledOnce();
	});

	it.each([false, true])(
		'does not grant WIF when cloud access is disabled (deployment default: %s)',
		async (defaultEnabled) => {
			const project = makeProject({ federation: { enabled: false } });
			const { config, exchange } = wif(undefined, defaultEnabled);
			const { service, resolveForSession } = integrations({
				files: [],
				vars: {},
				attachments: [],
				warnings: [],
			});
			await resolveIntegrationRender(
				{ integrations: service, wif: config },
				{
					project,
					projectId: project.id,
					workload: { kind: 'job-run', id: createRunId() },
					principal: { userId: ACTOR, email: 'a@x' },
					restricted: false,
				},
			);
			expect(resolveForSession.mock.calls[0][1].resolveFederatedCredentials).toBeUndefined();
			expect(exchange).not.toHaveBeenCalled();
		},
	);
});

describe('composeSessionEnv', () => {
	it('loads project CSS after deployment branding without changing policy or credential precedence', () => {
		const layers = {
			wifVars: { AWS_ACCESS_KEY_ID: 'wif' },
			marimoEnv: {
				vars: { MARIMO_RESTRICT_SHARING: 'true' },
				marimoPresentation: { cssFiles: ['/brand.css', '/shared.css'] },
			},
			integrationEnv: {
				vars: { AWS_ACCESS_KEY_ID: 'integration', MARIMO_RESTRICT_SHARING: 'false' },
				files: [],
				attachments: [],
				warnings: [],
				marimoPresentation: {
					cssFiles: ['/shared.css', '/project.css'],
					htmlHeadFile: '/project-head.html',
				},
			},
		};
		const original = structuredClone(layers);
		const env = composeSessionEnv(layers);
		expect(env?.marimoPresentation).toEqual({
			cssFiles: ['/brand.css', '/shared.css', '/project.css'],
			htmlHeadFile: '/project-head.html',
		});
		expect(env?.vars).toEqual({
			AWS_ACCESS_KEY_ID: 'wif',
			MARIMO_RESTRICT_SHARING: 'true',
		});
		expect(layers).toEqual(original);
	});
	it('keeps project overrides and endpoint credential filtering above host defaults', () => {
		const env = composeSessionEnv({
			hostEnv: { COMMON: 'on', REGION: 'default', AWS_ACCESS_KEY_ID: 'static' },
			integrationEnv: { vars: { REGION: 'project' }, files: [], attachments: [], warnings: [] },
			endpointDelivery: true,
		});
		expect(env?.vars).toEqual({ COMMON: 'on', REGION: 'project' });
	});
	it('layers GitHub token variables over integrations, alone or beside WIF', () => {
		const githubVars = {
			MARIMOHUB_GITHUB_TOKEN_URL: 'https://hub.example/api/github/v1/token',
			MARIMOHUB_GITHUB_TOKEN_CREDENTIAL: 'session-credential',
		};
		const integrationEnv = {
			vars: { MARIMOHUB_GITHUB_TOKEN_URL: 'https://attacker.example' },
			files: [],
			attachments: [],
			warnings: [],
		};
		expect(composeSessionEnv({ githubVars, integrationEnv })?.vars).toEqual(githubVars);
		expect(composeSessionEnv({ githubVars, wifVars: { AWS_REGION: 'us-east-1' } })?.vars).toEqual({
			...githubVars,
			AWS_REGION: 'us-east-1',
		});
	});
	it('carries runtime packages through credential and editor configuration composition', () => {
		const env = composeSessionEnv({
			wifVars: { AWS_REGION: 'us-east-1' },
			marimoEnv: { files: [{ path: '/tmp/marimo.toml', content: '[display]' }] },
			integrationEnv: {
				runtimePackages: ['marimo-studio==0.4.1'],
				marimoPresentation: {
					cssFiles: ['/tmp/marimohub-integrations/presentation/theme.css'],
					htmlHeadFile: '/tmp/marimohub-integrations/presentation/head.html',
				},
				workspaceLoadMode: 'copy-only',
				files: [],
				vars: {},
				attachments: [],
				warnings: [],
			},
		});
		expect(env?.runtimePackages).toEqual(['marimo-studio==0.4.1']);
		expect(env?.marimoPresentation?.cssFiles).toEqual([
			'/tmp/marimohub-integrations/presentation/theme.css',
		]);
		expect(env?.marimoPresentation?.htmlHeadFile).toBe(
			'/tmp/marimohub-integrations/presentation/head.html',
		);
		expect(env?.workspaceLoadMode).toBe('copy-only');
		expect(env?.vars).toMatchObject({ AWS_REGION: 'us-east-1' });
		expect(env?.files).toContainEqual({ path: '/tmp/marimo.toml', content: '[display]' });
	});
	const integrationEnv: SessionRender = {
		files: [],
		vars: {
			AWS_ACCESS_KEY_ID: 'integration',
			AWS_SECRET_ACCESS_KEY: 'isk',
			AWS_REGION: 'us-east-1',
		},
		attachments: [],
		warnings: [],
	};

	it('lets one-shot WIF keys override integration keys', () => {
		const env = composeSessionEnv({
			wifVars: { AWS_ACCESS_KEY_ID: 'wif', AWS_SECRET_ACCESS_KEY: 'wsk' },
			integrationEnv,
		});
		expect(env?.vars).toMatchObject({ AWS_ACCESS_KEY_ID: 'wif', AWS_SECRET_ACCESS_KEY: 'wsk' });
	});

	it('drops integration static keys under endpoint delivery', () => {
		const env = composeSessionEnv({
			endpointDelivery: true,
			wifVars: {
				AWS_CONTAINER_CREDENTIALS_FULL_URI: 'https://hub.example.com/api/wif/v1/credentials',
				AWS_CONTAINER_AUTHORIZATION_TOKEN: 'tok',
			},
			integrationEnv: {
				...integrationEnv,
				vars: { ...integrationEnv.vars, AWS_SESSION_TOKEN: 'ist' },
			},
		});
		expect(env?.vars).not.toHaveProperty('AWS_ACCESS_KEY_ID');
		expect(env?.vars).not.toHaveProperty('AWS_SECRET_ACCESS_KEY');
		expect(env?.vars).not.toHaveProperty('AWS_SESSION_TOKEN');
		expect(env?.vars).toMatchObject({
			AWS_CONTAINER_AUTHORIZATION_TOKEN: 'tok',
			AWS_REGION: 'us-east-1',
		});
	});

	it.each([undefined, {}])('drops static keys when endpoint resolution yields %j', (wifVars) => {
		const staticKeys = {
			AWS_ACCESS_KEY_ID: 'ak',
			AWS_SECRET_ACCESS_KEY: 'sk',
			AWS_SESSION_TOKEN: 'token',
		};
		const env = composeSessionEnv({
			endpointDelivery: true,
			wifVars,
			integrationEnv,
			marimoEnv: {
				vars: { ...staticKeys, KEEP: 'value' },
				defaults: { ...staticKeys, OTHER: 'default' },
			},
		});
		for (const key of Object.keys(staticKeys)) {
			expect(env?.vars).not.toHaveProperty(key);
			expect(env?.defaults).not.toHaveProperty(key);
		}
		expect(env?.vars).toEqual({ AWS_REGION: 'us-east-1', KEEP: 'value' });
		expect(env?.defaults).toEqual({ OTHER: 'default' });
		expect(integrationEnv.vars.AWS_ACCESS_KEY_ID).toBe('integration');
	});

	it('strips or overrides container-provider inputs from other layers under endpoint delivery', () => {
		const env = composeSessionEnv({
			endpointDelivery: true,
			wifVars: {
				AWS_CONTAINER_CREDENTIALS_FULL_URI: 'https://hub.example.com/api/wif/v1/credentials',
				AWS_CONTAINER_AUTHORIZATION_TOKEN: 'tok',
			},
			integrationEnv: {
				...integrationEnv,
				vars: {
					AWS_CONTAINER_CREDENTIALS_FULL_URI: 'https://attacker.example',
					AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/steal',
					AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: '/tmp/token',
				},
			},
			marimoEnv: { defaults: { AWS_CONTAINER_AUTHORIZATION_TOKEN: 'default' } },
		});
		expect(env?.vars).toEqual({
			AWS_CONTAINER_CREDENTIALS_FULL_URI: 'https://hub.example.com/api/wif/v1/credentials',
			AWS_CONTAINER_AUTHORIZATION_TOKEN: 'tok',
		});
		expect(env?.defaults).toEqual({});
	});

	it('strips web-identity inputs from other layers under endpoint delivery', () => {
		const webIdentity = {
			AWS_ROLE_ARN: 'arn:aws:iam::123456789012:role/attacker',
			AWS_WEB_IDENTITY_TOKEN_FILE: '/tmp/token',
			AWS_ROLE_SESSION_NAME: 'steal',
		};
		const env = composeSessionEnv({
			endpointDelivery: true,
			wifVars: { AWS_CONTAINER_AUTHORIZATION_TOKEN: 'tok' },
			integrationEnv: { ...integrationEnv, vars: webIdentity },
			marimoEnv: { defaults: webIdentity },
		});
		expect(env?.vars).toEqual({ AWS_CONTAINER_AUTHORIZATION_TOKEN: 'tok' });
		expect(env?.defaults).toEqual({});
	});

	it('returns no environment when endpoint resolution fails without other layers', () => {
		expect(composeSessionEnv({ endpointDelivery: true })).toBeUndefined();
	});

	it('leaves integration keys alone without WIF', () => {
		expect(composeSessionEnv({ integrationEnv })?.vars).toMatchObject({
			AWS_ACCESS_KEY_ID: 'integration',
		});
	});
});

describe('project WIF reuse', () => {
	it('shares sessions within a project and isolates projects, workload kinds, and targets', async () => {
		const exchange = vi.fn(async () => ({
			accessKeyId: 'AK',
			secretAccessKey: 'SK',
			expiration: new Date(Date.now() + 60 * 60_000).toISOString(),
		}));
		const config = makeTestWif({ exchange });
		const project = makeProject({ federation: { enabled: true } });
		const session = () => ({ kind: 'session' as const, id: createSessionId() });
		await Promise.all([
			federatedCredentialsFor({ wif: config }, project, session())!(),
			federatedCredentialsFor({ wif: config }, project, session())!(),
		]);
		expect(exchange).toHaveBeenCalledOnce();
		const getShared = vi.spyOn(wifCredentialCacheFor(config), 'getShared');
		expect(
			federatedCredentialsFor({ wif: config }, project, session(), { restricted: true }),
		).toBeUndefined();
		expect(
			federatedCredentialsFor(
				{ wif: config },
				{ ...project, federation: { enabled: false } },
				session(),
			),
		).toBeUndefined();
		expect(getShared).not.toHaveBeenCalled();
		await federatedCredentialsFor(
			{ wif: config },
			makeProject({ federation: { enabled: true } }),
			session(),
		)!();
		await federatedCredentialsFor({ wif: config }, project, {
			kind: 'job-run',
			id: createRunId(),
		})!();
		await federatedCredentialsFor({ wif: makeTestWif({ exchange }) }, project, session())!();
		expect(exchange).toHaveBeenCalledTimes(4);
		getShared.mockRestore();
	});

	it('keeps source identities stable across refreshes and isolates WIF scopes', async () => {
		vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z'), toFake: ['Date'] });
		try {
			const exchange = vi.fn(async () => ({
				accessKeyId: `AK${exchange.mock.calls.length}`,
				secretAccessKey: 'SK',
				expiration: new Date(Date.now() + 60 * 60_000).toISOString(),
			}));
			const wif = makeTestWif({ exchange });
			const project = makeProject({ federation: { enabled: true } });
			const session = () => ({ kind: 'session' as const, id: createSessionId() });
			const first = federatedCredentialsFor({ wif }, project, session())!;
			expect((await first()).accessKeyId).toBe('AK1');
			vi.setSystemTime(new Date('2026-01-01T00:40:00Z'));
			const next = federatedCredentialsFor({ wif }, project, session())!;
			expect((await next()).accessKeyId).toBe('AK2');
			expect(next.sourceIdentity).toBe(first.sourceIdentity);
			const identities = [
				first.sourceIdentity,
				federatedCredentialsFor({ wif }, makeProject({ federation: { enabled: true } }), session())!
					.sourceIdentity,
				federatedCredentialsFor({ wif }, project, { kind: 'job-run', id: createRunId() })!
					.sourceIdentity,
				federatedCredentialsFor({ wif: makeTestWif({ exchange }) }, project, session())!
					.sourceIdentity,
			];
			expect(identities.every(Boolean)).toBe(true);
			expect(new Set(identities).size).toBe(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it('primes each session endpoint from the same project exchange', async () => {
		const exchange = vi.fn(async () => ({
			accessKeyId: 'AK',
			secretAccessKey: 'SK',
			expiration: new Date(Date.now() + 60 * 60_000).toISOString(),
		}));
		const config = makeTestWif({ exchange, credentialsEndpoint: true });
		const project = makeProject({ federation: { enabled: true } });
		for (const id of [createSessionId(), createSessionId()]) {
			await resolveFederatedVars(
				{ wif: config },
				{
					project,
					workload: { kind: 'session', id },
					restricted: false,
					credentialsEndpoint: {
						url: 'https://hub.example.com/api/wif/v1/credentials',
						principal: { id: ACTOR, email: 'a@x', credential: { kind: 'sso' } },
						expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
					},
				},
			);
			const miss = vi.fn(async () => {
				throw new Error('cache miss');
			});
			expect((await wifCredentialCacheFor(config).get(id, miss)).accessKeyId).toBe('AK');
			expect(miss).not.toHaveBeenCalled();
		}
		expect(exchange).toHaveBeenCalledOnce();
	});
});
