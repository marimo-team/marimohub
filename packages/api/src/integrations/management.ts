import { z } from '@hono/zod-openapi';
import { IntegrationId, NotFoundError, ValidationError } from '@marimo-hub/core';
import type { IntegrationDetail, OrgIntegrationsService } from '@marimo-hub/core';
import type { ApiDeps } from '../context';

export const IntegrationIdSchema = z.string().regex(IntegrationId.regex).refine(IntegrationId.is);

export const AgentSkillsSchema = z
	.array(
		z.object({
			name: z.string(),
			content: z.string(),
			files: z.array(z.object({ path: z.string(), base64: z.string() })).optional(),
		}),
	)
	.optional();

export function requireOrgIntegrations(deps: ApiDeps): OrgIntegrationsService {
	if (!deps.orgIntegrations) {
		throw new NotFoundError('Integrations are not enabled on this deployment');
	}
	return deps.orgIntegrations;
}

export async function checkDeploymentSkillNames(
	deps: ApiDeps,
	config: Record<string, unknown> | undefined,
	load: () => Pick<IntegrationDetail, 'kind'> | Promise<IntegrationDetail>,
) {
	const deployed = deps.deploymentSkills;
	if (!deployed || deployed.length === 0 || !config?.skills) return;
	const skills = AgentSkillsSchema.safeParse(config.skills);
	const conflict = skills.data?.find(({ name }) => deployed.some((skill) => skill.name === name));
	// Custom integrations may also have a skills field. Only read the kind on a name match.
	if (conflict && (await load()).kind === 'agent_context') {
		throw new ValidationError(
			`The deployment already provides skill “${conflict.name}”. Use a different skill name.`,
		);
	}
}
