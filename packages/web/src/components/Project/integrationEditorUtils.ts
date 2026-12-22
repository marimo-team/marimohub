import { ApiRequestError } from '@/api/client';

// Mirrors the server's `assertValidIntegrationName` for instant feedback.
export const INTEGRATION_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

export function blocksIntegrationEditor(query: {
	isError: boolean;
	isRefetchError: boolean;
	error: unknown;
}) {
	if (!query.isRefetchError) return query.isError;
	const { error } = query;
	return !(
		error instanceof TypeError ||
		(error instanceof ApiRequestError && (error.status === undefined || error.status >= 500))
	);
}

export function integrationTiming(kind: string, sandboxTiming: string) {
	if (kind === 'mcp_server') {
		return {
			sandbox: false,
			text: 'Chat discovers MCP tools on each turn, including in existing conversations. A changed or disabled server can interrupt tool calls.',
		};
	}
	if (kind === 'otlp_traces') {
		return {
			sandbox: false,
			text: 'Chat checks trace destinations on each turn, including in existing conversations. Changing or disabling a destination can stop trace exports and feedback forwarding.',
		};
	}
	const text =
		kind === 'agent_context'
			? `Chat reloads instructions and skills on each turn, including in existing conversations. ${sandboxTiming}`
			: sandboxTiming;
	return { sandbox: true, text };
}
