import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_THEME_CONFIG } from '@marimo-hub/core/theme';
import { bootstrap } from './bootstrap';
import { queryClient } from './api/queryClient';
import { systemKeys, userKeys } from './api/queryKeys';
import { deferred } from './test/deferred';
import type { InitialRoutes } from './lib/initialRoute';
import type { createAppRouter } from './appRouter';

const theme = vi.hoisted(() => ({
	getInitialTheme: vi.fn(() => 'dark'),
	applyThemeMode: vi.fn(),
	loadThemeConfig: vi.fn(),
	applyThemeConfig: vi.fn(),
}));
const render = vi.hoisted(() => vi.fn());
const appProps = vi.hoisted(() => vi.fn());
const preloadInitialRoute = vi.hoisted(() => vi.fn());
const fetch = vi.hoisted(() => vi.fn<(input: RequestInfo | URL) => Promise<Response>>());
const pendingFetches: ((response: Response) => void)[] = [];
const routers: ReturnType<typeof createAppRouter>[] = [];

vi.mock('@/lib/theme', () => theme);
vi.mock('@/lib/initialRoute', () => ({ preloadInitialRoute }));
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render }) }));
vi.mock('@tanstack/react-query-devtools', () => ({ ReactQueryDevtools: () => null }));

vi.mock('./appRouter', async (importOriginal) => {
	const actual = await importOriginal<{ createAppRouter: typeof createAppRouter }>();
	return {
		createAppRouter: (initialRoutes: InitialRoutes) => {
			const router = actual.createAppRouter(initialRoutes);
			routers.push(router);
			return router;
		},
	};
});
vi.mock('./App.tsx', async () => {
	const { useBranding } = await import('./context/BrandingContext');
	function App(props: { initialRoutes: InitialRoutes }) {
		appProps(props);
		const branding = useBranding();
		return (
			<div>
				{branding.name}:{branding.color_mode}
			</div>
		);
	}
	return { default: App };
});

beforeEach(() => {
	vi.resetAllMocks();
	preloadInitialRoute.mockResolvedValue({});
	theme.getInitialTheme.mockReturnValue('dark');
	theme.loadThemeConfig.mockResolvedValue(DEFAULT_THEME_CONFIG);
	document.body.innerHTML = '<div id="root"></div>';
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	fetch.mockImplementation(() => new Promise((resolve) => pendingFetches.push(resolve)));
	vi.stubGlobal('fetch', fetch);
});

afterEach(async () => {
	for (const router of routers.splice(0)) router.dispose();
	await queryClient.cancelQueries();
	for (const resolve of pendingFetches.splice(0))
		resolve(Response.json({ success: true, data: null }));
	queryClient.clear();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	document.body.innerHTML = '';
});

function requestedPaths(): string[] {
	return fetch.mock.calls.map(
		([input]) =>
			new URL(input instanceof Request ? input.url : String(input), 'http://localhost').pathname,
	);
}

describe('app bootstrap', () => {
	it('starts route loading before the theme and waits for it before rendering', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const route = deferred<InitialRoutes>();
		const themeApplied = deferred();
		theme.applyThemeConfig.mockImplementationOnce(() => themeApplied.resolve());
		preloadInitialRoute.mockReturnValue(route.promise);
		const ready = bootstrap();
		await themeApplied.promise;
		expect(preloadInitialRoute).toHaveBeenCalledBefore(theme.loadThemeConfig);
		expect(render).not.toHaveBeenCalled();
		const routes: InitialRoutes = { Home: () => <p>Home route</p> };
		route.resolve(routes);
		await ready;
		expect(render).toHaveBeenCalledOnce();
		renderToStaticMarkup(render.mock.calls[0][0]);
		expect(appProps.mock.lastCall?.[0].initialRoutes).toBe(routes);
	});

	it('renders the lazy routes when initial route loading fails', async () => {
		preloadInitialRoute.mockRejectedValue(new Error('Chunk unavailable'));
		await bootstrap();
		expect(render).toHaveBeenCalledOnce();
		expect(renderToStaticMarkup(render.mock.calls[0][0])).toContain('marimohub:user');
		expect(appProps).toHaveBeenLastCalledWith({ initialRoutes: {} });
	});

	it('renders the lazy routes when initial route loading exceeds its budget', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		preloadInitialRoute.mockReturnValue(new Promise(() => {}));
		const ready = bootstrap();
		await vi.advanceTimersByTimeAsync(1999);
		expect(render).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await ready;
		expect(render).toHaveBeenCalledOnce();
		renderToStaticMarkup(render.mock.calls[0][0]);
		expect(appProps).toHaveBeenLastCalledWith({ initialRoutes: {} });
	});

	it('requests the user and capabilities while the theme is still loading', async () => {
		const configLoad = deferred<typeof DEFAULT_THEME_CONFIG>();
		theme.loadThemeConfig.mockReturnValue(configLoad.promise);
		const ready = bootstrap();
		await vi.waitFor(() =>
			expect(requestedPaths()).toEqual(
				expect.arrayContaining(['/api/v1/me', '/api/v1/capabilities']),
			),
		);
		expect(render).not.toHaveBeenCalled();
		// The hooks read these keys, so they join the in-flight requests instead of refetching.
		for (const key of [userKeys.me(), systemKeys.capabilities()])
			expect(queryClient.getQueryState(key)?.fetchStatus).toBe('fetching');
		configLoad.resolve(DEFAULT_THEME_CONFIG);
		await ready;
		expect(render).toHaveBeenCalledOnce();
		expect(requestedPaths()).toHaveLength(2);
	});

	it('applies branding before the first render', async () => {
		const config = { ...DEFAULT_THEME_CONFIG, name: 'Research Hub', primary_color: '#123456' };
		const configLoad = deferred<typeof config>();
		theme.loadThemeConfig.mockReturnValue(configLoad.promise);
		const ready = bootstrap();
		expect(render).not.toHaveBeenCalled();
		expect(theme.applyThemeMode).toHaveBeenCalledExactlyOnceWith('dark');
		expect(theme.applyThemeMode).toHaveBeenCalledBefore(theme.loadThemeConfig);
		configLoad.resolve(config);
		await ready;
		expect(render).toHaveBeenCalledOnce();
		expect(theme.applyThemeConfig).toHaveBeenCalledExactlyOnceWith(config);
		expect(theme.applyThemeConfig).toHaveBeenCalledBefore(render);
		expect(theme.applyThemeMode).toHaveBeenCalledExactlyOnceWith('dark');
		expect(renderToStaticMarkup(render.mock.calls[0][0])).toContain('Research Hub');
	});

	it.each([
		['light', 'dark'],
		['dark', 'light'],
	] as const)(
		'overrides the preferred mode with the %s color mode before rendering',
		async (mode, preferred) => {
			theme.getInitialTheme.mockReturnValue(preferred);
			theme.loadThemeConfig.mockResolvedValue({ ...DEFAULT_THEME_CONFIG, color_mode: mode });
			await bootstrap();
			expect(render).toHaveBeenCalledOnce();
			expect(theme.applyThemeMode.mock.calls).toEqual([[preferred], [mode]]);
			expect(theme.applyThemeMode).toHaveBeenCalledBefore(theme.loadThemeConfig);
			expect(theme.applyThemeMode).toHaveBeenCalledBefore(render);
		},
	);

	it('preserves the forced color mode when applying branding fails', async () => {
		theme.loadThemeConfig.mockResolvedValue({ ...DEFAULT_THEME_CONFIG, color_mode: 'light' });
		theme.applyThemeConfig.mockImplementationOnce(() => {
			throw new Error('Branding failed');
		});
		await bootstrap();
		expect(render).toHaveBeenCalledOnce();
		expect(renderToStaticMarkup(render.mock.calls[0][0])).toContain('marimohub:light');
		expect(theme.applyThemeMode).toHaveBeenLastCalledWith('light');
	});

	it.each(['light', 'dark'] as const)(
		'applies the preferred %s mode before rendering when configuration loading throws',
		async (mode) => {
			const error = new Error('Theme configuration unavailable');
			theme.loadThemeConfig.mockRejectedValueOnce(error);
			theme.getInitialTheme.mockReturnValueOnce(mode);
			await bootstrap();
			expect(render).toHaveBeenCalledOnce();
			expect(theme.applyThemeMode).toHaveBeenCalledExactlyOnceWith(mode);
			expect(theme.applyThemeMode).toHaveBeenCalledBefore(render);
			expect(renderToStaticMarkup(render.mock.calls[0][0])).toContain('marimohub:user');
			expect(console.warn).toHaveBeenCalledWith(
				'Could not load the deployment theme. Using defaults.',
				error,
			);
		},
	);

	it.each(['getInitialTheme', 'applyThemeMode'] as const)(
		'still loads the deployment theme when %s fails unexpectedly',
		async (operation) => {
			const error = new Error('Preferred mode failed');
			theme.loadThemeConfig.mockResolvedValue({ ...DEFAULT_THEME_CONFIG, name: 'Research Hub' });
			theme[operation].mockImplementationOnce(() => {
				throw error;
			});
			await bootstrap();
			expect(render).toHaveBeenCalledOnce();
			expect(theme.applyThemeConfig).toHaveBeenCalledOnce();
			expect(renderToStaticMarkup(render.mock.calls[0][0])).toContain('Research Hub:user');
			expect(console.warn).toHaveBeenCalledWith('Could not apply the preferred color mode.', error);
		},
	);

	it.each([
		['applyThemeMode', 'dark'],
		['applyThemeConfig', 'user'],
	] as const)(
		'renders with the available configuration when %s fails after loading',
		async (operation, color_mode) => {
			const error = new Error('Theme initialization failed');
			theme.loadThemeConfig.mockResolvedValue({
				...DEFAULT_THEME_CONFIG,
				name: 'Research Hub',
				color_mode,
			});
			if (operation === 'applyThemeMode') {
				theme.applyThemeMode
					.mockImplementationOnce(() => {})
					.mockImplementationOnce(() => {
						throw error;
					});
			} else {
				theme.applyThemeConfig.mockImplementationOnce(() => {
					throw error;
				});
			}
			await bootstrap();
			expect(render).toHaveBeenCalledOnce();
			expect(renderToStaticMarkup(render.mock.calls[0][0])).toContain(`Research Hub:${color_mode}`);
			expect(console.warn).toHaveBeenCalledWith(
				'Could not fully initialize the deployment theme.',
				error,
			);
		},
	);
});
