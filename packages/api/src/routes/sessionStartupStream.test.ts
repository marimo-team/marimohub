import { afterEach, expect, it, vi } from 'vitest';
import { makeSession } from '@marimo-hub/core/testing';
import type { SandboxStartupSnapshot } from '@marimo-hub/core/ports/sandbox';
import { sessionStartupStream } from './sessionStartupStream';
import type { SessionCreateResult } from './sessionStart';

const session = makeSession();
const result: SessionCreateResult = {
	session_id: session.session_id,
	notebook_id: session.notebook_id,
	project_id: session.project_id,
	status: 'running',
	started_at: session.started_at,
	last_heartbeat: session.last_heartbeat,
	mode: 'edit',
	reused: false,
	can: { attach: true, stop: true },
};
const progress = (detail: string) => ({
	phase: 'allocating' as const,
	detail,
	started_at: new Date().toISOString(),
	attempt: 1,
	observed: ['allocating' as const],
});
const safeError = () => ({ code: 'INTERNAL_ERROR', message: 'Startup failed', status: 500 });
async function pendingStart(signal?: AbortSignal) {
	const finish = Promise.withResolvers<SessionCreateResult>();
	let report!: (progress: SandboxStartupSnapshot) => void;
	const stream = sessionStartupStream(
		({ onAuthorized, onProgress }) => {
			report = onProgress;
			onAuthorized();
			return finish.promise;
		},
		safeError,
		signal,
	);
	await stream.started;
	return { stream, finish, report };
}

afterEach(() => vi.useRealTimers());

it('streams a final coalesced detail and keepalives during a five-minute start', async () => {
	vi.useFakeTimers();
	const { stream, finish, report } = await pendingStart();
	const reader = stream.response.body!.getReader();
	const read = async () => new TextDecoder().decode((await reader.read()).value);
	expect(await read()).toContain(': connected');
	report(progress('Queued'));
	expect(await read()).toContain('Queued');
	report(progress('Pulling image'));
	const detail = read();
	await vi.advanceTimersByTimeAsync(1000);
	expect(await detail).toContain('Pulling image');
	for (let elapsed = 0; elapsed < 300_000; elapsed += 15_000) {
		const heartbeat = read();
		await vi.advanceTimersByTimeAsync(15_000);
		expect(await heartbeat).toContain(': keepalive');
	}
	finish.resolve(result);
	await stream.done;
	expect(await read()).toContain('event: result');
	expect((await reader.read()).done).toBe(true);
	expect(vi.getTimerCount()).toBe(0);
});

it('bounds slow-client buffering and completes provisioning without waiting for a reader', async () => {
	const stream = sessionStartupStream(async ({ onAuthorized, onProgress }) => {
		onAuthorized();
		for (let i = 0; i < 10_000; i++) onProgress(progress(`update ${i}`));
		return result;
	}, safeError);
	await stream.started;
	await stream.done;
	const body = await stream.response.text();
	expect(body.match(/event: progress/g)).toHaveLength(1);
	expect(body).toContain('update 9999');
	expect(body).toContain('event: result');
});

it('disconnect stops observation but leaves the start running', async () => {
	vi.useFakeTimers();
	const { stream, finish } = await pendingStart();
	await stream.response.body!.cancel();
	expect(vi.getTimerCount()).toBe(0);
	finish.resolve(result);
	await expect(stream.done).resolves.toBeUndefined();
});

it('rejects before authorization and sends only safe errors after authorization', async () => {
	const early = sessionStartupStream(async () => {
		throw new Error('Private cluster name');
	}, safeError);
	await expect(early.started).rejects.toThrow('Private cluster name');
	await early.done;
	const late = sessionStartupStream(async ({ onAuthorized }) => {
		onAuthorized();
		throw new Error('Private cluster name');
	}, safeError);
	await late.started;
	const body = await late.response.text();
	expect(body).toContain('event: error');
	expect(body).toContain('Startup failed');
	expect(body).not.toContain('Private cluster name');
});

it('request abort ends observation without aborting the start', async () => {
	vi.useFakeTimers();
	const request = new AbortController();
	const { stream, finish } = await pendingStart(request.signal);
	const reader = stream.response.body!.getReader();
	await reader.read();
	request.abort();
	expect((await reader.read()).done).toBe(true);
	expect(vi.getTimerCount()).toBe(0);
	finish.resolve(result);
	await expect(stream.done).resolves.toBeUndefined();
});

it('expires observation without fabricating a provisioning failure', async () => {
	vi.useFakeTimers();
	const { stream, finish } = await pendingStart();
	await vi.advanceTimersByTimeAsync(30 * 60_000);
	const body = await stream.response.text();
	expect(body).toContain('STREAM_EXPIRED');
	expect(body).not.toContain('event: result');
	expect(vi.getTimerCount()).toBe(0);
	finish.resolve(result);
	await stream.done;
});

it('drops queued progress on failure and closes with exactly one error for a slow reader', async () => {
	vi.useFakeTimers();
	const stream = sessionStartupStream(async ({ onAuthorized, onProgress }) => {
		onAuthorized();
		for (let i = 0; i < 1000; i++) onProgress(progress(`queued ${i}`));
		throw new Error('Private provider failure');
	}, safeError);
	await stream.started;
	await stream.done;
	const body = await stream.response.text();
	expect(body.match(/event: error/g)).toHaveLength(1);
	expect(body).not.toContain('event: progress');
	expect(body).not.toContain('Private provider failure');
	expect(vi.getTimerCount()).toBe(0);
});

it.each(['result', 'error'] as const)(
	'keeps a queued expiry when provisioning later finishes with %s',
	async (outcome) => {
		vi.useFakeTimers();
		const { stream, finish } = await pendingStart();
		await vi.advanceTimersByTimeAsync(30 * 60_000);
		if (outcome === 'result') finish.resolve(result);
		else finish.reject(new Error('Late failure'));
		await stream.done;
		const body = await stream.response.text();
		expect(body).toContain('STREAM_EXPIRED');
		expect(body.match(/event: error/g)).toHaveLength(1);
		expect(body).not.toContain('event: result');
		expect(vi.getTimerCount()).toBe(0);
	},
);

it.each(['before-authorization', 'after-authorization'] as const)(
	'settles a failure after cancellation %s',
	async (when) => {
		vi.useFakeTimers();
		const request = new AbortController();
		const finish = Promise.withResolvers<SessionCreateResult>();
		let authorize!: () => void;
		const stream = sessionStartupStream(
			({ onAuthorized }) => {
				authorize = onAuthorized;
				return finish.promise;
			},
			safeError,
			request.signal,
		);
		await Promise.resolve();
		if (when === 'before-authorization') request.abort();
		authorize();
		await stream.started;
		await stream.response.body!.cancel();
		request.abort();
		finish.reject(new Error('Failure after disconnect'));
		await expect(stream.done).resolves.toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
	},
);

it('sends phase transitions and replacement attempts without waiting for the detail throttle', async () => {
	vi.useFakeTimers();
	const { stream, finish, report } = await pendingStart();
	const reader = stream.response.body!.getReader();
	await reader.read();
	for (const update of [
		progress('First'),
		{ ...progress('Workspace'), phase: 'workspace' as const },
		{ ...progress('Replacement'), attempt: 2 },
	]) {
		report(update);
		expect(new TextDecoder().decode((await reader.read()).value)).toContain(update.detail);
	}
	await reader.cancel();
	finish.resolve(result);
	await stream.done;
	expect(vi.getTimerCount()).toBe(0);
});

async function announcedStart(options: { authorize?: boolean; signal?: AbortSignal } = {}) {
	const finish = Promise.withResolvers<SessionCreateResult>();
	let announce!: (url: string) => void;
	let authorize!: () => void;
	const stream = sessionStartupStream(
		({ onAuthorized, onEditorPage }) => {
			announce = onEditorPage;
			authorize = onAuthorized;
			if (options.authorize !== false) onAuthorized();
			return finish.promise;
		},
		safeError,
		options.signal,
	);
	await Promise.resolve();
	const reader = stream.response.body!.getReader();
	const read = async () => new TextDecoder().decode((await reader.read()).value);
	const readAll = async () => {
		let body = '';
		for (;;) {
			const next = await reader.read();
			if (next.done) return body;
			body += new TextDecoder().decode(next.value);
		}
	};
	return { stream, finish, announce, authorize, reader, read, readAll };
}
const URL_EVENT = 'event: editor-page\ndata: {"url":"https://hub.example/proxy/token/"}\n\n';

it('sends the editor page URL at once and before the result', async () => {
	const { finish, announce, read, readAll } = await announcedStart();
	expect(await read()).toContain(': connected');
	announce('https://hub.example/proxy/token/');
	expect(await read()).toBe(URL_EVENT);
	finish.resolve(result);
	const rest = await readAll();
	expect(rest).toContain('event: result');
	expect(rest).not.toContain('editor-page');
});

it('holds an early editor page URL until the stream is authorized', async () => {
	vi.useFakeTimers();
	const { finish, announce, authorize, readAll } = await announcedStart({ authorize: false });
	announce('https://hub.example/proxy/token/');
	authorize();
	await vi.advanceTimersByTimeAsync(1000);
	finish.resolve(result);
	const body = await readAll();
	expect(body.indexOf(URL_EVENT)).toBeGreaterThan(-1);
	expect(body.indexOf(URL_EVENT)).toBeLessThan(body.indexOf('event: result'));
});

it('drops an editor page URL that arrives after the result', async () => {
	const { finish, announce, readAll } = await announcedStart();
	finish.resolve(result);
	await finish.promise;
	await Promise.resolve();
	announce('https://hub.example/proxy/token/');
	const body = await readAll();
	expect(body).toContain('event: result');
	expect(body).not.toContain('editor-page');
});

it('drops the editor page URL when startup fails first', async () => {
	const { finish, announce, readAll } = await announcedStart();
	finish.reject(new Error('private provisioning detail'));
	await finish.promise.catch(() => {});
	await Promise.resolve();
	announce('https://hub.example/proxy/token/');
	const body = await readAll();
	expect(body).toContain('event: error');
	expect(body).not.toContain('editor-page');
	expect(body).not.toContain('private provisioning detail');
});

it('ignores an editor page URL after the client disconnects', async () => {
	const controller = new AbortController();
	const { stream, finish, announce } = await announcedStart({ signal: controller.signal });
	controller.abort();
	expect(() => announce('https://hub.example/proxy/token/')).not.toThrow();
	finish.resolve(result);
	await expect(stream.done).resolves.toBeUndefined();
});

it('does not grow the buffer for a reader that stopped reading', async () => {
	const { stream, finish, announce, readAll } = await announcedStart();
	for (let i = 0; i < 1000; i++) announce(`https://hub.example/proxy/token-${i}/`);
	finish.resolve(result);
	await stream.done;
	const body = await readAll();
	expect(body.split('event: editor-page').length - 1).toBeLessThanOrEqual(1);
	expect(body).toContain('event: result');
});
