import { hostsOverlap } from '@marimo-hub/core/host-isolation';
import {
	assertBrowserRuntimeHost,
	browserRuntimeTemplate,
} from '@marimo-hub/notebook-bridge/browser-url';
import type { Env } from './env';
import { ConfigError } from './errors';

export function resolveBrowserRuntimeUrl(env: Env): string | undefined {
	const variable = 'MARIMOHUB_BROWSER_RUNTIME_URL';
	const value = env[variable]?.trim();
	if (!value) return undefined;
	try {
		const template = browserRuntimeTemplate(value);
		const host = new URL(template.replace('{id}', 'runtime-instance')).hostname;
		for (const origin of [env.MARIMOHUB_APP_BASE_URL, env.MARIMOHUB_AUTH_OIDC_REDIRECT_URI]) {
			if (!origin) continue;
			const hub = new URL(origin).hostname;
			assertBrowserRuntimeHost(host, hub);
			if (hostsOverlap(host, hub))
				throw new ConfigError('Browser runtime must use a separate hostname from the Hub', {
					variable,
				});
		}
		return template;
	} catch (error) {
		if (error instanceof ConfigError) throw error;
		throw new ConfigError(error instanceof Error ? error.message : 'Invalid browser runtime URL', {
			variable,
			remediation:
				'Use a separate HTTPS origin such as https://{id}.wasm.example.net/ without credentials, query or fragment.',
		});
	}
}
