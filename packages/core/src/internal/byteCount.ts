// Clients can declare success at Content-Length. Hold the last chunk until the
// provider finishes its end-of-stream checksum.
export function checkedByteCount(size: number) {
	let remaining = size;
	let last: Uint8Array | undefined;
	return {
		push(chunk: Uint8Array) {
			if (!chunk.byteLength) return;
			remaining -= chunk.byteLength;
			if (remaining < 0) throw new Error('Bucket stream exceeded its declared size');
			if (remaining > 0) return chunk;
			last = chunk;
		},
		finish() {
			if (remaining !== 0) throw new Error('Bucket stream ended before its declared size');
			return last;
		},
	};
}
