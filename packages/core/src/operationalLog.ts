import { isRecord } from './internal/validation';
import { emitLogRecord } from './logs';
import { traceContext } from './tracing';

export function safeError(err: unknown): Record<string, unknown> {
	if (!(err instanceof Error)) return { name: `non-error(${typeof err})` };
	const value = err as Error & {
		code?: unknown;
		exec_code?: unknown;
		stdout_bytes?: unknown;
		status?: unknown;
		operation?: unknown;
		reason?: unknown;
		object?: unknown;
		issues?: { path?: unknown; code?: unknown }[];
		cause_name?: unknown;
	};
	const out: Record<string, unknown> = { name: value.name };
	for (const key of [
		'code',
		'status',
		'operation',
		'reason',
		'object',
		'cause_name',
		'exec_code',
		'stdout_bytes',
	] as const) {
		const field = value[key];
		if (typeof field === 'number' && Number.isFinite(field)) out[key] = field;
		if (typeof field === 'string' && field.length <= 256) out[key] = field;
	}
	if (Array.isArray(value.issues)) {
		out.issues = value.issues.slice(0, 20).map((issue) => ({
			path: typeof issue.path === 'string' ? issue.path : undefined,
			code: typeof issue.code === 'string' ? issue.code : undefined,
		}));
	}
	return out;
}

/** Emit a fail-open error without serializing arbitrary exception text or stored values. */
export function logOperationalError(
	event: string,
	fields: Record<string, unknown>,
	err: unknown,
): void {
	let line: string;
	try {
		const context = { ...fields };
		for (const key of ['ts', 'level', 'event', 'error', 'trace_id', 'span_id', 'toJSON'])
			delete context[key];
		line = JSON.stringify({
			...context,
			ts: new Date().toISOString(),
			...traceContext(),
			level: 'error',
			event,
			error: safeError(err),
		});
	} catch {
		try {
			line = JSON.stringify({
				ts: new Date().toISOString(),
				...traceContext(),
				level: 'error',
				event: 'operational_log_serialization_failed',
				attempted_event: typeof event === 'string' ? event.slice(0, 128) : 'unknown',
			});
		} catch {
			line = '{"level":"error","event":"operational_log_serialization_failed"}';
		}
	}
	try {
		console.error(line);
	} catch {}
	try {
		// Export the same sanitized payload, including the serialization fallback.
		const record: unknown = JSON.parse(line);
		if (isRecord(record)) emitLogRecord(record);
	} catch {}
}
