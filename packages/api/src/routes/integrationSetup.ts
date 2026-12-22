import { createRoute, z } from '@hono/zod-openapi';
import {
	ForbiddenError,
	NotFoundError,
	IntegrationSetupService,
	IntegrationSetupRequestSchema,
	ValidationError,
} from '@marimo-hub/core';
import type {
	AuthenticatedPrincipal,
	ProjectId,
	ProjectIntegrationsService,
} from '@marimo-hub/core';
import type { ApiDeps } from '../context';
import { withRequestMemo } from '../requestMemo';
import { requireIntegrations } from '../integrations/browse';
import {
	assertProjectRole,
	authorizationService,
	commonErrors,
	delegatedPrincipalFailure,
	createApp,
	errorResponses,
	jsonBody,
	jsonContent,
	ProjectIdParam,
} from '../shared';
import { CreateIntegrationBody, createProjectIntegration } from './integrations';

const path = '/projects/{pid}/integration-setup';
const startBody = IntegrationSetupRequestSchema.pick({ kind: true, destination: true }).strict();
const params = ProjectIdParam.extend({
	request_id: z.uuid().openapi({
		param: { name: 'request_id', in: 'path' },
	}),
});
const response = z.object({
	success: z.literal(true),
	data: z
		.object({ ...IntegrationSetupRequestSchema.shape, manager_request: z.string().optional() })
		.openapi('IntegrationSetup'),
});
const errors = { ...commonErrors(), ...errorResponses(400, 403, 404, 409, 422, 429) };

export function setupKinds(integrations: ProjectIntegrationsService) {
	return integrations
		.listKinds()
		.filter(
			({ data_support }) =>
				data_support.notebook || data_support.tables || data_support.objects || data_support.sql,
		)
		.map((item) => item.kind);
}

export async function setupAccess(deps: ApiDeps, user: AuthenticatedPrincipal, pid: ProjectId) {
	const integrations = requireIntegrations(deps);
	const project = await assertProjectRole(
		deps.services.projects,
		pid,
		user,
		'integration.read',
		deps,
	);
	const decision = await authorizationService(deps).authorize(user, 'integration.manage', {
		kind: 'project',
		project,
	});
	// A scoped token can hand a manager off to the browser. Save checks its own credential.
	const canOpenForm = decision.allowed || decision.category === 'credential-action';
	const service = new IntegrationSetupService(deps.bucket, pid, user.id);
	function present(request: Awaited<ReturnType<typeof service.get>>) {
		if (canOpenForm || request.status === 'completed' || request.status === 'saving')
			return request;
		return {
			...request,
			manager_request: `Please add a ${request.kind} connection to project ${pid} in Project settings → Integrations. Enter credentials only in the authenticated form.`,
		};
	}
	return {
		async start({ kind, destination }: z.infer<typeof startBody>) {
			if (!setupKinds(integrations).includes(kind))
				throw new ValidationError('Choose a supported data connection.');
			return present(await service.start(kind, destination));
		},
		async get(id: string) {
			return present(
				await service.get(id, async (candidate) => {
					try {
						await integrations.get(pid, candidate);
						return true;
					} catch (error) {
						if (error instanceof NotFoundError) return false;
						throw error;
					}
				}),
			);
		},
	};
}

const app = createApp();
app.openapi(
	createRoute({
		method: 'post',
		path,
		tags: ['Integration setup'],
		operationId: 'integration-setup.start',
		summary: 'Start a private connection setup request',
		request: {
			params: ProjectIdParam,
			body: jsonBody(startBody),
		},
		responses: { 201: jsonContent(response, 'Setup request'), ...errors },
	}),
	async (c) => {
		const access = await setupAccess(c.get('deps'), c.get('user'), c.req.valid('param').pid);
		return c.json({ success: true as const, data: await access.start(c.req.valid('json')) }, 201);
	},
);

app.openapi(
	createRoute({
		method: 'get',
		path: `${path}/{request_id}`,
		tags: ['Integration setup'],
		operationId: 'integration-setup.get',
		summary: 'Read private connection setup status',
		request: { params },
		responses: { 200: jsonContent(response, 'Setup status'), ...errors },
	}),
	async (c) => {
		const { pid, request_id } = c.req.valid('param');
		const access = await setupAccess(c.get('deps'), c.get('user'), pid);
		c.header('Cache-Control', 'no-store');
		return c.json({ success: true as const, data: await access.get(request_id) }, 200);
	},
);

app.openapi(
	createRoute({
		method: 'post',
		path: `${path}/{request_id}/save`,
		tags: ['Integration setup'],
		operationId: 'integration-setup.save',
		summary: 'Submit a connection once (manager only)',
		request: { params, body: jsonBody(CreateIntegrationBody.pick({ name: true, config: true })) },
		responses: { 201: jsonContent(response, 'Connection saved'), ...errors },
	}),
	async (c) => {
		const { pid, request_id } = c.req.valid('param');
		const deps = c.get('deps');
		const user = c.get('user');
		requireIntegrations(deps);
		const authorize = (scope: ApiDeps) =>
			assertProjectRole(scope.services.projects, pid, user, 'integration.manage', scope);
		await authorize(deps);
		const service = new IntegrationSetupService(deps.bucket, pid, user.id);
		const data = await service.save(request_id, async (kind, markPublishing) => {
			const detail = await createProjectIntegration(
				c,
				pid,
				{ ...c.req.valid('json'), kind },
				async (candidate) => {
					await markPublishing(candidate);
					await authorize(withRequestMemo(deps));
					if (await delegatedPrincipalFailure(deps, user)) throw new ForbiddenError();
				},
			);
			return detail.id;
		});
		return c.json({ success: true as const, data }, 201);
	},
);

export default app;
