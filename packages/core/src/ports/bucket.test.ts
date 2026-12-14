import { describe, expect, it } from 'vitest';
import { exactByteCount } from './bucket';

describe('exactByteCount', () => {
	it('streams the prefix but withholds the final chunk on a late checksum failure', async () => {
		const { readable, writable } = exactByteCount(2);
		const reader = readable.getReader();
		const writer = writable.getWriter();
		const first = reader.read();
		await writer.write(Uint8Array.of(1));
		expect((await first).value).toEqual(Uint8Array.of(1));

		const last = reader.read();
		await writer.write(Uint8Array.of(2));
		const failure = new Error('Invalid checksum');
		const rejected = expect(last).rejects.toBe(failure);
		await writer.abort(failure);
		await rejected;
	});

	it('releases the complete body after successful validation', async () => {
		const { readable, writable } = exactByteCount(2);
		const writer = writable.getWriter();
		const bytes = new Response(readable).arrayBuffer();
		await writer.write(Uint8Array.of(1, 2));
		await writer.write(new Uint8Array());
		await writer.close();
		expect(new Uint8Array(await bytes)).toEqual(Uint8Array.of(1, 2));
	});
});
