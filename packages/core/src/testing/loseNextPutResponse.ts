import { expect, onTestFinished, vi } from 'vitest';
import type { Bucket } from '../ports/bucket';

/** Commit the first matching write but drop its acknowledgement. */
export function loseNextPutResponse(
	bucket: Bucket,
	match: string | ((key: string) => boolean),
	error = new Error('Lost PUT response'),
): Error {
	const put = bucket.put.bind(bucket);
	let dropped = false;
	const spy = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
		const result = await put(key, value, options);
		if (!dropped && (typeof match === 'string' ? key === match : match(key))) {
			dropped = true;
			throw error;
		}
		return result;
	});
	onTestFinished(() => {
		spy.mockRestore();
		expect(dropped, 'Expected a matching PUT to commit').toBe(true);
	});
	return error;
}
