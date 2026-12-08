import { isRecord } from '@marimo-hub/core/validation';
import { ObjectBrowseError } from '@marimo-hub/core/ports/object-browser';

export function encodeCursor(value: Record<string, unknown>): string {
	return Buffer.from(JSON.stringify({ ...value, v: 1 }), 'utf8').toString('base64url');
}

export function decodeCursor<const K extends string>(
	cursor: string | undefined,
	fields: readonly K[],
): Partial<Record<K, string>> {
	if (cursor === undefined) return {};
	try {
		if (!/^[A-Za-z0-9_-]+$/.test(cursor) || cursor.length % 4 === 1) throw new Error('base64');
		const bytes = Buffer.from(cursor, 'base64url');
		if (bytes.toString('base64url') !== cursor) throw new Error('base64');
		const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
		if (!isRecord(value) || value.v !== 1) throw new Error('version');
		const allowed = new Set<string>(['v', ...fields]);
		if (Object.keys(value).some((key) => !allowed.has(key))) throw new Error('shape');
		const result: Partial<Record<K, string>> = {};
		for (const field of fields) {
			const item = value[field];
			if (item === undefined) continue;
			if (typeof item !== 'string') throw new Error('shape');
			Object.defineProperty(result, field, {
				value: item,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		return result;
	} catch {
		throw new ObjectBrowseError('invalid_cursor', 'The object-browser cursor is invalid.');
	}
}
