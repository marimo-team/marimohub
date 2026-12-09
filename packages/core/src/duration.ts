// --- Branded duration types ---
//
// `Millis` and `Seconds` are nominal `number`s, the same convention as the
// branded ids in `ids.ts`. Both stay assignable TO `number` (so
// `setTimeout(fn, ms)` and existing numeric options keep working), but a plain
// `number` — or the other unit — is not assignable to them.
//
// Adoption rule: brand a field when it crosses a package boundary carrying a
// unit, or when the enclosing code converts between units. Leaf option bags
// consumed in a single unit keep `number` with a unit-suffixed name
// (`timeoutMs`); branded values still flow into them. Never write
// `Millis | number` in a signature — it defeats the brand.
//
// Arithmetic between branded values degrades to `number` by design; re-brand
// with `Millis.of(...)` / `Seconds.of(...)` only where the result must stay
// typed.

import { z } from 'zod';
import { assertTimerDelay, withAbortSignal } from './async';

const numericUnit = z.custom<number>((value) => typeof value === 'number');
const milliseconds = numericUnit.brand<'Millis'>();
const seconds = numericUnit.brand<'Seconds'>();
export type Millis = z.output<typeof milliseconds>;
export type Seconds = z.output<typeof seconds>;

export const Millis = {
	of: (n: number): Millis => milliseconds.parse(n),
	seconds: (n: number): Millis => Millis.of(n * 1000),
	minutes: (n: number): Millis => Millis.of(n * 60 * 1000),
	hours: (n: number): Millis => Millis.of(n * 60 * 60 * 1000),
	days: (n: number): Millis => Millis.of(n * 24 * 60 * 60 * 1000),
	/** Floors, matching JWT epoch math (`Math.floor(Date.now() / 1000)`). */
	toSeconds: (ms: Millis): Seconds => Seconds.of(Math.floor(ms / 1000)),
};

export const Seconds = {
	of: (n: number): Seconds => seconds.parse(n),
	minutes: (n: number): Seconds => Seconds.of(n * 60),
	hours: (n: number): Seconds => Seconds.of(n * 60 * 60),
	toMillis: (s: Seconds): Millis => Millis.of(s * 1000),
};

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	assertTimerDelay(ms);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await withAbortSignal(
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, ms);
			}),
			signal,
		);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
