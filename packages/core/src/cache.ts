export interface TtlPolicy {
	freshForMs: number;
	staleForMs: number;
}

export type TtlState = 'fresh' | 'stale' | 'expired';

function assertDuration(value: number, name: string, allowInfinity = false): void {
	if (value < 0 || Number.isNaN(value) || (!allowInfinity && !Number.isFinite(value))) {
		throw new RangeError(`${name} must be a non-negative duration`);
	}
}

export function ttlState(loadedAt: number, now: number, policy: TtlPolicy): TtlState {
	assertDuration(policy.freshForMs, 'freshForMs');
	assertDuration(policy.staleForMs, 'staleForMs', true);
	const age = Math.max(0, now - loadedAt);
	if (age < policy.freshForMs) return 'fresh';
	if (age < policy.freshForMs + policy.staleForMs) return 'stale';
	return 'expired';
}

export interface WeakMemo<K extends object, V> {
	(key: K): V;
	/** Forget every memoized value so tests can start from fresh shared state. */
	clear(): void;
}

/**
 * Memoize one value per owner object without retaining the owner. Holds caches and
 * budgets that live as long as a dependency bundle, bucket, or config object does.
 */
export function weakMemo<K extends object, V>(create: (key: K) => V): WeakMemo<K, V> {
	let values = new WeakMap<K, { value: V }>();
	const memo = (key: K): V => {
		const existing = values.get(key);
		if (existing) return existing.value;
		const value = create(key);
		values.set(key, { value });
		return value;
	};
	memo.clear = () => {
		values = new WeakMap();
	};
	return memo;
}

export interface LazyMapOptions {
	maxSize: number;
}

interface LazyLoadOptions<V> {
	force?: boolean;
	cacheIf?: (value: V) => boolean;
}

interface Pending<V> {
	promise: Promise<V>;
	state: { superseded: boolean };
}

function assertWeight(value: number, name: string): void {
	if (!Number.isFinite(value) || value < 0) {
		throw new RangeError(`${name} must be a finite non-negative number`);
	}
}

export interface LruWeight<V> {
	weigh: (value: V) => number;
	maxWeight: number;
}

/**
 * Map bounded to `maxSize` entries, and optionally to a total `maxWeight`, that evicts the
 * least recently used on insert. A value heavier than `maxWeight` is not retained.
 */
export class BoundedLruMap<K, V> {
	private readonly values = new Map<K, { value: V }>();
	private readonly weights = new Map<K, number>();
	private totalWeight = 0;

	constructor(
		private readonly maxSize: number,
		private readonly weight?: LruWeight<V>,
	) {
		if (!Number.isInteger(maxSize) || maxSize <= 0) {
			throw new RangeError('maxSize must be a positive integer');
		}
		if (weight) assertWeight(weight.maxWeight, 'maxWeight');
	}

	get size(): number {
		return this.values.size;
	}

	has(key: K): boolean {
		return this.values.has(key);
	}

	/** Returns the value and marks it most recently used. */
	get(key: K): V | undefined {
		return this.getEntry(key)?.value;
	}

	getEntry(key: K): Readonly<{ value: V }> | undefined {
		const entry = this.values.get(key);
		if (!entry) return undefined;
		this.values.delete(key);
		this.values.set(key, entry);
		return entry;
	}

	/** Returns the value without changing eviction order. */
	peek(key: K): V | undefined {
		return this.values.get(key)?.value;
	}

	set(key: K, value: V): void {
		// Weigh before mutating so a throwing or invalid weight leaves the map unchanged.
		const weight = this.weight?.weigh(value);
		if (weight !== undefined) assertWeight(weight, 'weight');
		this.delete(key);
		this.values.set(key, { value });
		if (weight !== undefined) {
			this.weights.set(key, weight);
			this.totalWeight += weight;
		}
		while (
			this.values.size > this.maxSize ||
			(this.weight && this.totalWeight > this.weight.maxWeight)
		) {
			const oldest = this.values.keys().next();
			if (oldest.done) return;
			this.delete(oldest.value);
		}
	}

	delete(key: K): boolean {
		this.totalWeight -= this.weights.get(key) ?? 0;
		this.weights.delete(key);
		return this.values.delete(key);
	}

	clear(): void {
		this.values.clear();
		this.weights.clear();
		this.totalWeight = 0;
	}
}

/**
 * Shares one in-flight promise per key and forgets it on settlement, so a burst of
 * concurrent callers costs one load and the next call after it loads again. Compare
 * `cachedRead`, which keeps results for the owner's lifetime, and `LazyMap`, which
 * caches values.
 */
export class SingleFlight<K, V> {
	private readonly pending = new Map<K, Promise<V>>();

	get size(): number {
		return this.pending.size;
	}

	has(key: K): boolean {
		return this.pending.has(key);
	}

	run(key: K, load: () => Promise<V>): Promise<V> {
		const existing = this.pending.get(key);
		if (existing) return existing;
		let started: Promise<V>;
		try {
			started = load();
		} catch (error) {
			started = Promise.reject(error instanceof Error ? error : new Error(String(error)));
		}
		const promise = started.finally(() => {
			if (this.pending.get(key) === promise) this.pending.delete(key);
		});
		this.pending.set(key, promise);
		return promise;
	}

	/** Later callers start a new load; the dropped promise still settles for its callers. */
	delete(key: K): boolean {
		return this.pending.delete(key);
	}
}

interface MemoEntry<T> {
	promise: Promise<T>;
	settled?: { value: T };
}

interface MemoNode<T> {
	children: Map<unknown, MemoNode<T>>;
	entry?: MemoEntry<T>;
}

/** One request or operation owns a memo. Key elements use Map equality (SameValueZero). */
export class PromiseMemo<T = unknown> {
	static namespace<V>() {
		return weakMemo((_scope: PromiseMemo) => new PromiseMemo<V>());
	}

	private readonly root: MemoNode<T> = { children: new Map() };

	read(
		key: readonly unknown[],
		load: () => T | PromiseLike<T>,
		options: { isValid?: (value: T) => boolean } = {},
	): Promise<T> {
		let node = this.root;
		for (const part of key) {
			let child = node.children.get(part);
			if (!child) {
				child = { children: new Map() };
				node.children.set(part, child);
			}
			node = child;
		}
		const existing = node.entry;
		try {
			if (
				existing &&
				(!existing.settled || !options.isValid || options.isValid(existing.settled.value))
			) {
				return existing.promise;
			}
		} catch (error) {
			if (node.entry === existing) delete node.entry;
			return Promise.reject(error instanceof Error ? error : new Error(String(error)));
		}
		const entry: MemoEntry<T> = { promise: Promise.resolve().then(load) };
		entry.promise = entry.promise
			.then((value) => {
				entry.settled = { value };
				if (options.isValid && !options.isValid(value) && node.entry === entry) delete node.entry;
				return value;
			})
			.catch((error: unknown) => {
				if (node.entry === entry) delete node.entry;
				throw error;
			});
		node.entry = entry;
		return entry.promise;
	}
}

export class LazyMap<K, V> {
	private readonly values: BoundedLruMap<K, V>;
	private readonly pending = new Map<K, Pending<V>>();
	private readonly loadValue?: (key: K) => Promise<V>;

	/** Without a default loader, every load must pass one (`getOrLoad`, `reload({ load })`). */
	constructor(options: LazyMapOptions);
	constructor(loadValue: (key: K) => Promise<V>, options: LazyMapOptions);
	constructor(loadOrOptions: ((key: K) => Promise<V>) | LazyMapOptions, options?: LazyMapOptions) {
		const resolved = typeof loadOrOptions === 'function' ? options : loadOrOptions;
		if (!resolved) throw new TypeError('LazyMap options are required');
		if (typeof loadOrOptions === 'function') this.loadValue = loadOrOptions;
		this.values = new BoundedLruMap(resolved.maxSize);
	}

	get size(): number {
		return this.values.size;
	}

	getIfPresent(key: K): V | undefined {
		return this.values.get(key);
	}

	async get(key: K): Promise<V> {
		const entry = this.values.getEntry(key);
		return entry ? entry.value : this.reload(key);
	}

	reload(key: K, options: LazyLoadOptions<V> & { load?: (key: K) => Promise<V> } = {}): Promise<V> {
		const existing = this.pending.get(key);
		if (existing && !existing.state.superseded && !options.force) return existing.promise;
		if (existing) existing.state.superseded = true;

		const state = { superseded: false };
		const promise = Promise.resolve()
			.then(() => {
				const load = options.load ?? this.loadValue;
				if (!load) throw new Error('LazyMap load function is required');
				return load(key);
			})
			.then((loaded) => {
				if (!state.superseded) {
					if (options.cacheIf?.(loaded) === false) this.values.delete(key);
					else this.values.set(key, loaded);
					return loaded;
				}
				const entry = this.values.getEntry(key);
				return entry ? entry.value : loaded;
			})
			.finally(() => {
				if (this.pending.get(key)?.state === state) this.pending.delete(key);
			});
		this.pending.set(key, { promise, state });
		return promise;
	}

	getOrLoad(key: K, load: (key: K) => Promise<V>, options: LazyLoadOptions<V> = {}): Promise<V> {
		const entry = options.force ? undefined : this.values.getEntry(key);
		if (entry) return Promise.resolve(entry.value);
		return this.reload(key, { ...options, load });
	}

	hasPending(key: K): boolean {
		return this.pending.has(key);
	}

	/** Compare the promise returned by getOrLoad or reload before applying load-specific side effects. */
	isCurrentLoad(key: K, load: Promise<V>): boolean {
		const pending = this.pending.get(key);
		return pending?.promise === load && !pending.state.superseded;
	}

	set(key: K, value: V): void {
		const pending = this.pending.get(key);
		if (pending) pending.state.superseded = true;
		this.values.set(key, value);
	}

	delete(key: K): boolean {
		const pending = this.pending.get(key);
		if (pending) pending.state.superseded = true;
		return this.values.delete(key);
	}

	clear(): void {
		for (const pending of this.pending.values()) pending.state.superseded = true;
		this.pending.clear();
		this.values.clear();
	}
}

interface TimedValue<V> {
	value: V;
	loadedAt: number;
	nextRefreshAt: number;
}

export interface StaleWhileRevalidateCacheOptions<K, V> {
	/** Without a default loader, every `get` must pass one. */
	load?: (key: K) => Promise<V>;
	ttl: (value: V, key: K) => TtlPolicy;
	maxSize: number;
	backgroundRetryMs?: number;
	now?: () => number;
	onBackgroundError?: (error: unknown, key: K) => void;
}

export class StaleWhileRevalidateCache<K, V> {
	private readonly entries: LazyMap<K, TimedValue<V>>;
	private readonly refreshing = new Set<K>();
	private readonly now: () => number;
	private readonly backgroundRetryMs: number;

	constructor(private readonly options: StaleWhileRevalidateCacheOptions<K, V>) {
		this.now = options.now ?? (() => Date.now());
		this.backgroundRetryMs = options.backgroundRetryMs ?? 5_000;
		assertDuration(this.backgroundRetryMs, 'backgroundRetryMs');
		const { load } = options;
		this.entries = load
			? new LazyMap((key) => this.timed(load, key), { maxSize: options.maxSize })
			: new LazyMap({ maxSize: options.maxSize });
	}

	private async timed(load: (key: K) => Promise<V>, key: K): Promise<TimedValue<V>> {
		const value = await load(key);
		const now = this.now();
		return { value, loadedAt: now, nextRefreshAt: now };
	}

	/** `load` replaces the configured loader for this call only, e.g. when it closes over request state. */
	async get(key: K, load?: (key: K) => Promise<V>): Promise<V> {
		const timed = load === undefined ? undefined : (k: K) => this.timed(load, k);
		const cached = this.entries.getIfPresent(key);
		if (!cached) {
			return (timed ? await this.entries.getOrLoad(key, timed) : await this.entries.get(key)).value;
		}

		const now = this.now();
		switch (ttlState(cached.loadedAt, now, this.options.ttl(cached.value, key))) {
			case 'fresh':
				return cached.value;
			case 'stale':
				this.refreshInBackground(key, cached, now, timed);
				return cached.value;
			case 'expired':
				return (await this.entries.reload(key, timed ? { load: timed } : {})).value;
		}
	}

	hasPending(key: K): boolean {
		return this.entries.hasPending(key);
	}

	getIfPresent(key: K): V | undefined {
		return this.entries.getIfPresent(key)?.value;
	}

	set(key: K, value: V): void {
		const now = this.now();
		this.entries.set(key, { value, loadedAt: now, nextRefreshAt: now });
	}

	update(key: K, updateValue: (value: V) => V): boolean {
		const cached = this.entries.getIfPresent(key);
		if (!cached) return false;
		this.entries.set(key, { ...cached, value: updateValue(cached.value) });
		return true;
	}

	delete(key: K): boolean {
		return this.entries.delete(key);
	}

	clear(): void {
		this.entries.clear();
		this.refreshing.clear();
	}

	private refreshInBackground(
		key: K,
		cached: TimedValue<V>,
		now: number,
		load?: (key: K) => Promise<TimedValue<V>>,
	): void {
		if (this.refreshing.has(key) || now < cached.nextRefreshAt) return;
		this.refreshing.add(key);
		this.entries.set(key, { ...cached, nextRefreshAt: now + this.backgroundRetryMs });
		void this.entries
			.reload(key, load ? { load } : {})
			.catch((error: unknown) => this.options.onBackgroundError?.(error, key))
			.finally(() => this.refreshing.delete(key));
	}
}
