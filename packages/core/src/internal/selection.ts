/** Stable sort followed by slice(0, limit), retaining at most two batches of candidates. */
export function takeOrdered<T>(
	items: Iterable<T>,
	limit: number,
	compare: (a: T, b: T) => number,
): T[] {
	if (limit <= 0) return [];
	if (limit !== Infinity && !Number.isInteger(limit))
		throw new RangeError('Expected an integer limit');
	const best: T[] = [];
	for (const item of items) {
		// After each trim the first limit entries stay sorted until the next trim.
		if (best.length >= limit && compare(item, best[limit - 1]) >= 0) continue;
		best.push(item);
		if (best.length === limit || best.length === 2 * limit) {
			best.sort(compare);
			best.length = limit;
		}
	}
	if (best.length !== limit) {
		best.sort(compare);
		if (best.length > limit) best.length = limit;
	}
	return best;
}

/** Order keys strictly after the cursor first, followed by the start of the next pass. */
export function compareAfter(a: string, b: string, after: string): number {
	return Number(a <= after) - Number(b <= after) || (a < b ? -1 : a > b ? 1 : 0);
}
