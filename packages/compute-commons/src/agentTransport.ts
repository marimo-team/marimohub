import { Agent } from 'undici';
import { AgentHttpError } from './agent';
import { readBoundedStream } from './boundedRead';

// /shell sends headers only after the command exits. Its AbortSignal owns the deadline.
const transportTimeouts = { headersTimeout: 0, bodyTimeout: 0 };
const plainHttp = new Agent(transportTimeouts);

export async function requestSandboxAgent({
	ip,
	port,
	token,
	transport,
	path,
	init = {},
	parse = true,
	timeoutMs,
	maxResponseBytes,
}: {
	ip: string;
	port: number;
	token: string;
	transport: 'http' | 'pod-tls';
	path: string;
	init?: RequestInit;
	parse?: boolean;
	timeoutMs: number;
	maxResponseBytes?: number;
}): Promise<unknown> {
	const headers = new Headers(init.headers);
	headers.set('authorization', `Bearer ${token}`);
	if (init.body !== undefined && !headers.has('content-type'))
		headers.set('content-type', 'application/json');
	const podTLS = transport === 'pod-tls';
	const dispatcher = podTLS
		? new Agent({
				...transportTimeouts,
				connect: {
					minVersion: 'TLSv1.2',
					maxVersion: 'TLSv1.2',
					// This suite authenticates the Pod's key in the handshake and has no X.509 names.
					ciphers: 'ECDHE-PSK-CHACHA20-POLY1305',
					checkServerIdentity: (): undefined => {},
					pskCallback: () => ({ identity: 'marimohub', psk: Buffer.from(token, 'hex') }),
				},
			})
		: plainHttp;
	const requestInit: RequestInit & { dispatcher: Agent } = {
		...init,
		dispatcher,
		redirect: 'error',
		headers,
	};
	if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
		const deadline = AbortSignal.timeout(timeoutMs);
		requestInit.signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
	}
	try {
		const response = await fetch(
			`${podTLS ? 'https' : 'http'}://${ip.includes(':') ? `[${ip}]` : ip}:${port}${path}`,
			requestInit,
		);
		if (!response.ok) {
			await response.body?.cancel();
			throw new AgentHttpError(response.status, `Sandbox agent returned HTTP ${response.status}`);
		}
		if (!parse) {
			await response.body?.cancel();
			return;
		}
		if (maxResponseBytes !== undefined) {
			if (!response.body) throw new Error('Missing agent response');
			return JSON.parse(
				await readBoundedStream(
					response.body,
					maxResponseBytes,
					requestInit.signal ?? new AbortController().signal,
				),
			);
		}
		return await response.json();
	} finally {
		if (podTLS) await dispatcher.destroy();
	}
}
