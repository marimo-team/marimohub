import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { expect, it, vi } from 'vitest';
import { requestAgentShell, requestSandboxAgent } from './agentTransport';

it('uses the command deadline even when the default dispatcher would time out awaiting headers', async () => {
	const server = createServer((_req, res) => setTimeout(() => res.end('true'), 2000));
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('missing TCP port');
	const original = getGlobalDispatcher();
	const short = new Agent({ headersTimeout: 10 });
	setGlobalDispatcher(short);
	try {
		const options = {
			transport: 'http' as const,
			ip: '127.0.0.1',
			port: address.port,
			token: 'test',
			path: '/shell',
		};
		await expect(fetch(`http://127.0.0.1:${address.port}/shell`)).rejects.toMatchObject({
			cause: { code: 'UND_ERR_HEADERS_TIMEOUT' },
		});
		const reason = new Error('Cancelled by caller');
		await expect(
			requestSandboxAgent({
				...options,
				init: { signal: AbortSignal.abort(reason) },
				timeoutMs: 4000,
			}),
		).rejects.toThrow(reason.message);
		await expect(requestSandboxAgent({ ...options, timeoutMs: 4000 })).resolves.toBe(true);
		await expect(requestSandboxAgent({ ...options, timeoutMs: 20 })).rejects.toHaveProperty(
			'name',
			'TimeoutError',
		);
	} finally {
		setGlobalDispatcher(original);
		await short.destroy();
		server.closeAllConnections();
		server.close();
	}
});

it('requires proof of the expected Pod key before delivering any HTTP request', async () => {
	const key = randomBytes(32);
	const received = vi.fn();
	const server = createTlsServer(
		{
			minVersion: 'TLSv1.2',
			maxVersion: 'TLSv1.2',
			ciphers: 'ECDHE-PSK-CHACHA20-POLY1305',
			pskCallback: () => key,
		},
		(req, res) => {
			received(req.headers.authorization);
			req.resume();
			res.end('true');
		},
	);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('missing TCP port');
	const options = {
		transport: 'pod-tls' as const,
		ip: '127.0.0.1',
		port: address.port,
		path: '/shell',
		timeoutMs: 3000,
		init: { method: 'POST', body: 'private notebook data' },
	};
	try {
		await expect(
			requestSandboxAgent({ ...options, token: randomBytes(32).toString('hex') }),
		).rejects.toThrow();
		expect(received).not.toHaveBeenCalled();
		await expect(requestSandboxAgent({ ...options, token: key.toString('hex') })).resolves.toBe(
			true,
		);
		expect(received).toHaveBeenCalledExactlyOnceWith(`Bearer ${key.toString('hex')}`);
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

it.each([{ truncated: true }, { exitCode: 124 }, { success: false }, { success: undefined }])(
	'rejects inconsistent shell results even with a complete batch (%j)',
	async (failure) => {
		const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			Response.json({
				success: true,
				exitCode: 0,
				stdout: '[{"index":0,"content":"YQ=="}]',
				stderr: '',
				...failure,
			}),
		);
		try {
			const target = { ip: '127.0.0.1', port: 2717, token: 'test', transport: 'http' as const };
			await expect(
				requestAgentShell(target, 'read', { timeout: 1000, maxOutputBytes: 256 }),
			).rejects.toThrow();
			expect(fetch).toHaveBeenCalledOnce();
		} finally {
			fetch.mockRestore();
		}
	},
);
