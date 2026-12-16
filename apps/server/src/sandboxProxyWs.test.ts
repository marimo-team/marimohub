import type http from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import type { Duplex } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createInitializedBucket, makeTestDeps } from '@marimo-hub/api/testing';
import { createServices, ProxyExposure, signProxyToken } from '@marimo-hub/core';
import type { Authenticator, UserId } from '@marimo-hub/core';
import { ACTOR, MemoryBucket, TEST_KERNEL_AUTH_TOKEN } from '@marimo-hub/core/testing';
import type { UpgradeListener } from './sandboxProxyWs';
import { attachSandboxProxyUpgrade } from './sandboxProxyWs';

const SECRET = 'a-test-signing-secret-at-least-32-bytes-long!!';

function fakeUpgradeServer() {
	const listeners: UpgradeListener[] = [];
	return { on: (_event: 'upgrade', l: UpgradeListener) => listeners.push(l), listeners };
}

function fakeIncomingMessage(url: string): http.IncomingMessage {
	return { url, headers: { host: 'hub.example.com' } } as unknown as http.IncomingMessage;
}

function authAs(userId: UserId | null): Authenticator {
	return {
		authenticate: async () =>
			userId
				? {
						id: userId,
						email: `${userId}@example.com`,
						credential: { kind: 'development' as const },
					}
				: null,
	};
}

function proxyDeps(bucket = new MemoryBucket()) {
	const deps = makeTestDeps(bucket);
	deps.sandbox.exposure = new ProxyExposure(SECRET);
	return deps;
}

async function startingProxySession(
	options: {
		authorizationExpiresAt?: string;
		kernelAuthToken?: string | null;
	} = {},
) {
	const authorizationExpiresAt =
		options.authorizationExpiresAt ?? new Date(Date.now() + 60_000).toISOString();
	const kernelAuthToken =
		options.kernelAuthToken === undefined ? TEST_KERNEL_AUTH_TOKEN : options.kernelAuthToken;
	const bucket = await createInitializedBucket();
	const services = createServices(bucket);
	const project = await services.projects.createProject({ name: 'Owned', description: 'd' }, ACTOR);
	const pid = project.id;
	const notebook = await services.notebooks.createNotebook(
		pid,
		{ title: 'NB', description: 'd', code: 'import marimo as mo' },
		ACTOR,
	);
	const session = await services.sessions.createSession({
		notebook_id: notebook.id,
		project_id: pid,
		user_id: ACTOR,
		authorization_expires_at: authorizationExpiresAt,
		...(kernelAuthToken !== null ? { kernel_auth_token: kernelAuthToken } : {}),
	});
	const token = await signProxyToken(pid, session.session_id, SECRET);
	const deps = proxyDeps(bucket);
	deps.authenticator = authAs(ACTOR);
	return { deps, token, services, session };
}

async function runningProxySession(
	origin: string,
	options?: Parameters<typeof startingProxySession>[0],
) {
	const fixture = await startingProxySession(options);
	const { session, services } = fixture;
	await services.sessions.setRunning(
		session.project_id,
		session.session_id,
		'/proxy/x/',
		false,
		origin,
	);
	return fixture;
}

/** Collect bytes written to a client socket, in flowing mode. */
function collect(socket: PassThrough): { text(): string } {
	const chunks: Buffer[] = [];
	socket.on('data', (chunk: Buffer) => chunks.push(chunk));
	return { text: () => Buffer.concat(chunks).toString('utf8') };
}

describe('attachSandboxProxyUpgrade', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('is a no-op when sandbox exposure is not proxy mode', async () => {
		const deps = makeTestDeps(new MemoryBucket());
		const server = fakeUpgradeServer();

		attachSandboxProxyUpgrade(server, deps);

		expect(server.listeners).toHaveLength(0);
	});

	it('leaves a non-proxy upgrade path alone (no write, no destroy)', async () => {
		const deps = proxyDeps();
		const server = fakeUpgradeServer();
		const proxy = attachSandboxProxyUpgrade(server, deps);

		const socket = new PassThrough();
		const out = collect(socket);
		server.listeners[0](fakeIncomingMessage('/socket.io/?transport=ws'), socket, Buffer.alloc(0));

		await vi.waitFor(() => expect(proxy.size).toBe(0));
		expect(out.text()).toBe('');
		expect(socket.destroyed).toBe(false);
	});

	it('rejects an invalid token with an HTTP status line and destroys the socket', async () => {
		const deps = proxyDeps();
		const server = fakeUpgradeServer();
		attachSandboxProxyUpgrade(server, deps);

		const socket = new PassThrough();
		const out = collect(socket);
		server.listeners[0](fakeIncomingMessage('/proxy/not-a-real-token/'), socket, Buffer.alloc(0));

		await vi.waitFor(() => expect(socket.destroyed).toBe(true));
		expect(out.text()).toMatch(/^HTTP\/1\.1 403/);
	});

	it('rejects a suspended user with the suspension-specific WebSocket status', async () => {
		const { deps, token } = await runningProxySession('http://127.0.0.1:1');
		await deps.services.identities.upsert({
			id: ACTOR,
			email: `${ACTOR}@example.com`,
			name: 'Actor',
		});
		await deps.services.identities.setSuspension(ACTOR, true);
		const server = fakeUpgradeServer();
		attachSandboxProxyUpgrade(server, deps);
		const socket = new PassThrough();
		const out = collect(socket);

		server.listeners[0](fakeIncomingMessage(`/proxy/${token}/`), socket, Buffer.alloc(0));

		await vi.waitFor(() => expect(socket.destroyed).toBe(true));
		expect(out.text()).toMatch(/^HTTP\/1\.1 403 USER_SUSPENDED/);
	});

	it('stops polling a starting editor after the client disconnects', async () => {
		const { deps, token } = await startingProxySession();
		deps.sandbox.instantNotebookPreview = true;
		const poll = Promise.withResolvers<void>();
		const sleep = vi
			.fn()
			.mockReturnValueOnce(poll.promise)
			.mockRejectedValue(new Error('unexpected poll'));
		deps.sleep = sleep;
		const server = fakeUpgradeServer();
		const proxy = attachSandboxProxyUpgrade(server, deps);
		const socket = new PassThrough();
		server.listeners[0](fakeIncomingMessage(`/proxy/${token}/ws`), socket, Buffer.alloc(0));
		await vi.waitFor(() => expect(sleep).toHaveBeenCalledOnce());
		socket.destroy();
		await vi.waitFor(() => expect(proxy.size).toBe(0));
		poll.resolve();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(sleep).toHaveBeenCalledOnce();
	});

	it('rejects when authorization expires between request validation and the upstream dial', async () => {
		const now = Date.now();
		const deadline = now + 1000;
		const { deps, token } = await runningProxySession('http://127.0.0.1:1', {
			authorizationExpiresAt: new Date(deadline).toISOString(),
		});
		const nowSpy = vi.spyOn(Date, 'now').mockReturnValueOnce(now).mockReturnValue(deadline);
		const server = fakeUpgradeServer();
		attachSandboxProxyUpgrade(server, deps);
		const socket = new PassThrough();
		const out = collect(socket);

		server.listeners[0](fakeIncomingMessage(`/proxy/${token}/`), socket, Buffer.alloc(0));

		await vi.waitFor(() => expect(socket.destroyed).toBe(true));
		expect(out.text()).toMatch(/^HTTP\/1\.1 410/);
		nowSpy.mockRestore();
	});

	it('returns 502 when the upstream dial fails before authorization expires', async () => {
		const { deps, token } = await runningProxySession('http://127.0.0.1:1');
		const server = fakeUpgradeServer();
		attachSandboxProxyUpgrade(server, deps);
		const socket = new PassThrough();
		const out = collect(socket);

		server.listeners[0](fakeIncomingMessage(`/proxy/${token}/`), socket, Buffer.alloc(0));

		await vi.waitFor(() => expect(socket.destroyed).toBe(true));
		expect(out.text()).toMatch(/^HTTP\/1\.1 502/);
	});

	describe('upstream relay', () => {
		let upstream: ReturnType<typeof createServer>;
		let upstreamOrigin: string;
		let lastUpstreamHeaders: http.IncomingHttpHeaders | undefined;
		let lastUpstreamUrl: string | undefined;

		beforeAll(async () => {
			upstream = createServer((req, res) => {
				lastUpstreamHeaders = req.headers;
				lastUpstreamUrl = req.url;
				res.writeHead(404, 'Not Found');
				res.end();
			});
			await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
			upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
		});

		afterAll(() => new Promise<void>((resolve) => upstream.close(() => resolve())));

		it('relays a non-upgrade upstream response and closes the client socket', async () => {
			const { deps, token } = await runningProxySession(upstreamOrigin);
			deps.sandbox.credentialHeaders = ['X-Custom-Assertion', 'AUTHORIZATION'];
			const server = fakeUpgradeServer();
			attachSandboxProxyUpgrade(server, deps);

			const socket = new PassThrough();
			const out = collect(socket);
			// Hub credentials ride the browser's upgrade request. Replace them with the
			// kernel-scoped credential before notebook code can read the headers.
			const req = fakeIncomingMessage(`/proxy/${token}/`);
			req.headers.cookie = 'hub_session=secret';
			req.headers.authorization = 'Bearer mhub_pat_secret';
			req.headers['cf-access-jwt-assertion'] = 'eyJhbGciOiJSUzI1NiJ9.access.jwt';
			req.headers['X-CUSTOM-ASSERTION'] = 'custom-proof';
			req.headers['x-goog-iap-jwt-assertion'] = 'iap-proof';
			req.headers['x-forwarded-user'] = 'private-user';
			req.headers['x-forwarded-email'] = 'private@example.com';
			req.headers['x-custom'] = 'passes';
			lastUpstreamHeaders = undefined;
			server.listeners[0](req, socket, Buffer.alloc(0));

			await vi.waitFor(() => expect(socket.destroyed).toBe(true));
			expect(out.text()).toMatch(/^HTTP\/1\.1 404/);
			expect(lastUpstreamHeaders).toBeDefined();
			expect(lastUpstreamHeaders!.cookie).toBeUndefined();
			expect(lastUpstreamHeaders!.authorization).toBe(`Bearer ${TEST_KERNEL_AUTH_TOKEN}`);
			expect(lastUpstreamHeaders!['cf-access-jwt-assertion']).toBeUndefined();
			expect(lastUpstreamHeaders!['x-custom-assertion']).toBeUndefined();
			expect(lastUpstreamHeaders!['x-goog-iap-jwt-assertion']).toBeUndefined();
			expect(lastUpstreamHeaders!['x-forwarded-user']).toBeUndefined();
			expect(lastUpstreamHeaders!['x-forwarded-email']).toBeUndefined();
			expect(lastUpstreamHeaders!['x-custom']).toBe('passes');
		});

		it('strips caller credentials without adding authorization for a legacy kernel', async () => {
			const { deps, token } = await runningProxySession(upstreamOrigin, {
				kernelAuthToken: null,
			});
			const server = fakeUpgradeServer();
			attachSandboxProxyUpgrade(server, deps);
			const socket = new PassThrough();
			const req = fakeIncomingMessage(`/proxy/${token}/`);
			req.headers.cookie = 'hub_session=secret';
			req.headers.authorization = 'Bearer caller-secret';
			lastUpstreamHeaders = undefined;

			server.listeners[0](req, socket, Buffer.alloc(0));

			await vi.waitFor(() => expect(socket.destroyed).toBe(true));
			expect(lastUpstreamHeaders).toBeDefined();
			expect(lastUpstreamHeaders!.cookie).toBeUndefined();
			expect(lastUpstreamHeaders!.authorization).toBeUndefined();
		});

		it('dials a strip-prefix surface at the path beneath its proxy prefix', async () => {
			const { deps, token, services, session } = await runningProxySession('http://kernel');
			await services.sessions.setSurfaceState(session.project_id, session.session_id, 'vscode', {
				status: 'ready',
				origin_url: upstreamOrigin,
				proxy_path: 'strip-prefix',
			});
			const server = fakeUpgradeServer();
			attachSandboxProxyUpgrade(server, deps);

			const socket = new PassThrough();
			const out = collect(socket);
			lastUpstreamUrl = undefined;
			lastUpstreamHeaders = undefined;
			const req = fakeIncomingMessage(`/surface-proxy/${token}/vscode/stable/out.js?v=1`);
			req.headers.authorization = 'Bearer caller-secret';
			server.listeners[0](req, socket, Buffer.alloc(0));

			await vi.waitFor(() => expect(socket.destroyed).toBe(true));
			expect(out.text()).toMatch(/^HTTP\/1\.1 404/);
			expect(lastUpstreamUrl).toBe('/stable/out.js?v=1');
			expect(lastUpstreamHeaders!.authorization).toBeUndefined();
		});

		it('authenticates a successful kernel upgrade and strips Set-Cookie', async () => {
			// The 101's headers are relayed verbatim, on the app's own origin — so a
			// kernel cookie would overwrite the caller's hub session.
			const upgrader = createServer();
			// An upgraded socket detaches from the server, so keep it to close by hand.
			let upstreamSocket: Duplex | undefined;
			let receivedClientHead = '';
			let receivedAuthorization: string | undefined;
			upgrader.on('upgrade', (req, socket) => {
				upstreamSocket = socket;
				receivedAuthorization = req.headers.authorization;
				socket.on('data', (chunk) => {
					receivedClientHead += chunk.toString();
				});
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\n' +
						'Upgrade: websocket\r\n' +
						'Connection: Upgrade\r\n' +
						'Set-Cookie: mh_session=attacker; Path=/\r\n\r\n',
				);
			});
			await new Promise<void>((resolve) => upgrader.listen(0, '127.0.0.1', resolve));
			const upgraderOrigin = `http://127.0.0.1:${(upgrader.address() as AddressInfo).port}`;

			try {
				const { deps, token } = await runningProxySession(upgraderOrigin);
				const server = fakeUpgradeServer();
				attachSandboxProxyUpgrade(server, deps);

				const socket = new PassThrough();
				const out = collect(socket);
				const req = fakeIncomingMessage(`/proxy/${token}/`);
				req.headers.connection = 'Upgrade';
				req.headers.upgrade = 'websocket';
				server.listeners[0](req, socket, Buffer.from('client-head'));

				await vi.waitFor(() => expect(out.text()).toMatch(/^HTTP\/1\.1 101/));
				expect(receivedAuthorization).toBe(`Bearer ${TEST_KERNEL_AUTH_TOKEN}`);
				expect(out.text().toLowerCase()).not.toContain('set-cookie');
				await vi.waitFor(() => expect(receivedClientHead).toBe('client-head'));
			} finally {
				upstreamSocket?.destroy();
				await new Promise<void>((resolve) => upgrader.close(() => resolve()));
			}
		});

		it.each(['destroyAll', 'natural close'] as const)(
			'forgets a proxied socket pair after %s',
			async (ending) => {
				const upgrader = createServer();
				let upstreamSocket: Duplex | undefined;
				upgrader.on('upgrade', (_req, socket) => {
					upstreamSocket = socket;
					socket.write(
						'HTTP/1.1 101 Switching Protocols\r\n' +
							'Upgrade: websocket\r\n' +
							'Connection: Upgrade\r\n\r\n',
					);
				});
				await new Promise<void>((resolve) => upgrader.listen(0, '127.0.0.1', resolve));
				const upgraderOrigin = `http://127.0.0.1:${(upgrader.address() as AddressInfo).port}`;

				try {
					const { deps, token } = await runningProxySession(upgraderOrigin);
					const server = fakeUpgradeServer();
					const proxy = attachSandboxProxyUpgrade(server, deps);

					const socket = new PassThrough();
					const out = collect(socket);
					const req = fakeIncomingMessage(`/proxy/${token}/`);
					req.headers.connection = 'Upgrade';
					req.headers.upgrade = 'websocket';
					server.listeners[0](req, socket, Buffer.alloc(0));

					await vi.waitFor(() => expect(out.text()).toMatch(/^HTTP\/1\.1 101/));
					expect(proxy.size).toBe(2);
					// The kernel side is half-open after an upgrade, so watch for its FIN.
					const upstreamEnded = new Promise<void>((resolve) => upstreamSocket!.on('end', resolve));
					upstreamSocket!.resume();

					if (ending === 'destroyAll') proxy.destroyAll();
					else socket.destroy();

					await upstreamEnded;
					expect(socket.destroyed).toBe(true);
					await vi.waitFor(() => expect(proxy.size).toBe(0));
				} finally {
					upstreamSocket?.destroy();
					await new Promise<void>((resolve) => upgrader.close(() => resolve()));
				}
			},
		);

		it('closes an upgrade that is still waiting on the kernel at the deadline', async () => {
			const stalled = createServer(() => {});
			await new Promise<void>((resolve) => stalled.listen(0, '127.0.0.1', resolve));
			const stalledOrigin = `http://127.0.0.1:${(stalled.address() as AddressInfo).port}`;

			try {
				const { deps, token } = await runningProxySession(stalledOrigin, {
					authorizationExpiresAt: new Date(Date.now() + 250).toISOString(),
				});
				const server = fakeUpgradeServer();
				attachSandboxProxyUpgrade(server, deps);
				const socket = new PassThrough();

				server.listeners[0](fakeIncomingMessage(`/proxy/${token}/`), socket, Buffer.alloc(0));

				await vi.waitFor(() => expect(socket.destroyed).toBe(true), { timeout: 2000 });
			} finally {
				await new Promise<void>((resolve) => stalled.close(() => resolve()));
			}
		});

		it('destroys a stalled upstream request when the client disconnects', async () => {
			let upstreamRequestStarted = false;
			let upstreamRequestClosed = false;
			const stalled = createServer((req) => {
				upstreamRequestStarted = true;
				req.on('close', () => {
					upstreamRequestClosed = true;
				});
			});
			await new Promise<void>((resolve) => stalled.listen(0, '127.0.0.1', resolve));
			const stalledOrigin = `http://127.0.0.1:${(stalled.address() as AddressInfo).port}`;

			try {
				const { deps, token } = await runningProxySession(stalledOrigin);
				const server = fakeUpgradeServer();
				attachSandboxProxyUpgrade(server, deps);
				const socket = new PassThrough();

				server.listeners[0](fakeIncomingMessage(`/proxy/${token}/`), socket, Buffer.alloc(0));
				await vi.waitFor(() => expect(upstreamRequestStarted).toBe(true));

				socket.destroy();

				await vi.waitFor(() => expect(upstreamRequestClosed).toBe(true));
			} finally {
				stalled.closeAllConnections();
				await new Promise<void>((resolve) => stalled.close(() => resolve()));
			}
		});

		it('keeps a 30-day WebSocket open until the authorization deadline', async () => {
			const upgrader = createServer();
			let upstreamSocket: Duplex | undefined;
			upgrader.on('upgrade', (_req, socket) => {
				upstreamSocket = socket;
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\n' +
						'Upgrade: websocket\r\n' +
						'Connection: Upgrade\r\n\r\n',
				);
			});
			await new Promise<void>((resolve) => upgrader.listen(0, '127.0.0.1', resolve));
			const upgraderOrigin = `http://127.0.0.1:${(upgrader.address() as AddressInfo).port}`;

			try {
				vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
				const deadline = Date.now() + 30 * 86_400_000;
				const { deps, token } = await runningProxySession(upgraderOrigin, {
					authorizationExpiresAt: new Date(deadline).toISOString(),
				});
				const server = fakeUpgradeServer();
				attachSandboxProxyUpgrade(server, deps);

				const socket = new PassThrough();
				const out = collect(socket);
				const req = fakeIncomingMessage(`/proxy/${token}/`);
				req.headers.connection = 'Upgrade';
				req.headers.upgrade = 'websocket';
				server.listeners[0](req, socket, Buffer.alloc(0));

				await vi.waitFor(() => expect(out.text()).toMatch(/^HTTP\/1\.1 101/));
				expect(socket.destroyed).toBe(false);
				await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
				expect(socket.destroyed).toBe(false);
				await vi.advanceTimersByTimeAsync(1);
				expect(socket.destroyed).toBe(true);
			} finally {
				vi.useRealTimers();
				upstreamSocket?.destroy();
				await new Promise<void>((resolve) => upgrader.close(() => resolve()));
			}
		});
	});

	it('hands an unmatched upgrade and its buffered bytes to the configured handler', async () => {
		const server = fakeUpgradeServer();
		const onUnmatched = vi.fn();
		const proxy = attachSandboxProxyUpgrade(server, proxyDeps(), onUnmatched);
		const req = fakeIncomingMessage('/custom');
		const socket = new PassThrough();
		const head = Buffer.from('buffered');
		server.listeners[0](req, socket, head);

		await vi.waitFor(() => expect(onUnmatched).toHaveBeenCalledExactlyOnceWith(req, socket, head));
		expect(proxy.size).toBe(0);
		proxy.destroyAll();
		expect(socket.destroyed).toBe(false);
		socket.destroy();
	});

	it('closes the socket when an async upgrade handoff rejects', async () => {
		const server = fakeUpgradeServer();
		const handoff = Promise.withResolvers<void>();
		const onUnmatched = vi.fn(() => handoff.promise);
		const proxy = attachSandboxProxyUpgrade(server, proxyDeps(), onUnmatched);
		const socket = new PassThrough();
		const out = collect(socket);
		server.listeners[0](fakeIncomingMessage('/custom'), socket, Buffer.alloc(0));

		await vi.waitFor(() => expect(onUnmatched).toHaveBeenCalledOnce());
		expect(proxy.size).toBe(1);
		handoff.reject(new Error('Authentication failed'));

		await vi.waitFor(() => expect(proxy.size).toBe(0));
		expect(socket.destroyed).toBe(true);
		expect(out.text()).toMatch(/^HTTP\/1\.1 500/);
	});

	it('rejects an upgrade with an unparseable Host header instead of throwing synchronously', async () => {
		const server = fakeUpgradeServer();
		attachSandboxProxyUpgrade(server, proxyDeps());
		const socket = new PassThrough();
		const out = collect(socket);
		const req = {
			url: '/proxy/x/',
			headers: { host: 'foo bar' },
		} as unknown as http.IncomingMessage;

		expect(() => server.listeners[0](req, socket, Buffer.alloc(0))).not.toThrow();

		await vi.waitFor(() => expect(socket.destroyed).toBe(true));
		expect(out.text()).toMatch(/^HTTP\/1\.1 400/);
	});
});
