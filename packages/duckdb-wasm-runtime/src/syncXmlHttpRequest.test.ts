import { describe, expect, it, vi } from 'vitest';
import type { MessagePort } from 'node:worker_threads';
import { resolveHttpBridge } from './httpBridge';
import type { HttpBridgeRequestMessage } from './httpBridge';
import { DUCKDB_EXTENSION_MANIFEST, DUCKDB_EXTENSION_ORIGIN } from './extensionManifest';
import { createSyncXmlHttpRequest, guardedExtensionsAvailable } from './syncXmlHttpRequest';

function setup() {
	const requests: HttpBridgeRequestMessage[] = [];
	const postMessage = vi.fn((message: HttpBridgeRequestMessage) => {
		requests.push(message);
		resolveHttpBridge(message, {
			status: 206,
			headers: { 'content-range': 'bytes 0-1/10' },
			body: new Uint8Array([1, 2]),
		});
	});
	const XMLHttpRequest = createSyncXmlHttpRequest({
		port: { postMessage } as unknown as MessagePort,
		executionNonce: 'execution-nonce-1',
		timeoutMs: 1,
	});
	return { XMLHttpRequest, postMessage, requests };
}

describe('synchronous DuckDB XMLHttpRequest', () => {
	it('forwards read and vended S3 signing headers and returns binary data', () => {
		const { XMLHttpRequest, requests } = setup();
		const request = new XMLHttpRequest();
		request.open('GET', 'https://objects.example.test/warehouse/data.parquet', false);
		request.setRequestHeader('Range', 'bytes=0-1');
		request.setRequestHeader('Authorization', 'Bearer worker-secret');
		request.setRequestHeader('X-Amz-Content-Sha256', 'payload-hash');
		request.setRequestHeader('X-Amz-Date', '20260814T120000Z');
		request.setRequestHeader('X-Amz-Security-Token', 'session-token');
		request.setRequestHeader('X-Iceberg-Access-Delegation', 'vended-credentials');
		request.responseType = 'arraybuffer';
		request.send(null);

		expect(requests[0].request).toEqual({
			url: 'https://objects.example.test/warehouse/data.parquet',
			method: 'GET',
			headers: {
				authorization: 'Bearer worker-secret',
				range: 'bytes=0-1',
				'x-amz-content-sha256': 'payload-hash',
				'x-amz-date': '20260814T120000Z',
				'x-amz-security-token': 'session-token',
			},
		});
		expect(requests[0].executionNonce).toBe('execution-nonce-1');
		expect(request.status).toBe(206);
		expect(new Uint8Array(request.response)).toEqual(new Uint8Array([1, 2]));
		expect(request.getResponseHeader('Content-Range')).toBe('bytes 0-1/10');
	});

	it('forwards HEAD requests', () => {
		const { XMLHttpRequest, requests } = setup();
		const request = new XMLHttpRequest();
		request.open('HEAD', 'https://objects.example.test/warehouse/data.parquet', false);
		request.send(null);

		expect(requests).toHaveLength(1);
		expect(requests[0].request).toEqual({
			url: 'https://objects.example.test/warehouse/data.parquet',
			method: 'HEAD',
			headers: {},
		});
		expect(request.status).toBe(206);
	});

	it.each(['line one\r\nx-forged: value', 'line one\nline two'])(
		'rejects a request header value containing a line break',
		(value) => {
			const { XMLHttpRequest, postMessage } = setup();
			const request = new XMLHttpRequest();
			request.open('GET', 'https://objects.example.test/warehouse/data.parquet', false);

			expect(() => request.setRequestHeader('Range', value)).toThrow('request header is invalid');
			expect(postMessage).not.toHaveBeenCalled();
		},
	);

	it('rejects asynchronous, write, and request-body traffic', () => {
		const { XMLHttpRequest, postMessage } = setup();
		const asyncRequest = new XMLHttpRequest();
		expect(() => asyncRequest.open('GET', 'https://example.test', true)).toThrow(
			'synchronous requests only',
		);

		const write = new XMLHttpRequest();
		write.open('POST', 'https://example.test', false);
		expect(() => write.send(null)).toThrow('method is not allowed');

		const body = new XMLHttpRequest();
		body.open('GET', 'https://example.test', false);
		expect(() => body.send('payload')).toThrow('request bodies are not allowed');
		expect(postMessage).not.toHaveBeenCalled();
	});

	it('rejects remote requests outside an active execution capability', () => {
		const postMessage = vi.fn();
		const XMLHttpRequest = createSyncXmlHttpRequest({
			port: { postMessage } as unknown as MessagePort,
		});
		const request = new XMLHttpRequest();
		request.open('GET', 'https://catalog.example.test/v1/config', false);

		expect(() => request.send(null)).toThrow('no active execution capability');
		expect(postMessage).not.toHaveBeenCalled();
	});

	it('denies extension names outside the pinned allowlist', () => {
		const { XMLHttpRequest, postMessage } = setup();
		const request = new XMLHttpRequest();
		request.open(
			'GET',
			'https://extensions.duckdb.org/v1.4.3/wasm_eh/spatial.duckdb_extension.wasm',
			false,
		);

		expect(() => request.send(null)).toThrow('extension is not allowlisted');
		expect(postMessage).not.toHaveBeenCalled();
	});

	it('only advertises guarded queries with a complete extension package', () => {
		expect(guardedExtensionsAvailable()).toBe(true);
		expect(
			guardedExtensionsAvailable(() => {
				throw new Error('missing asset');
			}),
		).toBe(false);
		expect(guardedExtensionsAvailable(() => new Uint8Array())).toBe(false);
	});

	it('fails locally when the JSON asset is missing', () => {
		const postMessage = vi.fn();
		const XMLHttpRequest = createSyncXmlHttpRequest({
			port: { postMessage } as unknown as MessagePort,
			loadExtension: () => {
				throw new Error('missing asset');
			},
		});
		const request = new XMLHttpRequest();
		request.open('GET', `${DUCKDB_EXTENSION_ORIGIN}${DUCKDB_EXTENSION_MANIFEST.json.file}`, false);
		expect(() => request.send(null)).toThrow('missing asset');
		expect(postMessage).not.toHaveBeenCalled();
	});

	it('rejects a corrupt allowlisted extension before returning bytes', () => {
		const postMessage = vi.fn();
		const XMLHttpRequest = createSyncXmlHttpRequest({
			port: { postMessage } as unknown as MessagePort,
			loadExtension: () => new Uint8Array([1, 2, 3]),
		});
		const request = new XMLHttpRequest();
		request.open(
			'GET',
			`${DUCKDB_EXTENSION_ORIGIN}${DUCKDB_EXTENSION_MANIFEST.iceberg.file}`,
			false,
		);

		expect(() => request.send(null)).toThrow('checksum mismatch');
		expect(postMessage).not.toHaveBeenCalled();
	});
});
