export type HttpUrlProtocol = 'http:' | 'https:';

export type HttpUrlParseResult =
	| { ok: true; url: URL }
	| { ok: false; issue: 'invalid' | 'protocol' | 'credentials' | 'hostname' };

export interface ParseHttpUrlOptions {
	protocols?: readonly HttpUrlProtocol[];
	allowCredentials?: boolean;
}

export function normalizeBasePath(pathname: string): string {
	const normalized = pathname.replaceAll(/^\/+|\/+$/g, '');
	return normalized ? `/${normalized}` : '/';
}

export function basePathFromUrl(value: string | URL): string {
	return normalizeBasePath(new URL(value).pathname);
}

export function baseHrefFromUrl(value: string | URL): string {
	const pathname = basePathFromUrl(value);
	return pathname === '/' ? '/' : `${pathname}/`;
}

export function normalizeBaseUrl(value: string | URL): string {
	const url = new URL(value);
	url.pathname = normalizeBasePath(url.pathname);
	url.search = '';
	url.hash = '';
	return url.pathname === '/' ? url.href.slice(0, -1) : url.href;
}

export function mcpResourceUrl(publicBaseUrl: string): string {
	return `${publicBaseUrl}/mcp`;
}

export function joinUrlPath(baseUrl: string, path: string): string {
	const url = new URL(baseUrl);
	const basePath = normalizeBasePath(url.pathname);
	url.pathname = `${basePath === '/' ? '' : basePath}/${path.replace(/^\/+/, '')}`;
	url.search = '';
	url.hash = '';
	return url.toString();
}

export function parseHttpUrl(value: string, options: ParseHttpUrlOptions = {}): HttpUrlParseResult {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return { ok: false, issue: 'invalid' };
	}
	const protocols: readonly string[] = options.protocols ?? ['http:', 'https:'];
	if (!protocols.includes(url.protocol)) {
		return { ok: false, issue: 'protocol' };
	}
	if (!url.hostname) return { ok: false, issue: 'hostname' };
	if (!options.allowCredentials && (url.username !== '' || url.password !== '')) {
		return { ok: false, issue: 'credentials' };
	}
	return { ok: true, url };
}

export function requireHttpsUrl(value: string, label: string): string {
	const parsed = parseHttpUrl(value, { protocols: ['https:'] });
	if (!parsed.ok && parsed.issue === 'protocol') throw new Error(`${label} must use HTTPS`);
	if (!parsed.ok) throw new Error(`Invalid ${label}`);
	return value;
}

/** Asset bases sent to browsers must not expose credentials, query tokens, or fragments. */
export function parseAssetBaseUrl(value: string | undefined): URL | undefined {
	if (!value) return undefined;
	const parsed = parseHttpUrl(value, { protocols: ['https:'] });
	return parsed.ok && !parsed.url.search && !parsed.url.hash ? parsed.url : undefined;
}

/** An exact marimo release version path segment, such as `0.17.2` or `0.17.2.dev3`. */
export const MARIMO_VERSION_PATTERN = String.raw`\d+\.\d+\.\d+(?:[a-zA-Z][a-zA-Z0-9]*)?(?:[.-][a-zA-Z0-9]+)*`;

/** The content-hash suffix that marks a bundler's immutable file name, before its extension. */
export const HASHED_ASSET_PATTERN = String.raw`[-_][a-zA-Z0-9_-]{6,}`;
