import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createProjectId, createSessionId, ProxyExposure } from '@marimo-hub/core';
import { ConfigError } from './errors';
import { createFromEnv, createFromEnvAsync } from './index';
import { metadataPostgresUrl } from './metadata';
import { makeStorage, makeSandboxBucketConfig } from './storage';
import { resolveSecretFiles } from './secretFiles';

const dir = mkdtempSync(join(tmpdir(), 'hub-secrets-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function secret(name: string, value: string | Uint8Array) {
	const path = join(dir, name);
	writeFileSync(path, value);
	return path;
}

const key = 'MARIMOHUB_STORAGE_S3_SECRET_ACCESS_KEY';
const file = `${key}_FILE`;

describe('file-backed secrets', () => {
	it('pairs a mounted S3 secret with the access key ID and redacts the summary', async () => {
		const env = {
			MARIMOHUB_STORAGE_S3_BUCKET: 'test',
			MARIMOHUB_STORAGE_S3_ACCESS_KEY_ID: 'id',
			[file]: secret('s3', 'mounted-key\r\n'),
			MARIMOHUB_AUTH_BACKEND: 'dev',
			MARIMOHUB_COMPUTE_BACKEND: 'none',
		};
		const deps = await createFromEnvAsync(env);
		expect(deps.sandbox.bucket.credentials).toEqual({
			accessKeyId: 'id',
			secretAccessKey: 'mounted-key',
		});
		const settings = deps.configSummary?.groups.flatMap((g) => g.settings);
		expect(settings?.find((s) => s.key === key)).toMatchObject({
			secret: true,
			set: true,
			value: null,
		});
		expect(JSON.stringify(settings)).not.toContain('mounted-key');
		expect(env).not.toHaveProperty(key);
		expect(env).toHaveProperty(file);
	});

	it.each([file, 'MARIMOHUB_STORAGE_S3_ACCESS_KEY_ID_FILE'])(
		'rejects %s without its matching credential',
		(variable) => {
			const env = { [variable]: secret(variable, 'unpaired') };
			expect(() => createFromEnv(env)).toThrow(/Partial S3 credentials/);
			expect(() => makeStorage(env)).toThrow(/Partial S3 credentials/);
		},
	);

	it('preserves multiline values and whitespace except for one final newline', () => {
		const id = 'MARIMOHUB_SOURCE_CONTROL_GITHUB_APP_PRIVATE_KEY';
		const value = '  first\nsecond \n';
		expect(resolveSecretFiles({ [`${id}_FILE`]: secret('pem', `${value}\n`) })[id]).toBe(value);
	});

	it('ignores non-secret settings and unrelated file variables', () => {
		const env = {
			MARIMOHUB_STORAGE_S3_BUCKET_FILE: 'missing',
			MARIMOHUB_COMPUTE_KUBERNETES_POD_TEMPLATE_FILE: 'missing',
			AWS_SHARED_CREDENTIALS_FILE: 'missing',
		};
		expect(resolveSecretFiles(env)).toEqual(env);
	});

	it('only reads the administrative URL when explicitly requested', () => {
		const id = 'MARIMOHUB_METADATA_ADMIN_POSTGRES_URL';
		const env = { [`${id}_FILE`]: secret('admin', 'postgres://localhost/hub') };
		expect(resolveSecretFiles(env)).not.toHaveProperty(id);
		expect(metadataPostgresUrl(env, id, true)).toBe('postgres://localhost/hub');
	});

	it('resolves both S3 files when constructing storage directly for recovery', () => {
		const env = {
			MARIMOHUB_STORAGE_S3_BUCKET: 'test',
			MARIMOHUB_STORAGE_S3_ACCESS_KEY_ID_FILE: secret('id', 'id'),
			[file]: secret('recovery', 'recovery-key'),
			MARIMOHUB_AUTH_SESSION_SECRET_FILE: 'missing',
		};
		expect(makeSandboxBucketConfig(env).credentials).toEqual({
			accessKeyId: 'id',
			secretAccessKey: 'recovery-key',
		});
		expect(() => makeStorage(env)).not.toThrow();
		expect(() => makeStorage({ ...env, [file]: 'missing' })).toThrow(ConfigError);
	});

	it('rejects conflicting sources without disclosing either value', () => {
		const env = { [key]: 'inline-key', [file]: secret('conflict', 'file-key') };
		expect(() => createFromEnv(env)).toThrow(
			new ConfigError(`Set only one of ${key} and ${file}.`, { variable: file }),
		);
	});

	it.each([
		['missing file', join(dir, 'missing')],
		['empty path', ''],
		['directory', dir],
		['zero bytes', secret('empty', '')],
		['only whitespace', secret('blank', ' \t\r\n')],
		['invalid UTF-8', secret('invalid', Uint8Array.of(0x61, 0xff))],
	])('rejects %s instead of falling back to ambient credentials', (_, path) => {
		expect(() => resolveSecretFiles({ [file]: path })).toThrow(
			expect.objectContaining({ name: 'ConfigError', opts: { variable: file } }),
		);
	});

	it('does not partially populate the input when the second file fails', async () => {
		const env = {
			MARIMOHUB_STORAGE_S3_ACCESS_KEY_ID_FILE: secret('first', 'id'),
			[file]: join(dir, 'missing-second'),
			MARIMOHUB_COMPUTE_BACKEND: 'library',
		};
		const original = { ...env };
		await expect(createFromEnvAsync(env)).rejects.toMatchObject({
			name: 'ConfigError',
			opts: { variable: file },
		});
		expect(env).toEqual(original);
	});

	it('uses a rotated signing key for new proxy configurations only after reload', async () => {
		const link = join(dir, 'mounted key');
		symlinkSync(secret('target', 'a'.repeat(48)), link);
		const env = {
			MARIMOHUB_AUTH_BACKEND: 'dev',
			MARIMOHUB_COMPUTE_BACKEND: 'none',
			MARIMOHUB_STORAGE_S3_BUCKET: 'test',
			MARIMOHUB_SANDBOX_EXPOSURE: 'proxy',
			MARIMOHUB_AUTH_SESSION_SECRET: '',
			MARIMOHUB_AUTH_SESSION_SECRET_FILE: link,
			MARIMOHUB_INSTANT_NOTEBOOK_PREVIEW: 'true',
			MARIMOHUB_COMPUTE_ASSET_URL: 'https://cdn.example.com/marimo@{version}/dist',
		};
		expect(() => createFromEnv(env)).toThrow('MARIMOHUB_SANDBOX_PROXY_ACK_UNTRUSTED');
		const load = () => {
			const { sandbox } = createFromEnv({ ...env, MARIMOHUB_SANDBOX_PROXY_ACK_UNTRUSTED: 'true' });
			expect(sandbox.exposure).toBeInstanceOf(ProxyExposure);
			return sandbox.exposure as ProxyExposure;
		};
		const route = {
			projectId: createProjectId(),
			sessionId: createSessionId(),
			appBaseUrl: 'https://hub.example.com',
		};
		const loaded = load();
		const original = await loaded.clientUrl(route);
		const replacement = join(dir, 'replacement');
		const rotated = 'rötated 🔑'.repeat(5);
		symlinkSync(secret('rotated', `${rotated}\n`), replacement);
		renameSync(replacement, link);
		expect(await loaded.clientUrl(route)).toBe(original);
		const reloaded = await load().clientUrl(route);
		expect(reloaded).not.toBe(original);
		expect(reloaded).toBe(await new ProxyExposure(rotated).clientUrl(route));
	});

	it('reports invalid structured secrets without exposing the raw file', () => {
		const path = secret('accounts', 'invalid private-token');
		expect(() => createFromEnv({ MARIMOHUB_SERVICE_ACCOUNTS_FILE: path })).toThrow(
			expect.objectContaining({
				opts: expect.objectContaining({ variable: 'MARIMOHUB_SERVICE_ACCOUNTS' }),
				message: expect.not.stringContaining('private-token'),
			}),
		);
	});
});
