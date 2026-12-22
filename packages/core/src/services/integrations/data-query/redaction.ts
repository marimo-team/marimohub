import { fromBase64Url } from '../../../internal/base64url';
import type { DataQueryConnection } from './contracts';

// Broad collection includes short non-secret strings such as region names.
const MIN_SECRET_LENGTH = 4;
const MAX_MESSAGE_LENGTH = 500;

/**
 * Scrubs every connection-provided secret value from an executor error message
 * before it can reach a log line or the API error envelope. Collection is
 * deliberately broad — every string in the connection's secret-bearing
 * material is treated as a secret, so a new field fails closed.
 */
export function redactConnectionSecrets(message: string, connection: DataQueryConnection): string {
	const secrets = new Set<string>(Object.values(connection.vars));
	for (const file of connection.files) collectFileSecrets(file.content, secrets);
	if (connection.plan?.engine === 'postgres') {
		collectStrings(connection.plan.connection, secrets);
	} else if (connection.plan) {
		for (const statement of [...connection.plan.setup, ...(connection.plan.cleanup ?? [])]) {
			for (const param of statement.params ?? []) {
				if (typeof param === 'string') secrets.add(param);
			}
		}
		collectStrings(connection.plan.httpAccess, secrets);
	}
	const sensitive = new Set([...secrets].filter((value) => value.length >= MIN_SECRET_LENGTH));
	// Executors may quote just the credential, without the Authorization scheme.
	for (const value of secrets) {
		const match = /^(Bearer|Basic) (.+)$/i.exec(value);
		if (!match) continue;
		const payload = match[2];
		sensitive.add(payload);
		if (match[1].toLowerCase() !== 'basic') continue;
		try {
			const decoded = new TextDecoder().decode(fromBase64Url(payload));
			const colon = decoded.indexOf(':');
			if (colon !== -1 && colon < decoded.length - 1) sensitive.add(decoded.slice(colon + 1));
		} catch {
			// Keep redacting the encoded value when a header is malformed.
		}
	}
	let redacted = message;
	const ordered = [...sensitive].sort((left, right) => right.length - left.length);
	for (const secret of ordered) redacted = redacted.replaceAll(secret, '[redacted]');
	return redacted.length > MAX_MESSAGE_LENGTH
		? `${redacted.slice(0, MAX_MESSAGE_LENGTH)}…`
		: redacted;
}

function collectStrings(value: unknown, into: Set<string>): void {
	if (typeof value === 'string') into.add(value);
	else if (Array.isArray(value)) for (const item of value) collectStrings(item, into);
	else if (value && typeof value === 'object') {
		for (const item of Object.values(value)) collectStrings(item, into);
	}
}

/**
 * An error may quote an individual credential from inside a file, not the
 * whole blob — collect its JSON leaf values and its lines (PEM body lines)
 * alongside the full content.
 */
function collectFileSecrets(content: string, into: Set<string>): void {
	into.add(content);
	try {
		collectStrings(JSON.parse(content), into);
	} catch {
		// Not JSON; the per-line entries below still cover it.
	}
	for (const line of content.split('\n')) {
		const trimmed = line.trim();
		if (trimmed) into.add(trimmed);
	}
}
