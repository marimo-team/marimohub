import { z } from 'zod';
import {
	MAX_AUTH_GROUPS,
	MAX_AUTH_GROUPS_JSON_BYTES,
	isAuthGroupId,
	normalizeAuthGroups,
	AUTH_ENTITLEMENTS,
} from './ports/auth';
import { AUTHORIZATION_ACTIONS, TokenGrantSchema } from './tokenGrants';
import { MemberGroupSchema, withMemberIdentityRules } from './schema';
import { SECURITY_LABEL_TOKEN } from './securityLabels';
import { SubjectSecurityContextSchema } from './ports/subjectContext';
import { SESSION_MODES, ROLES } from './constants';

export const MAX_POLICY_CASES = 25;
export function policySuiteSchemas(
	named: <T extends z.ZodType>(schema: T, name: string) => T = (schema) => schema,
) {
	const EntitlementSchema = z.enum(AUTH_ENTITLEMENTS);
	const GroupsSchema = z
		.array(z.string().refine(isAuthGroupId))
		.refine((groups) => normalizeAuthGroups(groups).ok, {
			message: `Groups must normalize to at most ${MAX_AUTH_GROUPS} IDs and ${MAX_AUTH_GROUPS_JSON_BYTES} UTF-8 JSON bytes.`,
		})
		.transform((groups) => {
			const normalized = normalizeAuthGroups(groups);
			return normalized.ok ? [...normalized.groups] : groups;
		});
	const AuthorizationActionSchema = z.enum(AUTHORIZATION_ACTIONS);
	const SecurityLabelsSchema = z.strictObject({
		classification: z.string().regex(SECURITY_LABEL_TOKEN),
		compartments: z.array(z.string().regex(SECURITY_LABEL_TOKEN)).max(64),
	});

	const ExpectedLoginSchema = named(
		z.discriminatedUnion('outcome', [
			z.strictObject({
				outcome: z.literal('allow'),
				entitlements: z.array(EntitlementSchema).optional(),
				groups: GroupsSchema.optional(),
			}),
			z.strictObject({ outcome: z.literal('deny') }),
		]),
		'PolicyLoginExpectationV1',
	);

	const LoginStageSchema = named(
		z.strictObject({
			identity: z.strictObject({ id: z.string().min(1), email: z.string().min(3).max(320) }),
			id_token_claims: z.record(z.string(), z.unknown()),
			user_info_claims: z.record(z.string(), z.unknown()).optional(),
			expected: ExpectedLoginSchema,
		}),
		'PolicyLoginStageV1',
	);

	const SyntheticMemberSchema = withMemberIdentityRules(
		z.strictObject({
			user_id: z.string().min(1).optional(),
			group: MemberGroupSchema.optional(),
			email: z.string().min(3).max(320).optional(),
			role: z.enum(ROLES),
		}),
	);

	const SyntheticProjectSchema = z.strictObject({
		owner: z.string().min(1),
		members: z.array(SyntheticMemberSchema).max(500),
		status: z.enum(['active', 'deleted']).default('active'),
		security_labels: SecurityLabelsSchema.optional(),
	});

	const AnalysisResourceSchema = named(
		z
			.strictObject({
				source: z.enum(['stored', 'synthetic']),
				kind: z.enum(['deployment', 'project', 'session', 'session-start']),
				app_only: z
					.boolean()
					.optional()
					.describe(
						'Whether the subject has only app-user access. Valid only for deployment resources. When omitted, project creation requires project-creator or super-admin standing.',
					),
				project_id: z.string().optional(),
				notebook_id: z.string().optional(),
				session_id: z.string().optional(),
				project: SyntheticProjectSchema.optional(),
				notebook_labels: SecurityLabelsSchema.optional(),
				session: z
					.strictObject({
						mode: z.enum(SESSION_MODES).optional(),
						ephemeral: z.boolean().optional(),
						restricted_viewer_credentials: z.boolean().optional(),
						user_id: z.string().min(1),
						editor_sandbox_sharing: z.enum(['shared', 'exclusive']).optional(),
					})
					.optional(),
				mode: z.enum(SESSION_MODES).optional(),
			})
			.refine((resource) => resource.app_only === undefined || resource.kind === 'deployment', {
				message: 'app_only is only valid for deployment resources.',
				path: ['app_only'],
			}),
		'PolicyAuthorizationResourceV1',
	);

	const AnalysisContextSchema = named(
		z.discriminatedUnion('mode', [
			z.strictObject({ mode: z.literal('live-self') }),
			z.strictObject({
				mode: z.literal('synthetic'),
				value: SubjectSecurityContextSchema.nullable(),
			}),
		]),
		'PolicyAuthorizationContextV1',
	);

	const AuthorizationStageSchema = named(
		z.strictObject({
			subject: z.strictObject({
				id: z.string().min(1),
				email: z.string().min(3).max(320),
				entitlement_source: z.enum(['explicit', 'login']),
				entitlements: z.array(EntitlementSchema).optional(),
				groups: GroupsSchema.optional(),
				grant: TokenGrantSchema.optional(),
			}),
			action: AuthorizationActionSchema,
			resource: AnalysisResourceSchema,
			context: AnalysisContextSchema,
			expected: z.strictObject({
				allowed: z.boolean(),
				denial_category: z
					.enum([
						'lifecycle',
						'visibility',
						'role',
						'session',
						'standing',
						'constraint',
						'credential-resource',
						'credential-action',
					])
					.optional(),
			}),
		}),
		'PolicyAuthorizationStageV1',
	);

	const PolicyCaseBaseShape = {
		id: z.string().min(1).max(128),
		name: z.string().min(1).max(200),
	};

	const PolicyCaseSchema = named(
		z.union([
			z.strictObject({
				...PolicyCaseBaseShape,
				login: LoginStageSchema,
				authorization: AuthorizationStageSchema.optional(),
			}),
			z.strictObject({
				...PolicyCaseBaseShape,
				login: LoginStageSchema.optional(),
				authorization: AuthorizationStageSchema,
			}),
		]),
		'PolicyCaseV1',
	);

	const PolicySuiteV1Schema = named(
		z.strictObject({
			schema_version: z.literal(1),
			name: z.string().min(1).max(200).optional(),
			cases: z.array(PolicyCaseSchema).min(1).max(MAX_POLICY_CASES),
		}),
		'PolicySuiteV1',
	);

	return {
		EntitlementSchema,
		AuthorizationActionSchema,
		PolicyCaseSchema,
		PolicySuiteV1Schema,
		SyntheticProjectSchema,
		GroupsSchema,
	};
}
