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
