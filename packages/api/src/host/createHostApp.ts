import { createHostApp as createHostProtocolApp } from '@marimo-hub/host-protocol';
import type { ResolvedApiDeps } from '../context';
import { describeError, logEvent } from '../log';
import { createHubHostPlatform } from './platform';

export const HOST_PREFIX = '/api/host/v1';

export function createHostApp(deps: ResolvedApiDeps) {
	return createHostProtocolApp(createHubHostPlatform(deps), {
		realm: 'marimohub-host',
		pollIntervalMs: deps.host?.pollIntervalMs,
		onError: (error) =>
			logEvent({ level: 'error', event: 'host_request_failed', error: describeError(error) }),
	});
}
