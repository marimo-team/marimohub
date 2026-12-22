import { createRoute, z } from '@hono/zod-openapi';
import {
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
import { requireIntegrations } from '../integrations/browse';
import {
	assertProjectRole,
	authorizationService,
	commonErrors,
	createApp,
	errorResponses,
	jsonBody,
	jsonContent,
	ProjectIdParam,
} from '../shared';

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
	const managerRequest = (kind: string) =>
		`Please add a ${kind} connection to project ${pid} in Project settings → Integrations. Enter credentials only in the authenticated form.`;
	return {
		async start({ kind, destination }: z.infer<typeof startBody>) {
			if (!setupKinds(integrations).includes(kind))
				throw new ValidationError('Choose a supported data connection.');
			if (!canOpenForm)
				return { status: 'manager_required' as const, manager_request: managerRequest(kind) };
			if (destination === 'data') return { status: 'direct' as const };
			return service.start(kind, destination);
		},
		async get(id: string) {
			const request = await service.get(id, async (candidate) => {
				try {
					await integrations.get(pid, candidate);
					return true;
				} catch (error) {
					if (error instanceof NotFoundError) return false;
					throw error;
				}
			});
			if (!canOpenForm && (request.status === 'pending' || request.status === 'unconfirmed'))
				return { ...request, manager_request: managerRequest(request.kind) };
			return request;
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
		summary: 'Start a private handoff or get connection setup instructions',
		request: {
			params: ProjectIdParam,
			body: jsonBody(startBody),
		},
		responses: {
			200: jsonContent(
				z.object({
					success: z.literal(true),
					data: z.union([
						z.object({ status: z.literal('manager_required'), manager_request: z.string() }),
						z.object({ status: z.literal('direct') }),
					]),
				}),
				'Copy a manager request or open the editor directly in Data',
			),
			201: jsonContent(response, 'Private chat or MCP setup request'),
			...errors,
		},
	}),
	async (c) => {
		const access = await setupAccess(c.get('deps'), c.get('user'), c.req.valid('param').pid);
		const data = await access.start(c.req.valid('json'));
		c.header('Cache-Control', 'no-store');
		return 'request_id' in data
			? c.json({ success: true as const, data }, 201)
			: c.json({ success: true as const, data }, 200);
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

export default app;
