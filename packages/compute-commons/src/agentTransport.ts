import { Agent } from 'undici';
import { AGENT_TRANSPORT_GRACE_MS, agentResponseBudget, AgentHttpError } from './agent';
import { readBoundedStream, validateOutputBudget } from './boundedRead';

// /shell sends headers only after the command exits. Its AbortSignal owns the deadline.
const transportTimeouts = { headersTimeout: 0, bodyTimeout: 0 };
const plainHttp = new Agent(transportTimeouts);

export interface AgentTarget {
	ip: string;
	port: number;
	token: string;
	transport: 'http' | 'pod-tls';
}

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
}: AgentTarget & {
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

function isAgentResponse(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface AgentShellOptions {
	login?: boolean;
	stdin?: string | Uint8Array;
	timeout?: number;
	maxOutputBytes?: number;
}

export async function requestAgentShell(
	target: AgentTarget,
	command: string,
	opts: AgentShellOptions = {},
) {
	const limit = 96 * 1024 * 1024;
	const requested = opts.maxOutputBytes ?? limit;
	validateOutputBudget(requested);
	const budget = Math.min(requested, limit);
	const timeout = Number.isFinite(opts.timeout) ? (opts.timeout ?? 0) : 0;
	const input = opts.stdin;
	const result = await requestSandboxAgent({
		...target,
		path: '/shell',
		timeoutMs: timeout ? timeout + AGENT_TRANSPORT_GRACE_MS : 0,
		maxResponseBytes: agentResponseBudget(budget),
		init: {
			method: 'POST',
			body: JSON.stringify({
				command,
				login: opts.login ?? false,
				timeoutMs: timeout,
				maxOutputBytes: budget,
				stdinBase64: input === undefined ? undefined : Buffer.from(input).toString('base64'),
			}),
		},
	});
	if (
		!isAgentResponse(result) ||
		typeof result.stdout !== 'string' ||
		typeof result.stderr !== 'string' ||
		typeof result.exitCode !== 'number'
	)
		throw new Error('Invalid sandbox agent command result');
	if (
		result.truncated ||
		Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > budget
	)
		throw new Error('Sandbox output exceeded byte limit');
	// Truncation can report failure with exit code zero. Pod agents may omit success.
	if (
		(target.transport === 'http' && typeof result.success !== 'boolean') ||
		(result.success !== undefined && result.success !== (result.exitCode === 0))
	)
		throw new Error('Inconsistent sandbox agent command result');
	return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
}

const MAX_LIFECYCLE_REPLY_BYTES = 1024 * 1024;

export async function requestAgentLifecycle(
	target: AgentTarget,
	sandboxId: string,
	directory: string,
	request: Record<string, unknown>,
): Promise<string | undefined> {
	if (directory !== `/tmp/marimohub-bridge/${sandboxId}/lifecycle`)
		throw new Error('CAPTURE_UNAVAILABLE');
	const body = JSON.stringify({ sandboxId, request });
	if (Buffer.byteLength(body) > 64 * 1024) throw new Error('CAPTURE_UNAVAILABLE');
	const result = await requestSandboxAgent({
		...target,
		path: '/lifecycle',
		init: { method: 'POST', body },
		timeoutMs: 60_000,
		maxResponseBytes: agentResponseBudget(MAX_LIFECYCLE_REPLY_BYTES),
	});
	if (isAgentResponse(result) && Object.keys(result).length === 1) {
		if (result.fallback === true) return undefined;
		if (
			typeof result.reply === 'string' &&
			Buffer.byteLength(result.reply) <= MAX_LIFECYCLE_REPLY_BYTES
		)
			return result.reply;
	}
	throw new Error('CAPTURE_UNAVAILABLE');
}
