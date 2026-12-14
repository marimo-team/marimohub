import { AsyncLocalStorage } from 'node:async_hooks';
import type { Bucket } from '@marimo-hub/core/ports/bucket';
import type { MiddlewareHandler } from 'hono';
import { routePath } from 'hono/route';
import { logEvent } from './log';

const emptyCounts = {
	get: 0,
	head: 0,
	list: 0,
	put: 0,
	delete: 0,
	getStream: 0,
	putStream: 0,
	multipart_create: 0,
	multipart_putPart: 0,
	multipart_complete: 0,
	multipart_abort: 0,
};
type Counts = typeof emptyCounts;
function isOperation(value: string): value is keyof Counts {
	return Object.hasOwn(emptyCounts, value);
}

export class RequestStorage {
	private readonly current = new AsyncLocalStorage<{ counts: Counts; closed: boolean }>();

	wrap = (bucket: Bucket): Bucket => this.wrapOperations(bucket);

	private wrapOperations<T extends object>(bucket: T, prefix = ''): T {
		const methods = new Map<PropertyKey, unknown>();
		return new Proxy(bucket, {
			get: (target, property) => {
				const value: unknown = Reflect.get(target, property, target);
				if (
					property === 'multipart' &&
					!prefix &&
					value !== null &&
					(typeof value === 'object' || typeof value === 'function')
				) {
					if (!methods.has(property))
						methods.set(property, this.wrapOperations(value, 'multipart_'));
					return methods.get(property);
				}
				if (typeof value !== 'function') return value;
				if (!methods.has(property))
					methods.set(property, (...args: unknown[]) => {
						const request = this.current.getStore();
						const operation = `${prefix}${String(property)}`;
						if (request && !request.closed && isOperation(operation)) request.counts[operation]++;
						const result: unknown = value.apply(target, args);
						return result;
					});
				return methods.get(property);
			},
		});
	}

	middleware: MiddlewareHandler = async (c, next) => {
		const started = performance.now();
		const request = {
			counts: { ...emptyCounts },
			closed: false,
		};
		await this.current.run(request, async () => {
			try {
				await next();
			} finally {
				request.closed = true;
				// Static, `/_marimo`, and kernel-proxy traffic would dominate info-level log volume.
				const notable =
					c.req.path.startsWith('/api/') ||
					Object.values(request.counts).some((count) => count > 0);
				logEvent({
					level: notable ? 'info' : 'debug',
					event: 'request',
					method: c.req.method,
					route: routePath(c, -1) || 'unmatched',
					status: c.res.status,
					duration_ms: Math.round(performance.now() - started),
					storage_ops: { ...request.counts },
				});
			}
		});
	};
}
