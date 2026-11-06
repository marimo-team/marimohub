import { HostNotebookId } from '@marimo-hub/core';
import { createRenderHostApp, HostProblemError } from '@marimo-hub/host-protocol';
import type { ApiDeps } from '../context';
import { rejectsMcpOnlyCredential } from '../shared';
import { loadHostNotebook } from './catalog';
import { hubErrorStatus } from './platform';

export const RENDER_PREFIX = '/api/render/v1';

export function createRenderApp(deps: ApiDeps) {
	return createRenderHostApp({
		errorStatus: hubErrorStatus,
		async load(request, id) {
			if (!deps.sandbox.captureRenders || deps.sandbox.exposure?.mode !== 'proxy')
				throw HostProblemError.notFound('Fast renders are disabled');
			const user = await deps.authenticator.authenticate(request);
			if (!user || rejectsMcpOnlyCredential(user))
				throw HostProblemError.unauthorized('Authentication required');
			if (
				[user.credential.expiresAt, user.entitlementsExpiresAt].some(
					(value) =>
						value !== undefined &&
						(!Number.isFinite(Date.parse(value)) || Date.parse(value) <= Date.now()),
				)
			)
				throw HostProblemError.unauthorized('Authorization has expired');
			if (await deps.services.identities.isSuspended(user.id))
				throw HostProblemError.forbidden('User account is suspended');
			let parsed;
			try {
				parsed = HostNotebookId.parse(id);
			} catch {
				throw HostProblemError.notFound('Notebook not found');
			}
			if (parsed.sessionId) throw HostProblemError.notFound('Saved render not found');
			const { project, notebook } = await loadHostNotebook(deps, user, id);
			const snapshot = await deps.services.notebooks.getRenderSnapshot(
				project.id,
				notebook.meta.id,
			);
			if (!snapshot) throw HostProblemError.notFound('Saved render not found');
			return {
				...snapshot,
				notebook: {
					id,
					project_id: project.id,
					name: notebook.meta.title,
					updated_at: notebook.meta.updated_at,
				},
			};
		},
	});
}
