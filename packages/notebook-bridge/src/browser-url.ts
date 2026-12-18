import { randomIdentifier } from './protocol';

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export function browserRuntimeTemplate(value: string): string {
	const template = value.startsWith('https://{id}.') && value.split('{id}').length === 2;
	const url = new URL(value.replace('{id}', 'runtime-instance'));
	const local = loopback.has(url.hostname);
	const [label, ...suffix] = url.hostname.split('.');
	if (
		(!local && !template) ||
		(template && (label !== 'runtime-instance' || suffix.length === 0 || suffix.includes(''))) ||
		(!template && value.includes('{id}')) ||
		url.username ||
		url.password ||
		value.includes('?') ||
		value.includes('#') ||
		(url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
	) {
		throw new Error(
			'Browser runtime requires a separate HTTPS {id} origin template (fixed HTTP loopback is allowed)',
		);
	}
	return template ? url.href.replace('runtime-instance', '{id}') : url.href;
}

export function assertBrowserRuntimeHost(host: string, hub: string) {
	// A loopback URL resolves on the visitor's device, outside a remote Hub's control.
	if ((loopback.has(host) || host.endsWith('.localhost')) && !loopback.has(hub))
		throw new Error('A loopback browser runtime requires a loopback Hub');
}

export function browserRuntimeUrl(value: string, parentOrigin: string): URL {
	const url = new URL(browserRuntimeTemplate(value).replace('{id}', randomIdentifier(crypto)));
	// A Hub behind a proxy may have no configured public origin. Check the live host too.
	const hub = new URL(parentOrigin).hostname.replace(/\.$/, '');
	const host = url.hostname.replace(/\.$/, '');
	assertBrowserRuntimeHost(host, hub);
	if (host === hub || host.endsWith(`.${hub}`) || hub.endsWith(`.${host}`))
		throw new Error('Browser runtime must use a separate hostname from the Hub');
	url.searchParams.set('parentOrigin', parentOrigin);
	return url;
}
