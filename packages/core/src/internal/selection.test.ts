import { expect, it } from 'vitest';
import { compareAfter, takeOrdered } from './selection';

it.each([1, 2, 7, 25, 128, 500, Infinity])('matches a stable full sort for limit %s', (limit) => {
	const input = Array.from({ length: 400 }, (_, index) => ({ index, score: (index * 73) % 37 }));
	const compare = (a: { score: number }, b: { score: number }) => a.score - b.score;
	for (const items of [input, input.toSorted(compare), input.toSorted(compare).reverse()]) {
		expect(takeOrdered(items.values(), limit, compare)).toEqual(
			items.toSorted(compare).slice(0, limit),
		);
	}
});

it('does not pull from an empty window', () => {
	const source = [1, 2].values();
	expect(takeOrdered(source, 0, (a, b) => a - b)).toEqual([]);
	expect(source.next().value).toBe(1);
});

it('fills a rotating window across the cursor in code unit order', () => {
	const input = ['d', 'C', 'a', 'b', 'A'];
	expect(takeOrdered(input, 4, (a, b) => compareAfter(a, b, 'b'))).toEqual(['d', 'A', 'C', 'a']);
});
