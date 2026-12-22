// Encryption uses wildcard field paths rather than array indexes so envelopes
// remain valid when array entries are reordered.
import { asRecord, isRecord } from '../../internal/validation';
import { z } from 'zod';
import { mapWithConcurrency } from '../../concurrency';
import { ValidationError } from '../../errors';
import type { SecretEnvelope, SecretRef } from '../../ports/secrets';

/** JSON Schema keyword used to mark secret-bearing fields. */
export const SECRET_MARK = 'x-marimohub-secret';

/**
 * A secret-bearing config field. Always exactly `z.string().min(1)` — the
 * schema-dialect test rejects any other constraints on a marked node, because
 * the keep-marker placeholder below must satisfy them.
 */
export const zSecret = () =>
	z
		.string()
		.min(1)
		.meta({ [SECRET_MARK]: true });

/** Prevents plaintext secrets from appearing in structural validation errors. */
const PLACEHOLDER = '__marimohub_secret__';
const SECRET_RESOLUTION_CONCURRENCY = 8;

export type ManagedStoredSecretValue = {
	$secret: { kind: 'managed'; envelope: SecretEnvelope };
};
const reference = z.object({
	kind: z.literal('reference'),
	backend: z.string().min(1),
	locator: z.string().min(1),
});
export const SecretReplacement = z.union([
	z.string().min(1),
	z.strictObject({ $secret: reference.strict() }),
]);
export type ReferenceSecretValue = { $secret: z.infer<typeof reference> };
export type StoredSecretValue = ManagedStoredSecretValue | ReferenceSecretValue;
export type RedactedSecretValue = { $secret: { kind: 'managed'; set: true } };

export const REDACTED_SECRET: RedactedSecretValue = {
	$secret: { kind: 'managed', set: true },
};

/** Schema path whose `'*'` segment spans every array item. */
export type SecretPath = string[];

function isSecretBox(value: unknown): value is { $secret: unknown } {
	return typeof value === 'object' && value !== null && '$secret' in value;
}

/** Whether an edit asks to retain the previously stored secret value. */
export function isKeepMarker(value: unknown): boolean {
	if (!isSecretBox(value)) return false;
	const inner = asRecord(value.$secret);
	return inner?.set === true && (inner.kind === undefined || inner.kind === 'managed');
}

export function isReferenceSecret(value: unknown): value is ReferenceSecretValue {
	return isSecretBox(value) && reference.safeParse(value.$secret).success;
}

export function isSecretReplacement(value: unknown): value is z.infer<typeof SecretReplacement> {
	return typeof value === 'string' || isReferenceSecret(value);
}

function isManagedStoredSecret(value: unknown): value is ManagedStoredSecretValue {
	if (!isSecretBox(value)) return false;
	const inner = asRecord(value.$secret);
	const envelope = asRecord(inner?.envelope);
	return (
		inner?.kind === 'managed' &&
		typeof envelope?.kek_id === 'string' &&
		envelope.alg === 'A256GCM' &&
		typeof envelope.iv === 'string' &&
		typeof envelope.ciphertext === 'string'
	);
}

export function isStoredSecret(value: unknown): value is StoredSecretValue {
	return isManagedStoredSecret(value) || isReferenceSecret(value);
}

/** Collects every marked secret path from a kind's JSON Schema. */
export function secretPaths(jsonSchema: Record<string, unknown>): SecretPath[] {
	const found: SecretPath[] = [];
	const walk = (record: unknown, path: SecretPath): void => {
		if (!isRecord(record)) return;
		if (record[SECRET_MARK] === true) {
			// Dedupe: the same path can surface from several union branches.
			if (!found.some((p) => p.join('.') === path.join('.'))) found.push(path);
			return;
		}
		if (typeof record.properties === 'object' && record.properties !== null) {
			for (const [key, child] of Object.entries(record.properties)) {
				walk(child, [...path, key]);
			}
		}
		// `allOf` (intersections) contributes every branch, not one of them; the
		// dedupe above keeps a field marked in two branches from listing twice.
		for (const combinator of ['oneOf', 'anyOf', 'allOf'] as const) {
			const branches = record[combinator];
			if (Array.isArray(branches)) for (const branch of branches) walk(branch, path);
		}
		if (record.items !== undefined) walk(record.items, [...path, '*']);
		// `additionalProperties` (kv-pair records) deliberately not walked: record
		// values cannot be secrets — the dialect keeps secrets on named fields.
	};
	walk(jsonSchema, []);
	return found;
}

export function expandPath(value: unknown, path: SecretPath): (string | number)[][] {
	let concrete: { holder: unknown; path: (string | number)[] }[] = [{ holder: value, path: [] }];
	for (const segment of path) {
		const next: typeof concrete = [];
		for (const { holder, path: soFar } of concrete) {
			if (segment === '*') {
				if (Array.isArray(holder)) {
					holder.forEach((item, i) => next.push({ holder: item, path: [...soFar, i] }));
				}
			} else if (isRecord(holder) && Object.hasOwn(holder, segment)) {
				next.push({
					holder: holder[segment],
					path: [...soFar, segment],
				});
			}
		}
		concrete = next;
	}
	return concrete.map((c) => c.path);
}

export function hasKeepMarker(config: Record<string, unknown>, paths: SecretPath[]): boolean {
	return paths.some((path) =>
		expandPath(config, path).some((field) => isKeepMarker(getAt(config, field))),
	);
}

export function getAt(value: unknown, path: (string | number)[]): unknown {
	let cur = value;
	for (const seg of path) {
		if (typeof seg === 'number' && Array.isArray(cur)) cur = cur[seg];
		else if (isRecord(cur) && Object.hasOwn(cur, seg)) cur = cur[seg];
		else return undefined;
	}
	return cur;
}

export function setAt(value: unknown, path: (string | number)[], next: unknown): void {
	const parent = getAt(value, path.slice(0, -1));
	const key = path.at(-1);
	if (typeof key === 'number' && Array.isArray(parent)) parent[key] = next;
	else if (typeof key === 'string' && isRecord(parent) && Object.hasOwn(parent, key))
		parent[key] = next;
}

const dotted = (path: readonly (string | number)[]): string => path.join('.');

export interface SealContext {
	/** Encrypts plaintext under the wildcard schema path in `at`. */
	encrypt(plaintext: string, at: string): Promise<StoredSecretValue>;
	reference(ref: SecretRef, at: string): Promise<StoredSecretValue>;
}

/**
 * Authoring → stored. Validates the config against the kind's Zod schema (with
 * placeholders standing in for secrets, so plaintext never rides through Zod
 * error messages), encrypts provided values, and resolves keep-markers against
 * `previous` — matching array entries by their `name` sibling when present, so
 * a reordered list keeps the right values.
 */
export async function sealConfig(options: {
	schema: z.ZodType;
	paths: SecretPath[];
	authoring: Record<string, unknown>;
	previous?: Record<string, unknown>;
	seal: SealContext;
	/** Runs kind validation after secrets have been replaced with placeholders. */
	check?: (parsed: unknown) => void;
}): Promise<Record<string, unknown>> {
	const { schema, paths, authoring, previous, seal, check } = options;
	const stored = parseAuthoringWithPlaceholders({ schema, paths, authoring, check });

	// Swap sealed values into the parsed output (which has defaults applied
	// and unknown keys stripped).
	for (const path of paths) {
		for (const concrete of expandPath(stored, path)) {
			if (getAt(stored, concrete) !== PLACEHOLDER) continue;
			const original = getAt(authoring, concrete);
			if (typeof original === 'string') {
				setAt(stored, concrete, await seal.encrypt(original, dotted(path)));
			} else if (isReferenceSecret(original)) {
				setAt(
					stored,
					concrete,
					await seal.reference(
						{ backend: original.$secret.backend, locator: original.$secret.locator },
						dotted(path),
					),
				);
			} else {
				const kept = findPrevious(previous, path, concrete, stored);
				if (!kept || !isManagedStoredSecret(kept)) {
					throw new ValidationError(
						`Secret field "${dotted(concrete)}" has no stored encrypted value to keep — provide one.`,
					);
				}
				setAt(stored, concrete, kept);
			}
		}
	}
	return stored;
}

/** Parses authoring config without resolving or retaining its secret values. */
export function parseAuthoringWithPlaceholders(options: {
	schema: z.ZodType;
	paths: SecretPath[];
	authoring: Record<string, unknown>;
	check?: (parsed: unknown) => void;
}): Record<string, unknown> {
	const { schema, paths, authoring, check } = options;
	const sanitized = structuredClone(authoring);
	for (const path of paths) {
		for (const concrete of expandPath(sanitized, path)) {
			const value = getAt(sanitized, concrete);
			if (value === '')
				throw new ValidationError(`Secret field "${dotted(concrete)}" must not be empty.`);
			if (isKeepMarker(value) || isSecretReplacement(value)) {
				setAt(sanitized, concrete, PLACEHOLDER);
			} else if (value !== undefined) {
				// Anything else (e.g. a forged stored envelope) is rejected outright.
				throw new ValidationError(
					`Secret field "${dotted(concrete)}" must be an encrypted value, an external reference, or a keep marker.`,
				);
			}
		}
	}
	const parsed = schema.safeParse(sanitized);
	if (!parsed.success) {
		throw new ValidationError(`Invalid config: ${z.prettifyError(parsed.error)}`);
	}
	if (!isRecord(parsed.data)) throw new ValidationError('Integration config must be an object.');
	check?.(parsed.data);
	return parsed.data;
}

/**
 * Locate the previously-stored value a keep-marker refers to. Object paths map
 * 1:1; array entries are matched by their `name` sibling (identity survives
 * reorder/removal), falling back to the same index for name-less items — at
 * every wildcard level, not just the outermost one.
 */
function findPrevious(
	previous: Record<string, unknown> | undefined,
	path: SecretPath,
	concrete: (string | number)[],
	current: Record<string, unknown>,
): StoredSecretValue | undefined {
	if (!previous) return undefined;
	let prev: unknown = previous;
	let cur: unknown = current;
	for (const [i, segment] of path.entries()) {
		const key = concrete[i];
		if (segment === '*') {
			if (!Array.isArray(prev) || typeof key !== 'number') return undefined;
			const item = getAt(cur, [key]);
			const name = isRecord(item) ? item.name : undefined;
			prev =
				typeof name === 'string' ? prev.find((p) => isRecord(p) && p.name === name) : prev[key];
			cur = item;
		} else {
			prev = getAt(prev, [segment]);
			cur = getAt(cur, [segment]);
		}
		if (prev === undefined) return undefined;
	}
	return isStoredSecret(prev) ? prev : undefined;
}

/** Redacts ciphertext while retaining external-reference metadata. */
export function redactConfig(
	stored: Record<string, unknown>,
	paths: SecretPath[],
): Record<string, unknown> {
	const redacted = structuredClone(stored);
	for (const path of paths) {
		for (const concrete of expandPath(redacted, path)) {
			if (isManagedStoredSecret(getAt(redacted, concrete))) {
				setAt(redacted, concrete, structuredClone(REDACTED_SECRET));
			}
		}
	}
	return redacted;
}

export function validateStoredConfig(options: {
	schema: z.ZodType;
	paths: SecretPath[];
	stored: Record<string, unknown>;
	check?: (parsed: unknown) => void;
}): void {
	const { schema, paths, stored, check } = options;
	const parsed = schema.safeParse(placeholderSubstituted(stored, paths));
	if (!parsed.success || !isRecord(parsed.data))
		throw new ValidationError('Stored config does not match the kind schema.');
	check?.(parsed.data);
}

/**
 * Parses a stored config with placeholders standing in for its secret boxes —
 * for logic that only inspects non-secret fields (e.g. a browse-capability
 * verdict) and must not pay for (or depend on) secret resolution. Returns
 * undefined when the config no longer matches the schema.
 */
export function parseStoredWithPlaceholders<T>(options: {
	schema: z.ZodType<T>;
	paths: SecretPath[];
	stored: Record<string, unknown>;
}): T | undefined {
	const parsed = options.schema.safeParse(placeholderSubstituted(options.stored, options.paths));
	return parsed.success ? parsed.data : undefined;
}

function placeholderSubstituted(
	stored: Record<string, unknown>,
	paths: SecretPath[],
): Record<string, unknown> {
	const sanitized = structuredClone(stored);
	for (const path of paths) {
		for (const concrete of expandPath(sanitized, path)) {
			const value = getAt(sanitized, concrete);
			if (value === '')
				throw new ValidationError(`Secret field "${dotted(concrete)}" must not be empty.`);
			if (value === undefined) continue;
			if (!isStoredSecret(value)) {
				throw new ValidationError(
					`Secret field "${dotted(concrete)}" holds an unsupported stored shape.`,
				);
			}
			setAt(sanitized, concrete, PLACEHOLDER);
		}
	}
	return sanitized;
}

/**
 * Concrete paths of `{ $secret: … }` boxes sitting OUTSIDE the registered
 * secret paths — e.g. left behind by a migration that renamed a field. Redaction
 * only rewrites registered paths, so a stray box would otherwise flow into an
 * API response as raw ciphertext; callers reject configs that report any.
 */
export function findStraySecretBoxes(
	config: Record<string, unknown>,
	paths: SecretPath[],
): string[] {
	const allowed = new Set(paths.map((p) => p.join('.')));
	const strays: string[] = [];
	const walk = (value: unknown, concrete: (string | number)[]): void => {
		if (isSecretBox(value)) {
			const wildcard = concrete.map((seg) => (typeof seg === 'number' ? '*' : seg)).join('.');
			if (!allowed.has(wildcard)) strays.push(dotted(concrete));
			return;
		}
		if (Array.isArray(value)) {
			value.forEach((item, i) => walk(item, [...concrete, i]));
		} else if (typeof value === 'object' && value !== null) {
			for (const [key, child] of Object.entries(value)) walk(child, [...concrete, key]);
		}
	};
	walk(config, []);
	return strays;
}

export interface OpenContext {
	/** Decrypts an envelope under the wildcard schema path in `at`. */
	decrypt(envelope: SecretEnvelope, at: string): Promise<string>;
	resolve(ref: SecretRef, at: string): Promise<string>;
}

export async function openConfig(options: {
	stored: Record<string, unknown>;
	paths: SecretPath[];
	open: OpenContext;
}): Promise<Record<string, unknown>> {
	const { stored, paths, open } = options;
	const resolved = structuredClone(stored);
	const pending: { concrete: (string | number)[]; at: string; value: StoredSecretValue }[] = [];
	for (const path of paths) {
		for (const concrete of expandPath(resolved, path)) {
			const value = getAt(resolved, concrete);
			if (value === undefined) continue;
			if (!isStoredSecret(value)) {
				throw new ValidationError(
					`Secret field "${dotted(concrete)}" holds an unsupported stored shape.`,
				);
			}
			pending.push({ concrete, at: dotted(path), value });
		}
	}
	const values = await mapWithConcurrency(
		pending,
		SECRET_RESOLUTION_CONCURRENCY,
		async ({ value, at }) =>
			isManagedStoredSecret(value)
				? open.decrypt(value.$secret.envelope, at)
				: open.resolve({ backend: value.$secret.backend, locator: value.$secret.locator }, at),
	);
	pending.forEach(({ concrete }, i) => setAt(resolved, concrete, values[i]));
	return resolved;
}

/** Decrypts inline values for a copy while leaving external references intact. */
export async function configForCopy(options: {
	stored: Record<string, unknown>;
	paths: SecretPath[];
	decrypt(envelope: SecretEnvelope, at: string): Promise<string>;
}): Promise<Record<string, unknown>> {
	const copied = structuredClone(options.stored);
	for (const path of options.paths) {
		for (const concrete of expandPath(copied, path)) {
			const value = getAt(copied, concrete);
			if (value === undefined) continue;
			if (!isStoredSecret(value)) {
				throw new ValidationError(
					`Secret field "${dotted(concrete)}" holds an unsupported stored shape.`,
				);
			}
			if (isManagedStoredSecret(value)) {
				setAt(copied, concrete, await options.decrypt(value.$secret.envelope, dotted(path)));
			}
		}
	}
	return copied;
}

/** Apply current defaults without opening secret boxes. */
export function normalizeStoredConfig(options: {
	schema: z.ZodType;
	paths: SecretPath[];
	stored: Record<string, unknown>;
}): Record<string, unknown> {
	const parsed = options.schema.safeParse(placeholderSubstituted(options.stored, options.paths));
	if (!parsed.success || !isRecord(parsed.data))
		throw new ValidationError('Stored config does not match the kind schema.');
	const normalized = parsed.data;
	for (const path of options.paths) {
		for (const concrete of expandPath(normalized, path)) {
			if (getAt(normalized, concrete) === PLACEHOLDER) {
				setAt(normalized, concrete, getAt(options.stored, concrete));
			}
		}
	}
	return normalized;
}
