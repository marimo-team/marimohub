import { z } from '@hono/zod-openapi';
import { isDataKind, isPersonalOAuthCredential, roleAtLeast } from '@marimo-hub/core';
import type {
	AuthenticatedPrincipal,
	AuthorizationDecision,
	BrowseCapabilityResult,
	IntegrationEntry,
	KindDescriptor,
	Project,
	ProjectIntegrationsService,
} from '@marimo-hub/core';
import type { ApiDeps } from '../context';
import { personalOAuthForEditor } from '../personalOAuth';
import { authorizationService } from '../shared';

const actions = {
	unsupported: 'choose_another_connection',
	shadowed: 'use_project_connection',
	disabled: 'enable_connection',
	permission_denied: 'request_access',
	credential_scope: 'request_scope',
	browser_off: 'enable_browser',
	metadata_only: 'enable_full_mode',
	sql_off: 'enable_sql',
	missing_adapter: 'install_adapter',
	missing_preview_runtime: 'enable_preview_runtime',
	preview_runtime_unavailable: 'retry',
	personal_sign_in_unapproved: 'approve_provider',
	interactive_login_required: 'sign_in',
	invalid_connection: 'edit_connection',
	connection_restricted: 'review_connection',
	personal_sign_in: 'open_exclusive_editor',
	personal_sign_in_off: 'enable_personal_sign_in',
} as const;
type Reason = keyof typeof actions;

const OperationSchema = z
	.discriminatedUnion('status', [
		z.object({ status: z.literal('available') }),
		z.object({
			status: z.literal('check_required'),
			next_action: z.enum(['check_connection', 'open_editor']),
		}),
		z.object({
			status: z.literal('unavailable'),
			reason: z.enum(Object.keys(actions)),
			next_action: z.enum(Object.values(actions)),
		}),
	])
	.openapi('IntegrationOperation');

export const IntegrationCapabilitiesSchema = z
	.object({
		notebook: OperationSchema,
		tables: OperationSchema,
		table_preview: OperationSchema,
		objects: OperationSchema,
		object_preview: OperationSchema,
		object_download: OperationSchema,
		object_write: OperationSchema,
		sql: OperationSchema,
	})
	.describe(
		'Advisory operation status. Check a single connection for auth-dependent operations. Every use rechecks authorization.',
	)
	.openapi('IntegrationCapabilities');

type Operation = z.infer<typeof OperationSchema>;
const available = { status: 'available' } as const;
const check = { status: 'check_required', next_action: 'check_connection' } as const;
const openEditor = { status: 'check_required', next_action: 'open_editor' } as const;
function unavailable(reason: Reason): Operation {
	return { status: 'unavailable', reason, next_action: actions[reason] };
}

export function capabilityAction(deps: ApiDeps, user: AuthenticatedPrincipal) {
	const auth = authorizationService(deps);
	return !auth.credentialAllowsAction(user, 'integration.use') &&
		auth.credentialAllowsAction(user, 'integration.manage')
		? 'integration.manage'
		: 'integration.use';
}

function denial(decision: AuthorizationDecision): Reason | undefined {
	if (decision.allowed) return;
	return decision.category === 'credential-action' ? 'credential_scope' : 'permission_denied';
}

// Lists must stay provider-free. Only a single-connection check supplies a live verdict.
export async function integrationCapabilities(
	deps: ApiDeps,
	project: Project,
	user: AuthenticatedPrincipal,
	integrations: ProjectIntegrationsService,
) {
	const kinds = new Map(integrations.listKinds().map((kind) => [kind.kind, kind]));
	const auth = authorizationService(deps);
	const permission = async (
		action: 'integration.use' | 'integration.manage' | 'integration.write',
	) => denial(await auth.authorize(user, action, { kind: 'project', project }));
	const [use, manage, write, session] = await Promise.all([
		permission('integration.use'),
		permission('integration.manage'),
		permission('integration.write'),
		auth.authorize(user, 'session.start', { kind: 'session-start', project, mode: 'edit' }),
	]);
	// Ephemeral viewer sessions pass session.start but receive no integration credentials.
	const sessionBlock =
		denial(session) ?? (roleAtLeast(session.role, 'editor') ? undefined : 'permission_denied');
	function personalSignInReason(live: BrowseCapabilityResult): Reason {
		if (sessionBlock) return sessionBlock;
		if (!isPersonalOAuthCredential(user.credential.kind)) return 'interactive_login_required';
		const sandbox = deps.sandbox;
		const profiles = personalOAuthForEditor(
			sandbox.personalOAuth,
			{
				mode: 'edit',
				editor_sandbox_sharing: deps.policy.editorSandboxSharing ?? 'shared',
				restricted_viewer_credentials: false,
			},
			session.role,
			user.credential.kind,
			sandbox.exposure?.mode ?? 'subdomain',
			sandbox.auth === 'on',
			sandbox.surfaces,
		);
		if (!profiles) return 'personal_sign_in_off';
		return live.personal_oauth_approved ? 'personal_sign_in' : 'personal_sign_in_unapproved';
	}
	const browser = deps.dataBrowser;
	const off = !browser ? 'browser_off' : undefined;
	const metadata = browser && !browser.preview ? 'metadata_only' : undefined;

	return (
		target: Pick<IntegrationEntry, 'kind' | 'enabled' | 'shadowed'> | BrowseCapabilityResult,
	): z.infer<typeof IntegrationCapabilitiesSchema> | undefined => {
		const live = 'integration_kind' in target ? target : undefined;
		const kind = kinds.get('kind' in target ? target.kind : target.integration_kind);
		if (!kind || !isDataKind(kind)) return;
		const support = kind.data_support;
		const blocked = connectionBlock(target);
		const restricted = live?.surfaces.personal_sign_in
			? personalSignInReason(live)
			: 'connection_restricted';

		function operation(
			supported: boolean,
			denied: Reason | undefined,
			ready: boolean | undefined,
			deferred: Operation = check,
		): Operation {
			if (!supported) return unavailable('unsupported');
			if (blocked) return unavailable(blocked);
			if (denied) return unavailable(denied);
			if (ready === undefined) return deferred;
			if (ready) return available;
			return unavailable(restricted);
		}

		const canCheckAuth = browser && !use;
		const notebookCheck = support.personal_sign_in && (!live || !canCheckAuth);
		const notebook = operation(
			support.notebook,
			sessionBlock,
			notebookCheck ? undefined : !live?.surfaces.personal_sign_in,
			canCheckAuth ? check : openEditor,
		);
		const tableBlock = use ?? off ?? missingSurface(kind, 'tables');
		const objectBlock =
			use ?? off ?? (!browser?.objectBrowser ? 'missing_adapter' : missingSurface(kind, 'objects'));
		const objects = live?.surfaces.objects;
		function objectOperation(flag?: 'preview' | 'download' | 'write') {
			const denied =
				flag === 'write'
					? (write ?? (!integrations.putObject ? 'missing_adapter' : undefined))
					: flag && metadata;
			const ready = live && !!objects?.available && (!flag || !!objects[flag]);
			return operation(support.objects, objectBlock ?? denied, ready);
		}
		const sqlBlock = !browser?.query
			? (metadata ?? 'sql_off')
			: !kind.supports_sql
				? 'missing_adapter'
				: undefined;

		return {
			notebook,
			tables: operation(support.tables, tableBlock, live?.metadata),
			table_preview: operation(
				support.table_preview,
				tableBlock ?? metadata ?? live?.preview_blocked,
				live && live.metadata && live.hub_preview,
			),
			objects: objectOperation(),
			object_preview: objectOperation('preview'),
			object_download: objectOperation('download'),
			object_write: objectOperation('write'),
			sql: operation(
				support.sql,
				manage ?? off ?? sqlBlock,
				live && !!live.surfaces.query?.available,
			),
		};
	};
}

function connectionBlock(
	target: Pick<IntegrationEntry, 'enabled' | 'shadowed'> | BrowseCapabilityResult,
) {
	if ('integration_kind' in target) return target.blocked;
	if (target.shadowed) return 'shadowed';
	if (!target.enabled) return 'disabled';
}

function missingSurface(kind: KindDescriptor, surface: 'objects' | 'tables') {
	return kind.browse_surfaces.includes(surface) ? undefined : 'missing_adapter';
}
