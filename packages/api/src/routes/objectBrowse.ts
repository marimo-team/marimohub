import { HTTPException } from 'hono/http-exception';
import {
	KeyedAdmission,
	noopMetrics,
	NotFoundError,
	ResourceExhaustedError,
	weakMemo,
} from '@marimo-hub/core';
import type { ObjectBody } from '@marimo-hub/core';
import type { ApiDeps } from '../context';

export {
	clearObjectCredentialCacheForTests,
	makeObjectBrowseContext,
	runObjectBrowse,
} from '../integrations/objectBrowseContext';

type DownloadLimits = NonNullable<NonNullable<ApiDeps['dataBrowser']>['objectBrowser']>;

const downloadGate = weakMemo((limits: DownloadLimits) => {
	const exhausted = () =>
		new ResourceExhaustedError('Too many object downloads are active — try again later.');
	return new KeyedAdmission<string>(
		limits.maxConcurrentDownloads,
		limits.maxConcurrentDownloadsPerUser,
		{ global: exhausted, perKey: exhausted },
	);
});

export function acquireDownload(
	deps: ApiDeps,
	userId: string,
	operation: 'download' | 'inline' = 'download',
): () => void {
	const limits = deps.dataBrowser?.objectBrowser;
	if (!limits) throw new NotFoundError('Object downloads are not enabled on this deployment.');
	const gate = downloadGate(limits);
	// The limits object is edited in place after the gate exists, so apply the current values.
	gate.reconfigure(limits.maxConcurrentDownloads, limits.maxConcurrentDownloadsPerUser);
	const tags = { operation };
	const emitter = deps.metrics ?? noopMetrics;
	let release: () => void;
	try {
		release = gate.acquire(userId);
	} catch (error) {
		emitter.increment('object_browser.download.rejected', 1, tags);
		throw error;
	}
	emitter.gauge('object_browser.download.active', gate.activeCount);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		release();
		emitter.gauge('object_browser.download.active', gate.activeCount);
	};
}

export function streamObjectBody(
	object: ObjectBody,
	release: () => void,
	onFinish: () => void,
	signal?: AbortSignal,
	onCancel?: () => void,
): ReadableStream<Uint8Array> {
	return streamDownload(object.body, signal, {
		onCancel,
		onFinish() {
			try {
				object.close();
			} finally {
				try {
					onFinish();
				} finally {
					release();
				}
			}
		},
	});
}

export function streamDownload(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	{ onFinish, onCancel }: { onFinish?: () => void; onCancel?: () => void } = {},
): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	let stopped = false;
	let streamController: ReadableStreamDefaultController<Uint8Array>;
	const finish = () => {
		stopped = true;
		signal?.removeEventListener('abort', abort);
		try {
			reader.releaseLock();
		} finally {
			onFinish?.();
		}
	};
	const cancel = async (reason: unknown) => {
		if (stopped) return;
		stopped = true;
		try {
			await reader.cancel(reason);
		} finally {
			finish();
		}
	};
	const abort = () => {
		if (stopped) return;
		const reason: unknown =
			signal?.reason ?? new DOMException('The object download was aborted.', 'AbortError');
		streamController.error(reason);
		void cancel(reason).catch(() => {});
	};
	return new ReadableStream<Uint8Array>(
		{
			start(controller) {
				streamController = controller;
				if (signal?.aborted) abort();
				else signal?.addEventListener('abort', abort, { once: true });
			},
			async pull(controller) {
				try {
					const next = await reader.read();
					if (stopped) return;
					if (next.done) {
						controller.close();
						finish();
					} else {
						controller.enqueue(next.value);
					}
				} catch (error) {
					if (stopped) return;
					controller.error(error);
					finish();
				}
			},
			cancel(reason) {
				const pending = cancel(reason);
				onCancel?.();
				return pending;
			},
		},
		{ highWaterMark: 0 },
	);
}

export { objectContentDisposition } from '../contentDisposition';

export function safeObjectContentType(contentType: string, inline: boolean): string {
	if (!inline) return 'application/octet-stream';
	return ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(contentType)
		? contentType
		: 'application/octet-stream';
}

export function validRangeHeader(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (!/^bytes=(?:\d+-\d*|\d*-\d+)$/.test(value)) {
		throw new HTTPException(416, { message: 'Only one valid byte range is supported.' });
	}
	return value;
}
