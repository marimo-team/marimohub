import { readBoundedStream } from './boundedRead';

export const AGENT_PROTOCOL_VERSION = 2;
export const DEFAULT_AGENT_PORT = 2717;
export const AGENT_TRANSPORT_GRACE_MS = 1000;

export function agentResponseBudget(outputBytes: number | undefined): number | undefined {
	// Allow six JSON bytes per escaped control byte and room for the envelope.
	return outputBytes === undefined ? undefined : outputBytes * 6 + 4096;
}

export class AgentHttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = 'AgentHttpError';
	}
}

export async function requestSandboxAgent({
	ip,
	port,
	token,
	path,
	init = {},
	parse = true,
	timeoutMs,
	maxResponseBytes,
}: {
	ip: string;
	port: number;
	token: string;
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
	const requestInit: RequestInit = {
		...init,
		redirect: 'error',
		headers,
	};
	if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
		requestInit.signal = AbortSignal.timeout(timeoutMs);
	}
	const response = await fetch(
		`http://${ip.includes(':') ? `[${ip}]` : ip}:${port}${path}`,
		requestInit,
	);
	if (!response.ok)
		throw new AgentHttpError(response.status, `Sandbox agent returned HTTP ${response.status}`);
	if (!parse) return;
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
	return response.json();
}
