import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ProjectId, NotebookId, JobId, RunId } from '../../ids';
import { fromBase64Url } from '../../internal/base64url';
import { describe, expect, it } from 'vitest';
import type { AuthenticatedPrincipal } from '../../ports/auth';
import type { SandboxInstance, SandboxProvider } from '../../ports/sandbox';
import { ACTOR, makeFakeSandbox } from '../../testing';
import {
	JOB_FOLLOW_CLIENT,
	connectRunSandbox,
	isLiveRun,
	readRunEvents,
	readRunFollowShell,
	signRunFollowToken,
	verifyRunFollowToken,
} from './runFollow';
import type { LiveJobRun } from './runFollow';

const RUN = {
	status: 'running',
	sandbox_id: 'sb-1',
	reconnect_reference: 'ref-1',
	live: { workdir: '/workspace' },
} as unknown as LiveJobRun;

const PRINCIPAL = {
	id: ACTOR,
	email: 'follower@example.com',
	credential: { kind: 'sso' },
} satisfies AuthenticatedPrincipal;

const CLAIMS = {
	principal: PRINCIPAL,
	includeSource: false,
	projectId: ProjectId.create(),
	notebookId: NotebookId.create(),
	jobId: JobId.create(),
	runId: RunId.create(),
	expiresAt: 2_000,
} satisfies Parameters<typeof signRunFollowToken>[0];

function sandboxReplying(stdout: string, success = true): SandboxInstance & { commands: string[] } {
	const { instance } = makeFakeSandbox();
	const commands: string[] = [];
	instance.exec = async (command) => {
		commands.push(command);
		return success
			? { success: true, stdout, stderr: '' }
			: { success: false, stdout: '', stderr: '', error: { code: 'COMMAND_FAILED' } };
	};
	return Object.assign(instance, { commands });
}

describe('isLiveRun', () => {
	it('requires a running run that executes under a host in a known sandbox', () => {
		expect(isLiveRun(RUN)).toBe(true);
		expect(isLiveRun({ ...RUN, status: 'succeeded' })).toBe(false);
		expect(isLiveRun({ ...RUN, live: undefined })).toBe(false);
		expect(isLiveRun({ ...RUN, sandbox_id: undefined })).toBe(false);
	});
});

describe('connectRunSandbox', () => {
	it('attaches by reference and never falls back to create', () => {
		const { instance } = makeFakeSandbox();
		const attached: unknown[] = [];
		const provider = {
			create: () => {
				throw new Error('must not create');
			},
			connectExisting: (id: string, options: unknown) => {
				attached.push([id, options]);
				return instance;
			},
		} as unknown as SandboxProvider;

		expect(connectRunSandbox(provider, RUN)).toBe(instance);
		expect(attached).toEqual([['sb-1', { reconnectReference: 'ref-1' }]]);
		expect(
			connectRunSandbox({ create: provider.create } as unknown as SandboxProvider, RUN),
		).toBeUndefined();
	});
});

describe('live output batches', () => {
	it.each([
		['a repeated ready cursor', 'id: e:0\nevent: ready\ndata: {}\n\n', 'x'.repeat(600)],
		['a multibyte value over the byte limit', '', 'é'.repeat(300)],
	])('substitutes oversized output after %s', async (_, prefix, data) => {
		const output = { output: { id: 'o1', media: { mimetype: 'text/plain', data } } };
		const wire = `${prefix}id: e:1\nevent: output\ndata: ${JSON.stringify(output)}\n\n`;
		const script = `__name__ = 'test'
${JOB_FOLLOW_CLIENT}
import io
BATCH_LIMIT = 512
print(json.dumps(batch(io.BytesIO(sys.argv[1].encode()), snapshot=False)))`;
		const { stdout } = await promisify(execFile)('python3', ['-c', script, wire]);
		const last = JSON.parse(stdout).at(-1);
		expect(last.id).toBe('e:1');
		expect(JSON.parse(last.data).output.media.data).toContain('too large to follow live');
	});
});

describe('readRunEvents', () => {
	it('passes the descriptor and cursor to the in-sandbox client and keeps event data verbatim', async () => {
		const sandbox = sandboxReplying(
			JSON.stringify({ events: [{ event: 'output', id: 'e:2', data: '{"value":NaN}' }] }),
		);

		expect(await readRunEvents(sandbox, RUN, "e:1'; rm -rf /")).toEqual({
			events: [{ event: 'output', id: 'e:2', data: '{"value":NaN}' }],
		});
		expect(sandbox.commands[0]).toContain("'/workspace/__marimo__/.job_host.json'");
		expect(sandbox.commands[0].endsWith(` 'e:1'\\''; rm -rf /'`)).toBe(true);
	});

	it('reports a host that is not serving', async () => {
		expect(await readRunEvents(sandboxReplying('{"gone": true}'), RUN, undefined)).toEqual({
			gone: true,
		});
	});

	it.each(['{"error": true}', 'not json', '{"events": [{"event": ""}]}'])(
		'rejects the malformed reply %s',
		async (stdout) => {
			await expect(readRunEvents(sandboxReplying(stdout), RUN, undefined)).rejects.toMatchObject({
				code: 'SERVICE_UNAVAILABLE',
			});
		},
	);

	it('rejects a failed command', async () => {
		await expect(readRunEvents(sandboxReplying('', false), RUN, undefined)).rejects.toMatchObject({
			code: 'SERVICE_UNAVAILABLE',
		});
	});
});

describe('readRunFollowShell', () => {
	const shell = (body: string) =>
		makeFakeSandbox({ files: { '/workspace/__marimo__/.job_follow.html': body } }).instance;
	const PAGE =
		'<script>{"runtimeConfig": [{"url": "https://marimohub-follow.invalid/runtime", "authToken": "marimohub-follow-token"}]}</script>';

	it('binds the page to the follow endpoint and token without breaking out of its script', async () => {
		const html = await readRunFollowShell(shell(PAGE), RUN, {
			url: 'https://hub.example/api/run-follow/v1',
			token: 'tok"</script><script>alert(1)',
		});

		expect(html).toBe(
			'<script>{"runtimeConfig": [{"url": "https://hub.example/api/run-follow/v1", "authToken": "tok\\"\\u003c/script>\\u003cscript>alert(1)"}]}</script>',
		);
	});

	it('is absent before the host starts and rejects a page without placeholders', async () => {
		const target = { url: 'https://hub.example/f', token: 't' };
		expect(await readRunFollowShell(makeFakeSandbox().instance, RUN, target)).toBeUndefined();
		await expect(readRunFollowShell(shell('<html></html>'), RUN, target)).rejects.toMatchObject({
			code: 'SERVICE_UNAVAILABLE',
		});
	});
});

describe('run follow tokens', () => {
	it('round-trips claims without exposing them in the token', async () => {
		const token = await signRunFollowToken(CLAIMS, 'secret');

		expect(token).toMatch(/^mhub_follow_[A-Za-z0-9_-]+$/);
		expect(
			atob(token.slice('mhub_follow_'.length).replaceAll('-', '+').replaceAll('_', '/')),
		).not.toContain('follower@example.com');
		expect(await verifyRunFollowToken(token, 'secret', 1_000)).toMatchObject({
			audience: 'marimohub:run-follow:v2',
			includeSource: false,
			runId: CLAIMS.runId,
			principal: { email: 'follower@example.com' },
		});
	});

	it('prevents a v1 replica with the same secret from opening an output-only token', async () => {
		const token = await signRunFollowToken(CLAIMS, 'secret');
		const bytes = fromBase64Url(token.slice('mhub_follow_'.length));
		const legacyAudience = 'marimohub:run-follow:v1';
		const encoder = new TextEncoder();
		const digest = await crypto.subtle.digest(
			'SHA-256',
			encoder.encode(`${legacyAudience}:secret`),
		);
		const key = await crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['decrypt']);
		await expect(
			crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: encoder.encode(legacyAudience) },
				key,
				bytes.slice(12),
			),
		).rejects.toMatchObject({ name: 'OperationError' });
	});

	it('rejects expired, tampered, foreign-secret, and malformed tokens', async () => {
		const token = await signRunFollowToken(CLAIMS, 'secret');
		const flipped = `${token.slice(0, -2)}${token.endsWith('AA') ? 'BB' : 'AA'}`;

		expect(await verifyRunFollowToken(token, 'secret', 2_000)).toBeNull();
		expect(await verifyRunFollowToken(flipped, 'secret', 1_000)).toBeNull();
		expect(await verifyRunFollowToken(token, 'other', 1_000)).toBeNull();
		expect(await verifyRunFollowToken('mhub_follow_', 'secret', 1_000)).toBeNull();
		expect(await verifyRunFollowToken('mhub_app_abc', 'secret', 1_000)).toBeNull();
	});
});
