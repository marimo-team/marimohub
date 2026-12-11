/**
 * The two built-in `SandboxExposure` strategies — pure URL shaping (no I/O beyond
 * HMAC). Request-time forwarding for `proxy` mode lives in the API/server tiers.
 */
import type {
	ExposureContext,
	ExposurePreparation,
	ExposureResult,
	SandboxExposure,
} from '../../ports/sandboxExposure';
import type { Session } from '../../schema';
import { joinUrlPath } from '../../url';
import { signProxyToken } from './proxyToken';

export function kernelBasePathFromUrl(sandboxUrl?: string): string {
	if (!sandboxUrl) return '';
	try {
		return new URL(sandboxUrl).pathname.replace(/\/+$/, '');
	} catch {
		return '';
	}
}

/**
 * marimo's `--base-url` inside the sandbox, for callers that reach the kernel on loopback.
 * Only `proxy` exposure (which persists `sandbox_origin_url`) starts marimo under a base
 * path; in `subdomain` mode marimo serves at root whatever path the adapter URL carries.
 */
export function localKernelBasePath(
	session: Pick<Session, 'sandbox_url' | 'sandbox_origin_url'>,
): string {
	return session.sandbox_origin_url ? kernelBasePathFromUrl(session.sandbox_url) : '';
}

/**
 * `subdomain` (default) — the browser reaches the kernel directly on its isolated
 * domain. When auth is enabled, the adapter URL carries marimo's access token.
 * There is no proxying or marimo base path.
 */
export class SubdomainExposure implements SandboxExposure {
	readonly mode = 'subdomain' as const;

	// The provisioner partitions the cookie only for an HTTPS kernel URL, because browsers drop
	// `Secure` cookies over HTTP.
	async prepare(ctx: ExposureContext): Promise<ExposurePreparation> {
		return ctx.kernelAuthToken ? { cookiePartitioned: true } : {};
	}

	async finalize(exposedUrl: string, ctx: ExposureContext): Promise<ExposureResult> {
		const url = new URL(exposedUrl);
		if (url.searchParams.has('access_token')) {
			throw new Error('Sandbox exposure URL contains reserved access_token query parameter');
		}
		if (ctx.kernelAuthToken !== undefined) {
			url.searchParams.set('access_token', ctx.kernelAuthToken);
		}
		return { clientUrl: url.toString() };
	}
}

type ProxyRoute = Pick<ExposureContext, 'projectId' | 'sessionId' | 'appBaseUrl'>;

/**
 * `proxy` — the kernel is reached through the app at `${appBaseUrl}/proxy/<token>/`.
 * `<token>` signs the session id (see `signProxyToken`); the same deterministic
 * token is used for both marimo's `--base-url` and the client URL, so the kernel's
 * own asset/websocket links resolve under the proxied prefix without response
 * rewriting. The compute adapter's `exposePort()` URL becomes the server-reachable
 * origin the forwarder targets.
 */
export class ProxyExposure implements SandboxExposure {
	readonly mode = 'proxy' as const;

	/** Public so the API's proxy forwarder can verify routing tokens with the same secret. */
	constructor(readonly signingSecret: string) {}

	private async publicUrlFor(ctx: ProxyRoute): Promise<string> {
		const token = await signProxyToken(ctx.projectId, ctx.sessionId, this.signingSecret);
		return joinUrlPath(ctx.appBaseUrl, `/proxy/${token}`);
	}

	/** The URL a browser opens. It depends on the session alone, so it is known before a sandbox is. */
	async clientUrl(ctx: ProxyRoute): Promise<string> {
		return `${await this.publicUrlFor(ctx)}/`;
	}

	async prepare(ctx: ExposureContext): Promise<ExposurePreparation> {
		const url = await this.publicUrlFor(ctx);
		return { baseUrl: new URL(url).pathname, publicUrl: `${url}/` };
	}

	async finalize(exposedUrl: string, ctx: ExposureContext): Promise<ExposureResult> {
		return { clientUrl: await this.clientUrl(ctx), originUrl: exposedUrl };
	}
}
