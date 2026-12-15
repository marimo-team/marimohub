import { assertPositiveInteger } from './internal/validation';

function isArray<T>(items: Iterable<T>): items is readonly T[] {
	return Array.isArray(items);
}

export function* chunk<T>(items: Iterable<T>, size: number): Generator<T[]> {
	assertPositiveInteger('size', size);
	if (isArray(items)) {
		for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
		return;
	}

	let batch: T[] = [];
	for (const item of items) {
		batch.push(item);
		if (batch.length === size) {
			yield batch;
			batch = [];
		}
	}
	if (batch.length > 0) yield batch;
}

export function batchByWeight<T>(
	items: readonly T[],
	options: {
		weight: (item: T) => number;
		maxWeight: number;
		maxItems?: number;
		overhead?: number;
	},
): T[][] {
	const batches: T[][] = [];
	let batch: T[] = [];
	let weight = options.overhead ?? 0;
	for (const item of items) {
		const itemWeight = options.weight(item);
		// Oversized items still get their own batch; admission policy belongs to the caller.
		if (
			batch.length > 0 &&
			(batch.length >= (options.maxItems ?? Infinity) || weight + itemWeight > options.maxWeight)
		) {
			batches.push(batch);
			batch = [];
			weight = options.overhead ?? 0;
		}
		batch.push(item);
		weight += itemWeight;
	}
	if (batch.length > 0) batches.push(batch);
	return batches;
}
