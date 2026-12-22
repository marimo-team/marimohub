import { withDeadline } from '@marimo-hub/core/async';
import { ResourceExhaustedError, UnavailableError } from '@marimo-hub/core/errors';
import type { IntegrationProbe, TablePreview } from '@marimo-hub/core/ports/integrations';
import { GoogleTokenCache, quotaError } from './auth';
import type { GoogleService } from './auth';

export interface GoogleBrowserOptions {
	probe: IntegrationProbe;
	testProbe?: IntegrationProbe;
	mode: 'metadata' | 'full';
	metadataTimeoutMs?: number;
	previewTimeoutMs?: number;
	previewMaxBytes?: number;
}

export type Operation = 'metadata' | 'preview' | 'test';
export type Get = (path: string, params?: Record<string, string>) => Promise<unknown>;
const endpoints: Record<GoogleService, string> = {
	BigQuery: 'https://bigquery.googleapis.com/bigquery/v2/projects/',
	'Google Sheets': 'https://sheets.googleapis.com/v4/spreadsheets/',
};

export class GoogleReadClient {
	private readonly tokens: GoogleTokenCache;
	constructor(
		private readonly service: GoogleService,
		private readonly options: GoogleBrowserOptions,
		private readonly responseError: (status: number, operation: Operation) => Error,
	) {
		this.tokens = new GoogleTokenCache(service);
	}

	checkSize(sample: TablePreview, message: string) {
		if (
			new TextEncoder().encode(JSON.stringify(sample)).byteLength >
			(this.options.previewMaxBytes ?? 1024 * 1024)
		)
			throw new UnavailableError(message);
		return sample;
	}

	// Token exchange and all reads for one operation share the same deadline.
	run<T>(
		credentials: string,
		operation: Operation,
		signal: AbortSignal | undefined,
		read: (get: Get) => Promise<T>,
	): Promise<T> {
		const { probe, testProbe, metadataTimeoutMs, previewTimeoutMs } = this.options;
		const transport = operation === 'test' ? (testProbe ?? probe) : probe;
		const timeoutMs =
			{ test: 10_000, metadata: metadataTimeoutMs, preview: previewTimeoutMs }[operation] ?? 30_000;
		return withDeadline(
			async (bounded) => {
				const token = await this.tokens.get(credentials, transport, bounded);
				return read(async (path, params) => {
					bounded.throwIfAborted();
					const url = new URL(`${endpoints[this.service]}${path}`);
					url.search = new URLSearchParams(params).toString();
					let response;
					try {
						response = await transport.fetch(url.toString(), {
							signal: bounded,
							headers: { Authorization: `Bearer ${token}` },
						});
					} catch (error) {
						if (error instanceof ResourceExhaustedError) throw quotaError();
						throw new UnavailableError(`${this.service} request failed.`);
					}
					if (response.status === 401) await this.tokens.invalidate(credentials, token);
					if (!response.ok) throw this.responseError(response.status, operation);
					try {
						return await response.json();
					} catch {
						throw new UnavailableError(`The ${this.service} request failed.`);
					}
				});
			},
			{
				signal,
				timeoutMs,
				timeoutError: () => new UnavailableError(`The ${this.service} request timed out.`),
				abortError: () => new UnavailableError(`The ${this.service} request was canceled.`),
			},
		);
	}
}
