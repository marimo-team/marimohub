/**
 * WebSocket forwarding for `proxy` sandbox-exposure mode (Node only).
 *
 * marimo's kernel connection is a WebSocket, which `app.fetch` can't proxy on
 * Node, so we hook the raw server's `upgrade` event. The authorization decision is
 * shared with the HTTP path (`authorizeProxyRequest`); the relay is transparent
 * socket piping. Workers proxy WS natively, so this has no counterpart there.
 */
import { MAX_TIMER_DELAY_MS } from '@marimo-hub/core/async';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import {
	authorizeProxyRequest,
	isCredentialHeader,
	UNSAFE_RESPONSE_HEADERS,
} from '@marimo-hub/api';
import type { ApiDeps } from '@marimo-hub/api';
import { logEvent } from './log';

type UpgradeServer = { on(event: 'upgrade', listener: UpgradeListener): unknown };
type UpgradeListener = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void;

/** Reject an upgrade with a minimal HTTP status line, then close the socket. */
function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
	socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
	socket.destroy();
}

/** Build a web `Request` from a Node upgrade request so it can be authorized. */
function toWebRequest(req: http.IncomingMessage): Request {
	const host = req.headers.host ?? 'localhost';
	const headers = new Headers();
	for (const [key, value] of Object.entries(req.headers)) {
		if (value === undefined) continue;
		if (Array.isArray(value)) for (const v of value) headers.append(key, v);
		else headers.set(key, value);
	}
	// Scheme is irrelevant to the authorizer (it reads path + cookies); `http` is fine.
	return new Request(`http://${host}${req.url ?? '/'}`, { method: 'GET', headers });
}

export interface SandboxProxyHandle {
	/** Upgraded sockets keep `server.close()` pending, so shutdown must end them explicitly. */
	destroyAll(): void;
	readonly size: number;
}

/**
 * Attach the `/proxy/<token>/…` WebSocket forwarder. A no-op unless proxy exposure
 * is configured; non-proxy upgrade paths are left for any other WS handling.
 */
export function attachSandboxProxyUpgrade(
	server: UpgradeServer,
	deps: ApiDeps,
): SandboxProxyHandle {
	const sockets = new Set<Duplex>();
	const handle: SandboxProxyHandle = {
		destroyAll() {
			for (const socket of sockets) socket.destroy();
			sockets.clear();
		},
		get size() {
			return sockets.size;
		},
	};
	const track = (socket: Duplex) => {
		sockets.add(socket);
		socket.once('close', () => sockets.delete(socket));
	};
	if (deps.sandbox.exposure?.mode !== 'proxy') return handle;

	server.on('upgrade', (req, clientSocket, head) => {
		clientSocket.on('error', () => clientSocket.destroy());
		track(clientSocket);

		let request: Request;
		try {
			request = toWebRequest(req);
		} catch {
			rejectUpgrade(clientSocket, 400, 'Bad Request');
			return;
		}
		authorizeProxyRequest(request, deps)
			.then((decision) => {
				// `pass` means this isn't a kernel route — leave it for any other handler.
				if (decision.kind === 'pass') return;
				if (decision.kind === 'reject') {
					rejectUpgrade(clientSocket, decision.status, decision.code);
					return;
				}
				const deadline = decision.authorizationDeadline;
				if (deadline !== undefined && deadline <= Date.now()) {
					rejectUpgrade(clientSocket, 410, 'GONE');
					return;
				}

				const target = new URL(decision.targetUrl);
				const lib = target.protocol === 'https:' ? https : http;
				// Rewrite Host + Origin to the kernel so marimo's origin/host check
				// (which would otherwise see the app host) reads the upgrade as
				// same-origin. Hub credentials are stripped via the shared
				// CREDENTIAL_HEADERS denylist — one list for both transports, so the
				// WS path can't drift behind the HTTP one; every other handshake
				// header passes through.
				const forwarded: http.OutgoingHttpHeaders = {};
				for (const [key, value] of Object.entries(req.headers)) {
					if (isCredentialHeader(key, deps.sandbox.credentialHeaders)) continue;
					forwarded[key] = value;
				}
				const headers = {
					...forwarded,
					...(decision.appJobCredential
						? {
								'x-mhub-app-jobs-credential': decision.appJobCredential,
								'x-mhub-app-jobs-url': decision.appJobsEndpoint,
							}
						: {}),
					host: target.host,
					origin: target.origin,
					...(decision.kernelAuthToken
						? { authorization: `Bearer ${decision.kernelAuthToken}` }
						: {}),
				};
				const proxyReq = lib.request({
					protocol: target.protocol,
					hostname: target.hostname,
					port: target.port || (target.protocol === 'https:' ? 443 : 80),
					path: `${target.pathname}${target.search}`,
					method: 'GET',
					headers,
				});
				let kernelSocket: Duplex | undefined;
				let authorizationExpired = false;
				let clientClosed = false;
				let authorizationTimer: ReturnType<typeof setTimeout> | undefined;
				const clearAuthorizationTimer = () => {
					if (authorizationTimer) clearTimeout(authorizationTimer);
					authorizationTimer = undefined;
				};
				const handleClientClose = () => {
					clientClosed = true;
					clearAuthorizationTimer();
					if (!kernelSocket) proxyReq.destroy();
				};
				clientSocket.on('close', handleClientClose);
				if (clientSocket.destroyed) handleClientClose();
				if (deadline !== undefined && !clientClosed) {
					const enforceDeadline = () => {
						const remaining = deadline - Date.now();
						if (remaining > 0) {
							authorizationTimer = setTimeout(
								enforceDeadline,
								Math.min(remaining, MAX_TIMER_DELAY_MS),
							);
							authorizationTimer.unref();
							return;
						}
						authorizationExpired = true;
						authorizationTimer = undefined;
						proxyReq.destroy();
						kernelSocket?.destroy();
						clientSocket.destroy();
					};
					enforceDeadline();
				}

				// Kernel answered without upgrading (e.g. 4xx) — relay the status, close.
				proxyReq.on('response', (proxyRes) => {
					clearAuthorizationTimer();
					rejectUpgrade(clientSocket, proxyRes.statusCode ?? 502, proxyRes.statusMessage ?? '');
					proxyRes.destroy();
				});

				proxyReq.on('upgrade', (proxyRes, connectedKernelSocket, kernelHead) => {
					kernelSocket = connectedKernelSocket;
					track(connectedKernelSocket);
					const statusLine = `HTTP/1.1 ${proxyRes.statusCode} ${proxyRes.statusMessage}`;
					const headerLines: string[] = [statusLine];
					for (const [key, value] of Object.entries(proxyRes.headers)) {
						if (value === undefined) continue;
						if (UNSAFE_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
						if (Array.isArray(value)) for (const v of value) headerLines.push(`${key}: ${v}`);
						else headerLines.push(`${key}: ${value}`);
					}
					clientSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
					if (kernelHead?.length) clientSocket.write(kernelHead);
					if (head?.length) connectedKernelSocket.write(head);

					const teardown = () => {
						clearAuthorizationTimer();
						connectedKernelSocket.destroy();
						clientSocket.destroy();
					};
					connectedKernelSocket.on('error', teardown);
					connectedKernelSocket.on('close', teardown);
					clientSocket.on('close', teardown);
					connectedKernelSocket.pipe(clientSocket);
					clientSocket.pipe(connectedKernelSocket);
				});

				proxyReq.on('error', (err) => {
					clearAuthorizationTimer();
					if (authorizationExpired || clientClosed) return;
					logEvent({
						level: 'warn',
						event: 'sandbox_proxy_ws_upstream_error',
						session_id: decision.sessionId,
						error: err instanceof Error ? err.message : String(err),
					});
					rejectUpgrade(clientSocket, 502, 'Bad Gateway');
				});
				proxyReq.end();
			})
			.catch((err: unknown) => {
				logEvent({
					level: 'error',
					event: 'sandbox_proxy_ws_error',
					error: err instanceof Error ? err.message : String(err),
				});
				rejectUpgrade(clientSocket, 500, 'Internal Server Error');
			});
	});
	return handle;
}
