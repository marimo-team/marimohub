import type { ReactElement, ReactNode } from 'react';
import { Suspense } from 'react';
import { render, renderHook } from '@testing-library/react';
import type { RenderHookOptions, RenderOptions } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import type { Options as UserEventOptions } from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { vi } from 'vitest';
import { DEFAULT_THEME_CONFIG } from '@marimo-hub/core/theme';
import type { ThemeConfig } from '@marimo-hub/core/theme';
import { ErrorBoundary } from '@/components/ui';
import { BrandingContext } from '@/context/BrandingContext';
import { createQueryClient } from '@/api/queryClient';

export function createTestQueryClient(): QueryClient {
	const client = createQueryClient();
	// Explicit per-query retry policies still inherit retryDelay, so tests need both
	// defaults to avoid waiting on production backoff.
	const defaults = client.getDefaultOptions();
	client.setDefaultOptions({
		...defaults,
		queries: { ...defaults.queries, retry: false, retryDelay: 0 },
		mutations: { ...defaults.mutations, retry: false, retryDelay: 0 },
	});
	return client;
}

interface ProviderOptions {
	client?: QueryClient;
	route?: string | string[];
	toaster?: boolean;
	suspenseFallback?: ReactNode;
	errorBoundary?: boolean;
	branding?: Partial<ThemeConfig>;
}

function createWrapper({
	client = createTestQueryClient(),
	route,
	toaster = true,
	suspenseFallback = null,
	errorBoundary = false,
	branding,
}: ProviderOptions) {
	const brandingValue = branding && { ...DEFAULT_THEME_CONFIG, ...branding };
	return function TestWrapper({ children }: { children: ReactNode }) {
		const content = errorBoundary ? (
			<ErrorBoundary fallback={<div>Request failed</div>}>{children}</ErrorBoundary>
		) : (
			children
		);
		let tree = (
			<QueryClientProvider client={client}>
				<Suspense fallback={suspenseFallback}>{content}</Suspense>
				{toaster && <Toaster />}
			</QueryClientProvider>
		);
		if (brandingValue) {
			tree = <BrandingContext value={brandingValue}>{tree}</BrandingContext>;
		}
		if (route) {
			tree = (
				<MemoryRouter initialEntries={Array.isArray(route) ? route : [route]}>{tree}</MemoryRouter>
			);
		}
		return tree;
	};
}

export function renderWithClient(
	ui: ReactElement,
	options: Omit<RenderOptions, 'wrapper'> & ProviderOptions = {},
) {
	const {
		client = createTestQueryClient(),
		route,
		toaster,
		suspenseFallback,
		errorBoundary,
		branding,
		...renderOptions
	} = options;
	return {
		client,
		...render(ui, {
			...renderOptions,
			wrapper: createWrapper({
				client,
				route,
				toaster,
				suspenseFallback,
				errorBoundary,
				branding,
			}),
		}),
	};
}

export function renderHookWithClient<Result, Props>(
	callback: (initialProps: Props) => Result,
	options: Omit<RenderHookOptions<Props>, 'wrapper'> & ProviderOptions = {},
) {
	const {
		client = createTestQueryClient(),
		route,
		toaster,
		suspenseFallback,
		errorBoundary,
		branding,
		...hookOptions
	} = options;
	return {
		client,
		...renderHook(callback, {
			...hookOptions,
			wrapper: createWrapper({
				client,
				route,
				toaster,
				suspenseFallback,
				errorBoundary,
				branding,
			}),
		}),
	};
}

/**
 * user-event without the default per-step `setTimeout(0)`: a typed sentence costs
 * one act() flush instead of one macrotask per keystroke. Pass `{ delay: 0 }` back
 * for a test that must observe intermediate renders while typing.
 */
export function setupUser(options: UserEventOptions = {}) {
	return userEvent.setup({ delay: null, ...options });
}

export function installRangeClientRects() {
	Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
	return () => {
		delete (Range.prototype as Partial<Range>).getClientRects;
	};
}

export function installMatchMedia(matches = false): void {
	vi.stubGlobal('matchMedia', (query: string) => ({
		matches,
		media: query,
		onchange: null,
		addEventListener: () => {},
		removeEventListener: () => {},
		addListener: () => {},
		removeListener: () => {},
		dispatchEvent: () => false,
	}));
}

export function jsonOk(data: unknown, init: ResponseInit = {}): Response {
	const headers = new Headers(init.headers);
	headers.set('content-type', headers.get('content-type') ?? 'application/json');
	return Response.json(
		{ success: true, data },
		{
			...init,
			headers,
		},
	);
}

export function jsonError(code: string, message: string, status = 500): Response {
	const headers = new Headers({ 'content-type': 'application/json' });
	return Response.json(
		{ success: false, error: { code, message } },
		{
			status,
			headers,
		},
	);
}
