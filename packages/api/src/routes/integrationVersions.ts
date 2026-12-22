import {
	IntegrationIdSchema,
	checkDeploymentSkillNames,
	requireOrgIntegrations,
} from '../integrations/management';
import { utcTimestamp } from '@marimo-hub/core/string-formats';
import { createRoute, z } from '@hono/zod-openapi';
import { BadRequestError } from '@marimo-hub/core';
import type { ProjectId } from '@marimo-hub/core';
import type { Context } from 'hono';
import {
	assertDeploymentAction,
	assertProjectRole,
	commonErrors,
	createApp,
	errorResponses,
	etagFor,
	EtagResponseHeader,
	ifMatchToken,
	jsonBody,
	jsonContent,
	ProjectIdParam,
	RequiredIfMatchHeader,
} from '../shared';
import type { HonoEnv } from '../shared';
import { appendAudit } from '../log';
import { withRequestMemo } from '../requestMemo';
import { requireIntegrations } from '../integrations/browse';

const params = z.object({
	iid: IntegrationIdSchema,
	version: z.coerce.number().int().positive(),
});
const projectParams = ProjectIdParam.extend(params.shape);
const comparison = z
	.object({
		etag: z
			.string()
			.describe('Pass this quoted comparison ETag unchanged as If-Match or --if-match.'),
		current_version: z.number().int().positive(),
		updated_at: utcTimestamp(),
		requires_manual_auth: z.boolean(),
		requires_skill_edit: z
			.boolean()
			.describe('Add or rename skills in settings before restoring this revision.'),
		current: z.record(z.string(), z.unknown()),
		selected: z.record(z.string(), z.unknown()),
		credentials: z.array(
			z.object({
				path: z.string(),
				can_keep: z.boolean(),
				can_clear: z.boolean(),
				remove_only: z.boolean(),
			}),
		),
	})
	.openapi('IntegrationComparison');
const replacement = z.strictObject({
	value: z.union([
		z.string().min(1),
		z.strictObject({
			$secret: z.strictObject({
				kind: z.literal('reference'),
				backend: z.string().min(1),
				locator: z.string().min(1),
			}),
		}),
	]),
});
const restore = z.strictObject({
	credentials: z.record(z.string(), z.union([z.enum(['keep', 'clear']), replacement])),
});
const compareOptions = {
	method: 'get' as const,
	tags: ['Integrations'],
	summary: 'Compare non-secret settings against the current revision',
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: comparison }),
			'Redacted comparison',
			EtagResponseHeader,
		),
		...commonErrors(),
		...errorResponses(403, 404),
	},
};
const restoreOptions = {
	method: 'post' as const,
	'x-cli-destructive': true,
	tags: ['Integrations'],
	summary: 'Restore settings as a new revision with explicit credential choices',
	description:
		'Pass the ETag from the selected comparison in If-Match. Supply an action for every credential path. Only keep or clear when the comparison allows it.',
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: z.object({ current_version: z.number().int().positive() }),
			}),
			'New revision',
			EtagResponseHeader,
		),
		...commonErrors(),
		...errorResponses(400, 403, 404, 412),
	},
};
const projectPath = '/projects/{pid}/integrations/{iid}/versions/{version}';
const orgPath = '/org/integrations/{iid}/versions/{version}';

type Target = z.infer<typeof params> & { pid?: ProjectId };

async function owner(c: Context<HonoEnv>, { pid, iid, version }: Target) {
	const deps = c.get('deps');
	const user = c.get('user');
	const authorize = async (access: typeof deps) => {
		if (pid)
			await assertProjectRole(access.services.projects, pid, user, 'integration.manage', access);
		else
			await assertDeploymentAction(
				user,
				'org-integration.manage',
				access,
				'Requires org-integration.manage',
			);
	};
	await authorize(deps);
	const recheck = () => authorize(withRequestMemo(deps));
	const publication = { beforePublish: recheck };
	if (pid) {
		const store = requireIntegrations(deps);
		return {
			recheck,
			compare: () => store.compareVersion(pid, iid, version),
			get: () => store.get(pid, iid),
			restore: (body: z.infer<typeof restore>, expected: string) =>
				store.restoreVersion(pid, iid, version, body.credentials, user.id, expected, publication),
		};
	}
	const store = requireOrgIntegrations(deps);
	return {
		recheck,
		compare: () => store.compareVersion(iid, version),
		get: () => store.get(iid),
		restore: (body: z.infer<typeof restore>, expected: string) =>
			store.restoreVersion(iid, version, body.credentials, user.id, expected, publication),
	};
}

async function compare(c: Context<HonoEnv>, target: Target) {
	const store = await owner(c, target);
	const result = await store.compare();
	await store.recheck();
	const data = { ...result, etag: etagFor(result.etag) };
	c.header('ETag', data.etag);
	c.header('Cache-Control', 'no-store');
	return c.json({ success: true as const, data }, 200);
}

const app = createApp();
async function publish(c: Context<HonoEnv>, target: Target, body: z.infer<typeof restore>) {
	const deps = c.get('deps');
	const store = await owner(c, target);
	const etag = ifMatchToken(c);
	if (!etag) throw new BadRequestError('Restore requires a specific If-Match value.');
	if (deps.deploymentSkills?.length)
		await checkDeploymentSkillNames(deps, (await store.compare()).selected, store.get);
	const detail = await store.restore(body, etag);
	const actor = c.get('user').id;
	c.header('ETag', etagFor(detail.updated_at));
	await appendAudit(
		deps,
		{ requestId: c.get('requestId'), method: c.req.method, path: c.req.path, userId: actor },
		'integration.restore',
		() =>
			deps.services.events.append({
				event: 'integration.restore',
				actor,
				...(target.pid ? { project_id: target.pid } : {}),
				integration_scope: detail.scope,
				integration_id: detail.id,
				integration_kind: detail.kind,
				integration_name: detail.name,
				restored_from_version: target.version,
				current_version: detail.current_version,
			}),
	);
	return c.json({ success: true as const, data: { current_version: detail.current_version } }, 200);
}

app.openapi(
	createRoute({
		...compareOptions,
		path: projectPath,
		operationId: 'integrations.project.compare',
		request: { params: projectParams },
	}),
	(c) => compare(c, c.req.valid('param')),
);
app.openapi(
	createRoute({
		...compareOptions,
		path: orgPath,
		operationId: 'integrations.org.compare',
		request: { params },
	}),
	(c) => compare(c, c.req.valid('param')),
);
app.openapi(
	createRoute({
		...restoreOptions,
		path: `${projectPath}/restore`,
		operationId: 'integrations.project.restore',
		request: { params: projectParams, headers: RequiredIfMatchHeader, body: jsonBody(restore) },
	}),
	(c) => publish(c, c.req.valid('param'), c.req.valid('json')),
);
app.openapi(
	createRoute({
		...restoreOptions,
		path: `${orgPath}/restore`,
		operationId: 'integrations.org.restore',
		request: {
			params,
			headers: RequiredIfMatchHeader,
			body: jsonBody(restore.extend({ confirm_impact: z.literal(true) })),
		},
	}),
	(c) => publish(c, c.req.valid('param'), c.req.valid('json')),
);
export default app;
