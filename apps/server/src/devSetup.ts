import { randomBytes, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApiDeps } from '@marimo-hub/api';
import {
	acquireSingletonClaim,
	ensureInitialized,
	mutateObjectWithOutcome,
	releaseSingletonClaim,
	sleep,
	UserId,
	ValidationError,
} from '@marimo-hub/core';
import type { CreateIntegrationInput } from '@marimo-hub/core';
import {
	DEV_INTEGRATION,
	DEV_PROJECT_INTEGRATIONS,
	DEV_SERVICE_INTEGRATIONS,
} from './devIntegrations';
import { devNotebooks } from './devTemplates';
import { scriptedAi } from './devChat';

const DEV_CONTEXT = fileURLToPath(new URL('../../../.context/', import.meta.url));
const DEV_NOTEBOOK_SEED_CLAIM = '_system/dev/local-notebook-seed.json';
const DEV_NOTEBOOK_SEED_LEASE_MS = 30_000;
const DEV_NOTEBOOK_SEED_RENEW_MS = DEV_NOTEBOOK_SEED_LEASE_MS / 3;
const DEV_NOTEBOOK_SEED_WAIT_MS = DEV_NOTEBOOK_SEED_LEASE_MS + 5_000;
const DEV_NOTEBOOK_SEED_POLL_MS = 25;

const DEV_USER = {
	id: UserId.parse('user'),
	email: 'user@localhost',
	name: 'Local Dev Super Admin',
} as const;

function readDevKek(kekPath: string): string {
	const key = readFileSync(kekPath, 'utf8').trim();
	if (!key) throw new Error(`Empty persisted development secrets key at ${kekPath}`);
	return key;
}

function devSecretsKek(durableStorage: boolean, kekPath: string): string {
	if (!durableStorage) return randomBytes(32).toString('base64');
	try {
		return readDevKek(kekPath);
	} catch (error) {
		if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
	}
	mkdirSync(dirname(kekPath), { recursive: true });
	using staging = mkdtempDisposableSync(`${kekPath}-`);
	const stagedKey = join(staging.path, 'key');
	const key = randomBytes(32).toString('base64');
	writeFileSync(stagedKey, `${key}\n`, { mode: 0o600 });
	try {
		// Publish the complete key only if another process hasn't already won.
		linkSync(stagedKey, kekPath);
		return key;
	} catch (error) {
		if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
		return readDevKek(kekPath);
	}
}

function integrationConflict(name: string): string {
	return `An integration named "${name}" already exists at the org level.`;
}

async function hasIntegration(
	integrations: NonNullable<ApiDeps['orgIntegrations']>,
	input: CreateIntegrationInput,
) {
	return (await integrations.list()).some(
		({ kind, name }) => kind === input.kind && name === input.name,
	);
}

async function seedIntegration(
	integrations: NonNullable<ApiDeps['orgIntegrations']>,
	input: CreateIntegrationInput,
): Promise<void> {
	if (await hasIntegration(integrations, input)) return;
	try {
		await integrations.create(input, DEV_USER.id);
	} catch (error) {
		// A concurrent startup may have claimed the name first; only a same-kind
		// duplicate is benign.
		if (
			error instanceof ValidationError &&
			error.message === integrationConflict(input.name) &&
			(await hasIntegration(integrations, input))
		)
			return;
		throw error;
	}
}

function parseSeedClaim(raw: unknown): string | null {
	if (typeof raw !== 'object' || raw === null || !('holder' in raw)) {
		throw new Error('Invalid local development seed claim');
	}
	const holder = raw.holder;
	if (holder === null || typeof holder === 'string') return holder;
	throw new Error('Invalid local development seed claim');
}

function renewSeedHolder(holder: string): string | null {
	const match = /^(\d+):\d+:(.+)$/.exec(holder);
	return match ? `${match[1]}:${Date.now()}:${match[2]}` : null;
}

async function isSeedProcessLive(holder: string): Promise<boolean> {
	const match = /^(\d+):(\d+):/.exec(holder);
	const pid = Number(match?.[1]);
	const claimedAt = Number(match?.[2]);
	const age = Date.now() - claimedAt;
	if (
		!Number.isSafeInteger(pid) ||
		pid <= 0 ||
		!Number.isSafeInteger(claimedAt) ||
		age < 0 ||
		age >= DEV_NOTEBOOK_SEED_LEASE_MS
	)
		return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
	}
}

async function acquireSeedClaim(
	claim: Parameters<typeof acquireSingletonClaim>[0],
	holder: string,
): Promise<void> {
	const deadline = Date.now() + DEV_NOTEBOOK_SEED_WAIT_MS;
	for (;;) {
		if ((await acquireSingletonClaim(claim, holder)).acquired) return;
		const remaining = deadline - Date.now();
		if (remaining <= 0)
			throw new Error('Timed out waiting to seed the local development notebook.');
		await sleep(Math.min(DEV_NOTEBOOK_SEED_POLL_MS, remaining));
	}
}

async function renewSeedClaim(
	deps: Pick<ApiDeps, 'bucket'>,
	holder: string,
): Promise<string | null> {
	const renewed = renewSeedHolder(holder);
	if (!renewed) return null;
	const result = await mutateObjectWithOutcome(
		deps.bucket,
		DEV_NOTEBOOK_SEED_CLAIM,
		(raw) => ({ holder: parseSeedClaim(raw) }),
		(current) => (current.holder === holder ? { holder: renewed } : null),
	);
	return result.written ? renewed : null;
}

async function seedProject(
	{ services, integrations }: Pick<ApiDeps, 'services' | 'integrations'>,
	renew: () => Promise<void>,
): Promise<void> {
	const projects = await services.projects.listProjects();
	const project = projects.find(({ name }) => name === 'My Project') ?? projects[0];
	if (!project) return;
	const notebooks = services.notebooks;
	const existing = await notebooks.listNotebooks(project.id);
	for (const { cover, ...input } of devNotebooks) {
		const found = existing.find(({ title }) => title === input.title);
		if (found && (!cover || !found.is_template)) continue;
		await renew();
		const notebook = found ?? (await notebooks.createNotebook(project.id, input, DEV_USER.id));
		if (!cover) continue;
		if (!found) {
			await notebooks.updateNotebook(project.id, notebook.id, { is_template: true }, DEV_USER.id);
		}
		if (!(await notebooks.thumbnails.get(project.id, notebook.id))) {
			await notebooks.thumbnails.setCustom(project.id, notebook.id, readFileSync(cover));
		}
	}
	if (!integrations) return;
	const entries = await integrations.list(project.id);
	for (const input of DEV_PROJECT_INTEGRATIONS) {
		if (entries.some(({ name }) => name === input.name)) continue;
		await renew();
		await integrations.create(project.id, input, DEV_USER.id);
	}
}

async function seedProjectOnce(
	deps: Pick<ApiDeps, 'bucket' | 'services' | 'integrations'>,
): Promise<void> {
	let holder = `${process.pid}:${Date.now()}:${randomUUID()}`;
	const claim = {
		bucket: deps.bucket,
		key: DEV_NOTEBOOK_SEED_CLAIM,
		serialize: (value: string | null) => JSON.stringify({ holder: value }),
		parseHolder: parseSeedClaim,
		isHolderLive: isSeedProcessLive,
	};
	await acquireSeedClaim(claim, holder);
	let renewal: Promise<void> | undefined;
	let renewalError: Error | undefined;
	const renew = (): Promise<void> => {
		if (renewal) return renewal;
		const pending = renewSeedClaim(deps, holder).then((next) => {
			if (!next) throw new Error('Lost the local development notebook seed lease.');
			holder = next;
		});
		const tracked = pending
			.catch((error: unknown) => {
				renewalError = error instanceof Error ? error : new Error(String(error));
				throw renewalError;
			})
			.finally(() => {
				if (renewal === tracked) renewal = undefined;
			});
		renewal = tracked;
		return tracked;
	};
	const renewalTimer = setInterval(() => void renew().catch(() => {}), DEV_NOTEBOOK_SEED_RENEW_MS);

	try {
		await seedProject(deps, renew);
		await renewal;
		if (renewalError) throw renewalError;
	} finally {
		clearInterval(renewalTimer);
		await renewal?.catch(() => {});
		await releaseSingletonClaim(claim, holder);
	}
}

export function localDevEnv(
	env: Record<string, string | undefined>,
	contextDir = DEV_CONTEXT,
): Record<string, string | undefined> {
	const durableStorage = env.MARIMOHUB_DEV_PERSIST === 'true';
	return {
		...env,
		MARIMOHUB_SKILLS_DIR:
			env.MARIMOHUB_SKILLS_DIR ??
			fileURLToPath(new URL('../../../scripts/dev-services/skills/', import.meta.url)),
		MARIMOHUB_BROWSER_RUNTIME_URL:
			env.MARIMOHUB_BROWSER_RUNTIME_URL ?? 'https://{id}.wasm.marimo.app/',
		MARIMOHUB_POSTGRES_DATA_ACCESS: env.MARIMOHUB_POSTGRES_DATA_ACCESS ?? 'on',
		MARIMOHUB_POSTGRES_ALLOW_INSECURE_TRANSPORT:
			env.MARIMOHUB_POSTGRES_ALLOW_INSECURE_TRANSPORT ?? 'on',
		MARIMOHUB_STORAGE_BACKEND: durableStorage ? 'fs' : 'memory',
		MARIMOHUB_ALLOW_EPHEMERAL_STORAGE: durableStorage ? 'false' : 'true',
		MARIMOHUB_STORAGE_FS_ROOT: durableStorage ? join(contextDir, 'dev-storage') : undefined,
		MARIMOHUB_PERSIST_WORKSPACE: env.MARIMOHUB_PERSIST_WORKSPACE ?? 'workspace',
		MARIMOHUB_COMPUTE_BACKEND: 'local',
		MARIMOHUB_AUTH_BACKEND: 'dev',
		MARIMOHUB_AUTH_DEV_USER_ID: DEV_USER.id,
		MARIMOHUB_AUTH_DEV_EMAIL: DEV_USER.email,
		MARIMOHUB_AUTH_DEV_NAME: DEV_USER.name,
		MARIMOHUB_SUPER_ADMINS: DEV_USER.email,
		MARIMOHUB_INTEGRATIONS: 'on',
		MARIMOHUB_INTEGRATIONS_PROBE: 'private',
		MARIMOHUB_DATA_BROWSER: 'full',
		MARIMOHUB_DATA_PREVIEW_IMAGE:
			env.MARIMOHUB_DATA_PREVIEW_IMAGE ?? 'ghcr.io/marimo-team/marimo-sandbox:latest',
		MARIMOHUB_SECRETS_KEK:
			env.MARIMOHUB_SECRETS_KEK_FILE === undefined && env.MARIMOHUB_SECRETS_KEK === undefined
				? devSecretsKek(durableStorage, join(contextDir, 'dev-secrets-kek'))
				: env.MARIMOHUB_SECRETS_KEK,
	};
}

export async function seedLocalDev(
	deps: Pick<ApiDeps, 'bucket' | 'orgIntegrations' | 'services' | 'ai' | 'integrations'>,
	env: Record<string, string | undefined> = process.env,
): Promise<void> {
	const integrations = deps.orgIntegrations;
	if (!integrations) throw new Error('Local development integrations are not enabled.');

	await ensureInitialized(deps.bucket, DEV_USER.id);
	if (!deps.ai && !env.MARIMOHUB_AI_BACKEND) deps.ai = scriptedAi();
	await seedProjectOnce(deps);
	await seedIntegration(integrations, DEV_INTEGRATION);

	if (env.MARIMOHUB_DEV_SERVICES?.trim().toLowerCase() === 'off') return;
	await Promise.all(
		DEV_SERVICE_INTEGRATIONS.map(async (input) => {
			const { kind, config } = input;
			const signal = AbortSignal.timeout(1_500);
			const result = await integrations
				.test(
					{ source: 'draft', kind, config },
					{ user_id: DEV_USER.id, user_email: DEV_USER.email, allow_server_ambient: {}, signal },
					{ signal },
				)
				.catch(() => null);
			if (result?.ok) await seedIntegration(integrations, input);
		}),
	);
}
