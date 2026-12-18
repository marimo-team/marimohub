import { describe, expect, it } from 'vitest';
import { runInNewContext } from 'node:vm';
import {
	generateCompose,
	generateEnv,
	generateHelm,
	generateLibrary,
	resolveValue,
	validateSelection,
} from './generate';
import type { WizardSelection } from './generate';
import { AUTH_WIRING, EXTRA_OPTIONS } from './spec';

class StubProxyHeaderAuthenticator {
	constructor(readonly config: Record<string, unknown>) {}
}

class StubContainerCompute {
	constructor(readonly config: Record<string, unknown>) {}
}

function containerLibraryConfig(
	selection: WizardSelection,
	env: Record<string, string | undefined> = {},
): Record<string, unknown> {
	const source = generateLibrary(selection).match(/const compute = ([\s\S]*?);\n/)?.[1];
	if (!source) throw new Error('Missing compute Library wiring.');
	const compute = runInNewContext(`(${source})`, {
		process: { env },
		DockerCompute: StubContainerCompute,
		PodmanCompute: StubContainerCompute,
	}) as StubContainerCompute;
	return compute.config;
}

function proxyHeaderLibraryConfig(
	env: Record<string, string | undefined>,
): Record<string, unknown> {
	const source = AUTH_WIRING['proxy-header']?.rhs(() => '');
	if (!source) throw new Error('Missing proxy-header Library wiring.');
	const authenticator = runInNewContext(`(${source})`, {
		process: { env },
		ProxyHeaderAuthenticator: StubProxyHeaderAuthenticator,
		URL,
	}) as StubProxyHeaderAuthenticator;
	return authenticator.config;
}

const workspace = { MARIMOHUB_PERSIST_WORKSPACE: 'workspace' };

/** Representative backend combinations covering every adapter at least once. */
const CASES: Record<string, WizardSelection> = {
	'default-prod (s3 + modal + oidc)': {
		options: workspace,
		storage: 's3',
		compute: 'modal',
		auth: 'oidc',
		ai: 'none',
	},
	'gcs + kubernetes + oidc, persist workspace': {
		options: workspace,
		storage: 'gcs',
		compute: 'kubernetes',
		auth: 'oidc',
		ai: 'none',
	},
	'azure + kubernetes + oidc': {
		options: workspace,
		storage: 'azure',
		compute: 'kubernetes',
		auth: 'oidc',
		ai: 'none',
	},
	'memory + local + dev (all-local)': {
		options: workspace,
		storage: 'memory',
		compute: 'local',
		auth: 'dev',
		ai: 'none',
	},
	'fs + docker + oidc (single-box)': {
		options: workspace,
		storage: 'fs',
		compute: 'docker',
		auth: 'oidc',
		ai: 'none',
		values: { MARIMOHUB_STORAGE_FS_ROOT: '/var/lib/marimohub/storage' },
	},
	'fs + podman + oidc': {
		options: workspace,
		storage: 'fs',
		compute: 'podman',
		auth: 'oidc',
		ai: 'none',
		values: { MARIMOHUB_STORAGE_FS_ROOT: '/var/lib/marimohub/storage' },
	},
	's3 + coreweave + oidc, custom image': {
		storage: 's3',
		compute: 'coreweave',
		auth: 'oidc',
		ai: 'none',
		options: {
			MARIMOHUB_PERSIST_WORKSPACE: 'source',
			MARIMOHUB_COMPUTE_IMAGE: 'ghcr.io/acme/marimo-sandbox:v1',
		},
	},
	's3 + wandb + oidc': {
		options: workspace,
		storage: 's3',
		compute: 'wandb',
		auth: 'oidc',
		ai: 'none',
		values: { MARIMOHUB_COMPUTE_WANDB_ENTITY: 'my-team' },
	},
	's3 + docker + dev': {
		options: workspace,
		storage: 's3',
		compute: 'docker',
		auth: 'dev',
		ai: 'none',
	},
	's3 + docker + proxy-header': {
		options: workspace,
		storage: 's3',
		compute: 'docker',
		auth: 'proxy-header',
		ai: 'none',
	},
	's3 + e2b + oidc': {
		options: workspace,
		storage: 's3',
		compute: 'e2b',
		auth: 'oidc',
		ai: 'none',
	},
	's3 + none + dev': {
		options: workspace,
		storage: 's3',
		compute: 'none',
		auth: 'dev',
		ai: 'none',
	},
	's3 + modal + oidc, managed ai': {
		options: workspace,
		storage: 's3',
		compute: 'modal',
		auth: 'oidc',
		ai: 'openai-compatible',
		values: { MARIMOHUB_AI_MODEL: 'gpt-4o-mini' },
	},
	's3 + modal + oidc, bedrock ai': {
		options: workspace,
		storage: 's3',
		compute: 'modal',
		auth: 'oidc',
		ai: 'bedrock',
		values: {
			MARIMOHUB_AI_MODEL: 'eu.anthropic.claude-opus-4-7',
			MARIMOHUB_AI_AWS_REGION: 'eu-west-1',
		},
	},
	's3 + modal + oidc, value overrides': {
		options: workspace,
		storage: 's3',
		compute: 'modal',
		auth: 'oidc',
		ai: 'none',
		values: {
			MARIMOHUB_STORAGE_S3_BUCKET: 'my-bucket',
			MARIMOHUB_STORAGE_S3_REGION: 'eu-west-1',
			MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS: 'acme.com',
		},
	},
};

describe('config -> code generators', () => {
	it('starts without a persistence choice and explains workspace capture', () => {
		const option = EXTRA_OPTIONS.find((opt) => opt.id === 'MARIMOHUB_PERSIST_WORKSPACE');
		expect(option).toMatchObject({ default: '', required: true, choices: ['workspace', 'source'] });
		for (const phrase of [
			'workspace (recommended)',
			'best-effort',
			'teardown',
			'periodic saves',
			'version history',
			'Notebook readers',
			'.env',
			'Git metadata',
		]) {
			expect(option?.description).toContain(phrase);
		}
	});

	it.each([undefined, '', '  ', 'invalid'])('blocks generation for persistence %j', (mode) => {
		const selection = {
			...CASES['default-prod (s3 + modal + oidc)'],
			options: mode === undefined ? undefined : { MARIMOHUB_PERSIST_WORKSPACE: mode },
		};
		expect(validateSelection(selection)).toMatchObject([{ title: 'Choose workspace persistence' }]);
		for (const generate of [generateEnv, generateCompose, generateHelm, generateLibrary]) {
			expect(() => generate(selection)).toThrow(/Choose workspace or source/);
		}
	});

	for (const [name, sel] of Object.entries(CASES)) {
		describe(name, () => {
			it('.env', () => expect(generateEnv(sel)).toMatchSnapshot());
			it('helm', () => expect(generateHelm(sel)).toMatchSnapshot());
			it('compose', () => expect(generateCompose(sel)).toMatchSnapshot());
			it('library', () => expect(generateLibrary(sel)).toMatchSnapshot());
		});
	}

	it('requires an explicit GitHub Enterprise origin when resolving optional config', () => {
		const variable = 'MARIMOHUB_SOURCE_CONTROL_GITHUB_SERVER_URL';
		const unsetValues: Record<string, string>[] = [{}, { [variable]: '' }, { [variable]: '   ' }];
		for (const values of unsetValues) {
			expect(resolveValue(variable, values)).toBe('');
		}
		expect(resolveValue(variable, { [variable]: ' https://github.enterprise.example ' })).toBe(
			'https://github.enterprise.example',
		);
	});

	it.each([generateEnv, generateHelm, generateCompose])(
		'includes Modal secrets only when explicitly configured in %s',
		(generate) => {
			const selection = CASES['default-prod (s3 + modal + oidc)'];
			expect(generate(selection)).not.toContain('MARIMOHUB_COMPUTE_MODAL_SECRETS');
			const configured = generate({
				...selection,
				values: { MARIMOHUB_COMPUTE_MODAL_SECRETS: 'shared-credentials,huggingface' },
			});
			expect(configured).toContain('MARIMOHUB_COMPUTE_MODAL_SECRETS');
			expect(configured).toContain('shared-credentials,huggingface');
		},
	);

	it.each(['docker', 'podman'])(
		'includes %s owner tags only when explicitly configured',
		(compute) => {
			const key = `MARIMOHUB_COMPUTE_${compute.toUpperCase()}_OWNER_TAG`;
			const selection = { options: workspace, storage: 'fs', compute, auth: 'dev', ai: 'none' };
			for (const generate of [generateEnv, generateHelm, generateCompose]) {
				for (const value of [undefined, '', '   ']) {
					const values = value === undefined ? {} : { [key]: value };
					expect(generate({ ...selection, values })).not.toContain(key);
				}
				const configured = generate({
					...selection,
					values: { [key]: ' hub-dev ' },
				});
				expect(configured).toContain(key);
				expect(configured).toContain('hub-dev');
				expect(configured).not.toContain('hub-prod');
			}
		},
	);

	it.each(['docker', 'podman'])(
		'passes %s owner tags to the generated Library constructor',
		(compute) => {
			const key = `MARIMOHUB_COMPUTE_${compute.toUpperCase()}_OWNER_TAG`;
			const otherKey = `MARIMOHUB_COMPUTE_${compute === 'docker' ? 'PODMAN' : 'DOCKER'}_OWNER_TAG`;
			const selection = { options: workspace, storage: 'fs', compute, auth: 'dev', ai: 'none' };
			for (const value of [undefined, '', '   ']) {
				const values = {
					[otherKey]: 'hub-other',
					...(value === undefined ? {} : { [key]: value }),
				};
				expect(containerLibraryConfig({ ...selection, values }).ownerTag).toBeUndefined();
				expect(
					containerLibraryConfig({ ...selection, values }, { [key]: 'hub-env' }).ownerTag,
				).toBe('hub-env');
			}
			expect(
				containerLibraryConfig(
					{
						...selection,
						values: { [key]: ' hub-dev ', [otherKey]: 'hub-other' },
					},
					{ [key]: 'hub-env' },
				).ownerTag,
			).toBe('hub-dev');
		},
	);

	it('marks unresolved required values and retains useful examples as comments', () => {
		const env = generateEnv(CASES['default-prod (s3 + modal + oidc)']);
		expect(env).toContain('MARIMOHUB_STORAGE_S3_BUCKET=_replace_me_  # e.g. orgname-marimohub');
		expect(env).toContain(
			'MARIMOHUB_COMPUTE_IMAGE=_replace_me_  # e.g. ghcr.io/orgname/marimo-sandbox:latest',
		);
		expect(env).toContain('MARIMOHUB_COMPUTE_MODAL_TOKEN_ID=_replace_me_  # required, secret');
		expect(env).not.toContain('MARIMOHUB_STORAGE_S3_BUCKET=orgname-marimohub');
	});

	it('includes required proxy-header configuration and library wiring', () => {
		const selection = CASES['s3 + docker + proxy-header'];
		expect(generateEnv(selection)).toContain(
			'MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS=_replace_me_  # e.g. example.com,example.org',
		);
		expect(generateHelm(selection)).toContain(
			'MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS: _replace_me_ # e.g. example.com,example.org',
		);
		expect(generateCompose(selection)).toContain(
			'MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS: _replace_me_ # e.g. example.com,example.org',
		);

		const library = generateLibrary(selection);
		expect(library).toContain(
			`import { ProxyHeaderAuthenticator } from '@marimo-hub/auth-proxy-header';`,
		);
		expect(library).toContain(`mode: 'headers'`);
		expect(library).toContain(
			`throw new Error('MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS is required.');`,
		);
		expect(library).toContain('const authRoutes = undefined;');
	});

	it('uses proxy header defaults for an unset or blank Library setting', () => {
		for (const header of [undefined, '', '   ']) {
			const config = proxyHeaderLibraryConfig({
				MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS: 'example.com',
				MARIMOHUB_AUTH_PROXY_HEADER: header,
			});
			expect(config.mode).toBe('headers');
			expect(config.allowedEmailDomains).toEqual(['example.com']);
			expect(config).not.toHaveProperty('headers');
		}
	});

	it('validates custom proxy headers in generated Library wiring', () => {
		expect(
			proxyHeaderLibraryConfig({
				MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS: 'example.com',
				MARIMOHUB_AUTH_PROXY_HEADER: ' X-Auth-Email , X-Auth-Subject ',
			}),
		).toMatchObject({ mode: 'headers', headers: ['X-Auth-Email', 'X-Auth-Subject'] });

		for (const header of ['X-One,X-Two,X-Three', 'X-One,', 'Bad Header']) {
			expect(() =>
				proxyHeaderLibraryConfig({
					MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS: 'example.com',
					MARIMOHUB_AUTH_PROXY_HEADER: header,
				}),
			).toThrow('must contain one or two valid header names');
		}
	});

	it('rejects an empty domain list in generated Library wiring', () => {
		for (const domains of [undefined, '', '   ', ',,,', ' , , ']) {
			expect(() =>
				proxyHeaderLibraryConfig({
					MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS: domains,
				}),
			).toThrow(/MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS/);
		}
	});

	it('generates JWT Library configuration from IAP settings', () => {
		const config = proxyHeaderLibraryConfig({
			MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS: '*',
			MARIMOHUB_AUTH_PROXY_HEADER: ' X-Verified-Assertion ',
			MARIMOHUB_AUTH_PROXY_JWT_AUDIENCE: ' audience ',
			MARIMOHUB_AUTH_PROXY_JWT_ISSUER: ' https://issuer.example.com ',
			MARIMOHUB_AUTH_PROXY_JWKS_URL: ' https://issuer.example.com/jwks ',
		});
		expect(config).toEqual({
			mode: 'jwt',
			audience: 'audience',
			allowedEmailDomains: undefined,
			header: 'X-Verified-Assertion',
			issuer: 'https://issuer.example.com',
			jwksUrl: 'https://issuer.example.com/jwks',
		});
	});

	it('requires a JWT audience when another JWT setting enables JWT mode', () => {
		for (const jwtEnv of [
			{ MARIMOHUB_AUTH_PROXY_JWT_ISSUER: 'https://issuer.example.com' },
			{ MARIMOHUB_AUTH_PROXY_JWKS_URL: 'https://issuer.example.com/jwks' },
		]) {
			expect(() =>
				proxyHeaderLibraryConfig({
					MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS: 'example.com',
					...jwtEnv,
				}),
			).toThrow('MARIMOHUB_AUTH_PROXY_JWT_AUDIENCE is required');
		}
	});

	it('rejects invalid JWT headers and JWKS URLs in generated Library wiring', () => {
		expect(() =>
			proxyHeaderLibraryConfig({
				MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS: 'example.com',
				MARIMOHUB_AUTH_PROXY_JWT_AUDIENCE: 'audience',
				MARIMOHUB_AUTH_PROXY_HEADER: 'X-Assertion,X-Other',
			}),
		).toThrow('must contain one valid JWT assertion header name');

		for (const jwksUrl of [
			'not-a-url',
			'http://issuer.example.com/jwks',
			'https://user:password@issuer.example.com/jwks',
		]) {
			expect(() =>
				proxyHeaderLibraryConfig({
					MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS: 'example.com',
					MARIMOHUB_AUTH_PROXY_JWT_AUDIENCE: 'audience',
					MARIMOHUB_AUTH_PROXY_JWKS_URL: jwksUrl,
				}),
			).toThrow('must be an HTTPS URL without credentials');
		}
	});

	it('leaves compute profiles unset unless explicitly configured', () => {
		const selection = CASES['default-prod (s3 + modal + oidc)'];
		expect(generateEnv(selection)).not.toContain('MARIMOHUB_COMPUTE_PROFILES');
		expect(
			generateEnv({
				...selection,
				values: { MARIMOHUB_COMPUTE_PROFILES: 'small:cpu=1;mem=2Gi' },
			}),
		).toContain('MARIMOHUB_COMPUTE_PROFILES=small:cpu=1;mem=2Gi');
	});

	it('emits an OpenShift default-certificate configuration without a TLS secret', () => {
		const selection: WizardSelection = {
			...CASES['azure + kubernetes + oidc'],
			values: {
				MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_ANNOTATIONS:
					'{"route.openshift.io/termination":"edge"}',
				MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'controller-default',
			},
		};
		const env = generateEnv(selection);
		expect(env).toContain('MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE=controller-default');
		expect(env).toContain(
			'MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_ANNOTATIONS={"route.openshift.io/termination":"edge"}',
		);
		expect(env).not.toContain('MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET');
	});

	it('selects secret mode when a kubernetes TLS secret is provided', () => {
		const selection: WizardSelection = {
			...CASES['azure + kubernetes + oidc'],
			values: { MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET: 'wildcard-cert' },
		};
		const env = generateEnv(selection);
		expect(env).toContain('MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE=secret');
		expect(env).toContain('MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET=wildcard-cert');
		expect(validateSelection(selection)).toEqual([]);
	});

	it('uses runtime ingress validators in generated kubernetes library wiring', () => {
		const library = generateLibrary(CASES['azure + kubernetes + oidc']);
		expect(library).toContain('parseIngressAnnotations(');
		expect(library).toContain('resolveIngressTlsMode(');
		expect(library).not.toContain('JSON.parse(');
	});

	it.each([
		['storage', { ...CASES['default-prod (s3 + modal + oidc)'], storage: 'library' }],
		['compute', { ...CASES['default-prod (s3 + modal + oidc)'], compute: 'library' }],
		[
			'both',
			{
				...CASES['default-prod (s3 + modal + oidc)'],
				storage: 'library',
				compute: 'library',
			},
		],
	] satisfies [string, WizardSelection][])('loads external %s adapters once', (_, selection) => {
		const library = generateLibrary(selection);
		expect(library.match(/loadAdapterLibraries/g)).toHaveLength(2);
		expect(library.match(/await loadAdapterLibraries/g)).toHaveLength(1);
		if (selection.storage === 'library')
			expect(library).toContain('const bucket = externalBucket!;');
		if (selection.compute === 'library')
			expect(library).toContain('const compute = externalCompute!;');
	});

	it('rejects a selection without programmatic wiring', () => {
		expect(() =>
			generateLibrary({
				...CASES['default-prod (s3 + modal + oidc)'],
				compute: 'unknown',
			}),
		).toThrow('No library wiring for s3/unknown/oidc');
	});
});

describe('validateSelection', () => {
	it('flags dev auth, volatile storage, and unisolated/absent compute', () => {
		expect(validateSelection(CASES['memory + local + dev (all-local)'])).toMatchSnapshot();
		expect(validateSelection(CASES['s3 + none + dev'])).toMatchSnapshot();
	});

	it('flags single-replica fs storage', () => {
		expect(validateSelection(CASES['fs + docker + oidc (single-box)'])).toMatchSnapshot();
	});

	it('is silent for a safe production combo', () => {
		expect(validateSelection(CASES['default-prod (s3 + modal + oidc)'])).toEqual([]);
	});

	it('warns that external adapters are trusted in-process code', () => {
		const selection = { ...CASES['default-prod (s3 + modal + oidc)'], storage: 'library' };
		expect(validateSelection(selection)).toEqual([
			expect.objectContaining({
				level: 'warning',
				title: expect.stringMatching(/server privileges/i),
			}),
		]);
	});

	it('flags plaintext or contradictory kubernetes TLS settings', () => {
		const selection = CASES['azure + kubernetes + oidc'];
		expect(
			validateSelection({
				...selection,
				values: { MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'disabled' },
			}),
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ level: 'danger', title: expect.stringMatching(/plaintext/i) }),
				expect.objectContaining({ level: 'danger', title: expect.stringMatching(/scheme/i) }),
			]),
		);
		expect(
			validateSelection({
				...selection,
				values: {
					MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'controller-default',
					MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET: 'wildcard-cert',
				},
			}),
		).toEqual([
			expect.objectContaining({ level: 'danger', title: expect.stringMatching(/conflict/i) }),
		]);
	});

	it('flags incomplete or invalid kubernetes TLS configurations', () => {
		const selection = CASES['azure + kubernetes + oidc'];
		expect(
			validateSelection({
				...selection,
				values: { MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET: 'wildcard-cert' },
			}),
		).toEqual([]);
		for (const [values, title] of [
			[{ MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'secret' }, /secret is missing/i],
			[{ MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'invalid' }, /mode is invalid/i],
			[
				{ MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE: 'http://{id}.{host}' },
				/scheme conflicts/i,
			],
		] as const) {
			expect(validateSelection({ ...selection, values })).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ level: 'danger', title: expect.stringMatching(title) }),
				]),
			);
		}
		expect(
			validateSelection({
				...selection,
				values: { MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE: 'HTTPS://{id}.{host}' },
			}),
		).toEqual([]);
	});
});
