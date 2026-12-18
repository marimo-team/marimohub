import { describe, expect, it } from 'vitest';
import { resolveBrowserRuntimeUrl } from './browserRuntime';

describe('browser runtime URL', () => {
	it.each(['http://localhost:8771/hub/', 'http://localhost:5175/'])(
		'rejects a loopback URL sharing Hub cookies with %s',
		(base) => {
			expect(() =>
				resolveBrowserRuntimeUrl({
					MARIMOHUB_BROWSER_RUNTIME_URL: 'http://localhost:8771/editor/',
					MARIMOHUB_APP_BASE_URL: base,
				}),
			).toThrow();
		},
	);

	it.each(['http://127.0.0.1:8771/', 'http://[::1]/', 'https://{id}.localhost/'])(
		'rejects %s on a remote Hub',
		(url) => {
			expect(() =>
				resolveBrowserRuntimeUrl({
					MARIMOHUB_BROWSER_RUNTIME_URL: url,
					MARIMOHUB_APP_BASE_URL: 'https://hub.example/',
				}),
			).toThrow('loopback Hub');
		},
	);

	it('checks the identity callback host even without an app base URL', () => {
		expect(() =>
			resolveBrowserRuntimeUrl({
				MARIMOHUB_BROWSER_RUNTIME_URL: 'https://{id}.runtime.hub.example/',
				MARIMOHUB_AUTH_OIDC_REDIRECT_URI: 'https://hub.example/callback',
			}),
		).toThrow('separate hostname');
	});

	it('is opt-in and accepts an isolated origin or development loopback', () => {
		expect(resolveBrowserRuntimeUrl({})).toBeUndefined();
		expect(
			resolveBrowserRuntimeUrl({
				MARIMOHUB_BROWSER_RUNTIME_URL: 'https://{id}.wasm.example/runtime/',
			}),
		).toBe('https://{id}.wasm.example/runtime/');
		expect(
			resolveBrowserRuntimeUrl({ MARIMOHUB_BROWSER_RUNTIME_URL: 'http://127.0.0.1:8771/' }),
		).toBe('http://127.0.0.1:8771/');
	});
	it.each([
		'https://wasm.example/',
		'https://{id}./',
		'https://{id}..example.net/',
		'https://wasm.example/path://{id}.example/',
		'https://{id}.wasm.example/?',
		'http://127.0.0.1/{id}/',
		'https://{id}.wasm.example/?token=x',
		'https://{id}.wasm.example/#x',
		'https://{id}.wasm.example/{id}/',
		'http://{id}.wasm.example/',
		'http://user:pass@127.0.0.1:8771/',
		'http://127.0.0.1:8771/?token=x',
		'https://wasm.example/{id}',
		'javascript:alert(1)',
		'http://wasm.example/',
		'https://user:pass@wasm.example/',
		'https://wasm.example/?token=x',
		'https://wasm.example/#x',
		'https://hub.example/wasm',
	])('rejects %s', (url) => {
		expect(() =>
			resolveBrowserRuntimeUrl({
				MARIMOHUB_BROWSER_RUNTIME_URL: url,
				MARIMOHUB_APP_BASE_URL: 'https://hub.example/',
			}),
		).toThrow();
	});
});
