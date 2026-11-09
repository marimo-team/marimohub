import { HostNotebookId } from '@marimo-hub/core';
import { createRenderHostApp, HostProblemError } from '@marimo-hub/host-protocol';
import type { ApiDeps } from '../context';
import { principalAuthorizationFailure, rejectsMcpOnlyCredential } from '../shared';
import { loadHostNotebook } from './catalog';
import { hubErrorStatus } from './platform';

export const RENDER_PREFIX = '/api/render/v1';

export function createRenderApp(deps: ApiDeps) {
	async function authorize(request: Request, id: string) {
		if (!deps.sandbox.captureRenders || deps.sandbox.exposure?.mode !== 'proxy')
			throw HostProblemError.notFound('Fast renders are disabled');
		const user = await deps.authenticator.authenticate(request);
		if (!user || rejectsMcpOnlyCredential(user))
			throw HostProblemError.unauthorized('Authentication required');
		const failure = await principalAuthorizationFailure(deps, user);
		if (failure === 'expired') throw HostProblemError.unauthorized('Authorization has expired');
		if (failure === 'suspended') throw HostProblemError.forbidden('User account is suspended');
		let parsed;
		try {
			parsed = HostNotebookId.parse(id);
		} catch {
			throw HostProblemError.notFound('Notebook not found');
		}
		if (parsed.sessionId) throw HostProblemError.notFound('Saved render not found');
		const { project, notebook } = await loadHostNotebook(deps, user, id);
		return { project, notebook };
	}
	return createRenderHostApp({
		errorStatus: hubErrorStatus,
		async describe(request, id) {
			const { project, notebook } = await authorize(request, id);
			const snapshot = await deps.services.notebooks.describeRenderSnapshot(
				project.id,
				notebook.meta.id,
			);
			if (!snapshot) throw HostProblemError.notFound('Saved render not found');
			return {
				versionId: snapshot.versionId,
				capturedAt: snapshot.descriptor.captured_at,
				marimoVersion: snapshot.descriptor.marimo_version,
			};
		},
		async load(request, id) {
			const { project, notebook } = await authorize(request, id);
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
