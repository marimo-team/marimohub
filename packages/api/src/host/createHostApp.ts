import { createHostApp as createHostProtocolApp } from '@marimo-hub/host-protocol';
import type { ResolvedApiDeps } from '../context';
import { describeError, logEvent } from '../log';
import { runOutputRoutes } from './runOutputs';
import { createHubHostPlatform } from './platform';

export const HOST_PREFIX = '/api/host/v1';

export function createHostApp(deps: ResolvedApiDeps) {
	const platform = createHubHostPlatform(deps);
	return createHostProtocolApp(
		platform,
		{
			realm: 'marimohub-host',
			pollIntervalMs: deps.host?.pollIntervalMs,
			onError: (error) =>
				logEvent({ level: 'error', event: 'host_request_failed', error: describeError(error) }),
		},
		runOutputRoutes(deps, platform),
	);
}
