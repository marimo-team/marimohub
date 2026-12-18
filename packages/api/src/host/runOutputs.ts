import { canStartSessionMode, JobId, NotFoundError, RunId } from '@marimo-hub/core';
import type { AuthenticatedPrincipal } from '@marimo-hub/core';
import type { HostAppEnv } from '@marimo-hub/host-protocol';
import { Hono } from 'hono';
import type { ResolvedApiDeps } from '../context';
import { followStream } from '../jobs/follow';
import { loadReadableRun } from '../jobs/operations';
import { withRequestMemo } from '../requestMemo';
import { authorizationService, principalDeadline } from '../shared';
import { parseHostNotebookId } from './catalog';
import type { HubHostPlatform } from './platform';

export function runOutputRoutes(deps: ResolvedApiDeps, platform: HubHostPlatform) {
	const app = new Hono<HostAppEnv<AuthenticatedPrincipal>>();
	app.get('/notebooks/:id/jobs/:jid/runs/:rid/outputs', async (c) => {
		const { id, jid, rid } = c.req.param();
		const missing = () => new NotFoundError('Run output not found');
		const { projectId, notebookId, sessionId } = parseHostNotebookId(id);
		if (sessionId || !JobId.is(jid) || !RunId.is(rid)) throw missing();
		const principal = c.get('hostPrincipal');
		const authorize = async (user: AuthenticatedPrincipal) => {
			// A different replica can suspend the account while this stream is open.
			if (
				user.id !== principal.id ||
				(await deps.services.identities.isSuspended(user.id, { fresh: true }))
			)
				throw missing();
			const { target, run } = await loadReadableRun(
				withRequestMemo(deps),
				user,
				projectId,
				notebookId,
				jid,
				rid,
			);
			const role = authorizationService(deps).role(user, target.project);
			if (!canStartSessionMode({ role, viewerMode: deps.policy.viewerMode }, 'app'))
				throw missing();
			return run;
		};

		return followStream(deps, await authorize(principal), c.req.raw, {
			mode: 'outputs',
			expiresAt: principalDeadline(principal),
			reauthorize: async () => authorize(await platform.authenticate(c.req.raw)),
		});
	});
	return app;
}
