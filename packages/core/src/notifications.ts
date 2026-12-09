import { z } from 'zod';
import { SupportDiagnosticsSchema, SupportRequestSchema } from './support';
import type { SupportDiagnostics } from './support';
import { ASSIGNABLE_ROLES, ROLES } from './constants';
import type {
	AlertDestinationId,
	JobId,
	NotebookId,
	ProjectId,
	RunId,
	SessionId,
	UserId,
} from './ids';
import type { AuthUser } from './ports/auth';
import {
	AlertDestinationIdSchema,
	EmailAddressSchema,
	JobIdSchema,
	MemberGroupSchema,
	NotebookIdSchema,
	ProjectDefaultRoleSchema,
	ProjectIdSchema,
	RUN_STATUSES,
	RUN_TRIGGERS,
	RunIdSchema,
	SessionIdSchema,
	UserIdSchema,
	withMemberIdentityRules,
} from './schema';
import type {
	Identity,
	JobDefinition,
	JobRun,
	Project,
	ProjectDefaultRole,
	ProjectMember,
} from './schema';
import { joinUrlPath } from './url';

export const NotificationRecipientSchema = z.object({
	userId: UserIdSchema.optional(),
	email: EmailAddressSchema,
	name: z.string().min(1).optional(),
});

export type NotificationRecipient = z.infer<typeof NotificationRecipientSchema>;

export const NotificationAudienceSchema = z.enum(['personal', 'broadcast']);
export type NotificationAudience = z.infer<typeof NotificationAudienceSchema>;

const ProjectAlertDataSchema = z.object({
	project_id: ProjectIdSchema,
	project_name: z.string().min(1),
});

const NotebookAlertDataSchema = ProjectAlertDataSchema.extend({
	notebook_id: NotebookIdSchema,
	notebook_title: z.string().min(1),
});

const MemberInvitedDataSchema = ProjectAlertDataSchema.extend({
	role: z.enum(ROLES),
	member_email: EmailAddressSchema,
	actor_user_id: UserIdSchema,
});

const MemberAddedDataSchema = ProjectAlertDataSchema.extend({
	role: z.enum(ROLES),
	member_user_id: UserIdSchema,
	actor_user_id: UserIdSchema,
});

const MemberGroupAddedDataSchema = ProjectAlertDataSchema.extend({
	role: z.enum(ASSIGNABLE_ROLES),
	member_group: MemberGroupSchema,
	actor_user_id: UserIdSchema,
});

const SessionTakeoverDataSchema = NotebookAlertDataSchema.extend({
	takeover_id: z.string().min(1),
	actor_user_id: UserIdSchema,
	displaced_user_id: UserIdSchema,
});

const MemberAlertDataSchema = ProjectAlertDataSchema.extend({
	member_user_id: UserIdSchema.nullable(),
	member_email: EmailAddressSchema.nullable(),
	member_group: MemberGroupSchema.nullable(),
	actor_user_id: UserIdSchema,
});

function memberAlertIdentity(data: z.output<typeof MemberAlertDataSchema>, role: string) {
	return {
		user_id: data.member_user_id,
		email: data.member_email,
		group: data.member_group,
		role,
	};
}

const MEMBER_ALERT_IDENTITIES = 'member_user_id, member_email, or member_group';

const MemberRoleChangedDataSchema = withMemberIdentityRules(
	MemberAlertDataSchema.extend({
		old_role: z.enum(ROLES),
		new_role: z.enum(ROLES),
	}),
	{
		select: (data) => memberAlertIdentity(data, data.new_role),
		identities: MEMBER_ALERT_IDENTITIES,
	},
);

const MemberRemovedDataSchema = withMemberIdentityRules(
	MemberAlertDataSchema.extend({
		role: z.enum(ROLES),
	}),
	{
		select: (data) => memberAlertIdentity(data, data.role),
		identities: MEMBER_ALERT_IDENTITIES,
	},
);

const ProjectDefaultAccessChangedDataSchema = ProjectAlertDataSchema.extend({
	old_default_role: ProjectDefaultRoleSchema,
	new_default_role: ProjectDefaultRoleSchema,
	actor_user_id: UserIdSchema,
});

const NotebookDeletedDataSchema = NotebookAlertDataSchema.extend({
	actor_user_id: UserIdSchema,
});

const ProjectDeletedDataSchema = ProjectAlertDataSchema.extend({
	actor_user_id: UserIdSchema,
});

const AppFailureDataSchema = NotebookAlertDataSchema.extend({
	session_id: SessionIdSchema,
	started_by_user_id: UserIdSchema,
	error_code: z.string().min(1),
});

const SyncFailedDataSchema = NotebookAlertDataSchema.extend({
	commit: z.string().min(1),
	error_code: z.string().min(1),
});

const JobRunDataSchema = NotebookAlertDataSchema.extend({
	job_id: JobIdSchema,
	job_name: z.string().min(1),
	run_id: RunIdSchema,
	status: z.enum(RUN_STATUSES),
	trigger: z.enum(RUN_TRIGGERS),
	attempt: z.number().int().min(1),
	error_code: z.string().min(1).nullable(),
	duration_seconds: z.number().int().nonnegative().nullable(),
});

const AlertTestDataSchema = ProjectAlertDataSchema.extend({
	destination_id: AlertDestinationIdSchema,
	actor_user_id: UserIdSchema,
	test_id: z.string().min(1),
});

interface NotificationContent<TData> {
	title: string;
	body: string;
	link?: string;
	recipients: NotificationRecipient[];
	context: Record<string, string>;
	data: TData;
	dedupeKey: string;
}

export interface MemberInvitedNotificationInput {
	project: Project;
	member: ProjectMember & { email: string };
	recipient: NotificationRecipient | null;
	actor: AuthUser;
	mutationId: string;
	baseUrl?: string;
}

export interface MemberAddedNotificationInput {
	project: Project;
	member: ProjectMember & { user_id: UserId };
	recipient: NotificationRecipient | null;
	actor: AuthUser;
	mutationId: string;
	baseUrl?: string;
}

export interface MemberGroupAddedNotificationInput {
	project: Project;
	member: ProjectMember & { group: string };
	/** Ignored: groups have no personal recipient. Accepted so member adds share one render path. */
	recipient?: NotificationRecipient | null;
	actor: AuthUser;
	mutationId: string;
	baseUrl?: string;
}

export interface ProjectDefaultAccessChangedNotificationInput {
	project: Project;
	oldDefaultRole: ProjectDefaultRole;
	newDefaultRole: ProjectDefaultRole;
	actor: AuthUser;
	mutationId: string;
	baseUrl?: string;
}

export interface SessionTakeoverNotificationInput {
	project: Project;
	notebookTitle: string;
	projectId: ProjectId;
	notebookId: NotebookId;
	takeoverId: string;
	displacedUserId: UserId;
	recipient: NotificationRecipient | null;
	actor: AuthUser;
	baseUrl?: string;
}

export interface MemberRoleChangedNotificationInput {
	project: Project;
	member: ProjectMember;
	oldRole: ProjectMember['role'];
	actor: AuthUser;
	mutationId: string;
	baseUrl?: string;
}

export interface MemberRemovedNotificationInput {
	project: Project;
	member: ProjectMember;
	actor: AuthUser;
	mutationId: string;
	baseUrl?: string;
}

export interface NotebookDeletedNotificationInput {
	project: Project;
	notebookId: NotebookId;
	notebookTitle: string;
	actor: AuthUser;
	mutationId: string;
	baseUrl?: string;
}

export interface ProjectDeletedNotificationInput {
	project: Project;
	actor: AuthUser;
	mutationId: string;
}

export interface AppFailureNotificationInput {
	project: Project;
	notebookId: NotebookId;
	notebookTitle: string;
	sessionId: SessionId;
	startedByUserId: UserId;
	errorCode: string;
	baseUrl?: string;
}

export interface SyncFailedNotificationInput {
	project: Project;
	notebookId: NotebookId;
	notebookTitle: string;
	commit: string;
	errorCode: string;
	baseUrl?: string;
}

export interface JobRunNotificationInput {
	project: Project;
	notebookId: NotebookId;
	notebookTitle: string;
	job: Pick<JobDefinition, 'id' | 'name'>;
	run: Pick<
		JobRun,
		'run_id' | 'status' | 'trigger' | 'attempt' | 'error' | 'started_at' | 'finished_at'
	>;
	baseUrl?: string;
}

export interface AlertTestNotificationInput {
	project: Project;
	destinationId: AlertDestinationId;
	actor: AuthUser;
	testId: string;
}

function hubLink(baseUrl: string | undefined, path: string): string | undefined {
	if (!baseUrl) return undefined;
	return joinUrlPath(baseUrl, path);
}

function optionalLink(link: string | undefined): { link?: string } {
	return link ? { link } : {};
}

function actorLabel(actor: AuthUser): string {
	return actor.name?.trim() || actor.email;
}

function recipientLabel(input: SessionTakeoverNotificationInput): string {
	return input.recipient?.name ?? input.recipient?.email ?? 'another editor';
}

function projectLink(projectId: ProjectId, baseUrl: string | undefined) {
	return hubLink(baseUrl, `/projects/${encodeURIComponent(projectId)}`);
}

function notebookLink(projectId: ProjectId, notebookId: NotebookId, baseUrl: string | undefined) {
	return hubLink(
		baseUrl,
		`/projects/${encodeURIComponent(projectId)}/notebooks/${encodeURIComponent(notebookId)}`,
	);
}

function memberLabel(member: ProjectMember): string {
	return member.group !== undefined
		? `group ${member.group}`
		: (member.email ?? member.user_id ?? 'project member');
}

function memberData(member: ProjectMember) {
	return {
		member_user_id: member.user_id ?? null,
		member_email: member.email ?? null,
		member_group: member.group ?? null,
	};
}

function projectData(project: Project, projectId: ProjectId = project.id) {
	return { project_id: projectId, project_name: project.name };
}

function notebookData(input: { project: Project; notebookId: NotebookId; notebookTitle: string }) {
	return {
		...projectData(input.project),
		notebook_id: input.notebookId,
		notebook_title: input.notebookTitle,
	};
}

function jobRunLink(
	projectId: ProjectId,
	notebookId: NotebookId,
	jobId: string,
	runId: string,
	baseUrl: string | undefined,
) {
	// The path joiner encodes `?`, so the query rides on the joined path.
	const page = hubLink(
		baseUrl,
		`/projects/${encodeURIComponent(projectId)}/notebooks/${encodeURIComponent(notebookId)}/jobs`,
	);
	return page
		? `${page}?job=${encodeURIComponent(jobId)}&run=${encodeURIComponent(runId)}`
		: undefined;
}

function runDurationSeconds(run: JobRunNotificationInput['run']): number | null {
	if (!run.started_at || !run.finished_at) return null;
	const ms = Date.parse(run.finished_at) - Date.parse(run.started_at);
	return Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 1000) : null;
}

function jobRunContent(
	input: JobRunNotificationInput,
	kind: 'job.run.failed' | 'job.run.succeeded',
	title: string,
	body: string,
): NotificationContent<z.infer<typeof JobRunDataSchema>> {
	return {
		title,
		body,
		...optionalLink(
			jobRunLink(input.project.id, input.notebookId, input.job.id, input.run.run_id, input.baseUrl),
		),
		recipients: [],
		context: {
			pid: input.project.id,
			nid: input.notebookId,
			job_id: input.job.id,
			run_id: input.run.run_id,
		},
		data: {
			...notebookData(input),
			job_id: input.job.id as JobId,
			job_name: input.job.name,
			run_id: input.run.run_id as RunId,
			status: input.run.status,
			trigger: input.run.trigger,
			attempt: input.run.attempt,
			error_code: input.run.error?.code ?? null,
			duration_seconds: runDurationSeconds(input.run),
		},
		dedupeKey: `${kind}:${input.run.run_id}:broadcast`,
	};
}

function appFailureContent(
	input: AppFailureNotificationInput,
	kind: 'app.start_failed' | 'app.unavailable',
	title: string,
	body: string,
): NotificationContent<z.infer<typeof AppFailureDataSchema>> {
	return {
		title,
		body,
		...optionalLink(notebookLink(input.project.id, input.notebookId, input.baseUrl)),
		recipients: [],
		context: { pid: input.project.id, nid: input.notebookId, sid: input.sessionId },
		data: {
			...notebookData(input),
			session_id: input.sessionId,
			started_by_user_id: input.startedByUserId,
			error_code: input.errorCode,
		},
		dedupeKey: `${kind}:${input.sessionId}:broadcast`,
	};
}

/** A Markdown fence longer than any backtick run in `text`, so the text cannot close it. */
function fence(text: string): string {
	let longest = 0;
	for (const [run] of text.matchAll(/`+/g)) longest = Math.max(longest, run.length);
	return '`'.repeat(Math.max(3, longest + 1));
}

export const NOTIFICATION_KIND_REGISTRY = {
	'support.request': {
		severity: 'info',
		dataSchema: SupportDiagnosticsSchema.extend({ message: SupportRequestSchema.shape.message }),
		render: {
			broadcast: (input: {
				diagnostics: SupportDiagnostics;
				message: string;
				requestId: string;
			}) => {
				const diagnostics = JSON.stringify(input.diagnostics, null, 2);
				const messageFence = fence(input.message);
				const diagnosticsFence = fence(diagnostics);
				return {
					title: `Support request from ${input.diagnostics.reporter.email}`,
					// Labeled sections and fenced blocks keep user text from passing as diagnostics.
					body: `Message:\n${messageFence}\n${input.message}\n${messageFence}\n\nDiagnostics:\n${diagnosticsFence}json\n${diagnostics}\n${diagnosticsFence}`,
					recipients: [],
					context: { reporter_id: input.diagnostics.reporter.id },
					data: { ...input.diagnostics, message: input.message },
					dedupeKey: `support.request:${input.requestId}:broadcast`,
				};
			},
		},
	},
	'member.invited': {
		severity: 'info',
		dataSchema: MemberInvitedDataSchema,
		render: {
			personal: (
				input: MemberInvitedNotificationInput,
			): NotificationContent<z.infer<typeof MemberInvitedDataSchema>> => ({
				title: `You were invited to ${input.project.name}`,
				body: `${actorLabel(input.actor)} invited you to ${input.project.name} as ${input.member.role}.`,
				...optionalLink(projectLink(input.project.id, input.baseUrl)),
				recipients: input.recipient ? [input.recipient] : [],
				context: { pid: input.project.id, role: input.member.role },
				data: {
					...projectData(input.project),
					role: input.member.role,
					member_email: input.member.email,
					actor_user_id: input.actor.id,
				},
				dedupeKey: `member.invited:${input.mutationId}:personal`,
			}),
			broadcast: (
				input: MemberInvitedNotificationInput,
			): NotificationContent<z.infer<typeof MemberInvitedDataSchema>> => ({
				title: `Member invited to ${input.project.name}`,
				body: `${actorLabel(input.actor)} invited ${input.member.email} to ${input.project.name} as ${input.member.role}.`,
				...optionalLink(projectLink(input.project.id, input.baseUrl)),
				recipients: [],
				context: { pid: input.project.id, role: input.member.role },
				data: {
					...projectData(input.project),
					role: input.member.role,
					member_email: input.member.email,
					actor_user_id: input.actor.id,
				},
				dedupeKey: `member.invited:${input.mutationId}:broadcast`,
			}),
		},
	},
	'member.added': {
		severity: 'info',
		dataSchema: MemberAddedDataSchema,
		render: {
			personal: (
				input: MemberAddedNotificationInput,
			): NotificationContent<z.infer<typeof MemberAddedDataSchema>> => ({
				title: `You were added to ${input.project.name}`,
				body: `${actorLabel(input.actor)} added you to ${input.project.name} as ${input.member.role}.`,
				...optionalLink(projectLink(input.project.id, input.baseUrl)),
				recipients: input.recipient ? [input.recipient] : [],
				context: { pid: input.project.id, role: input.member.role },
				data: {
					...projectData(input.project),
					role: input.member.role,
					member_user_id: input.member.user_id,
					actor_user_id: input.actor.id,
				},
				dedupeKey: `member.added:${input.mutationId}:personal`,
			}),
			broadcast: (
				input: MemberAddedNotificationInput,
			): NotificationContent<z.infer<typeof MemberAddedDataSchema>> => ({
				title: `Member added to ${input.project.name}`,
				body: `${actorLabel(input.actor)} added ${input.recipient?.name ?? input.recipient?.email ?? input.member.user_id} to ${input.project.name} as ${input.member.role}.`,
				...optionalLink(projectLink(input.project.id, input.baseUrl)),
				recipients: [],
				context: { pid: input.project.id, role: input.member.role },
				data: {
					...projectData(input.project),
					role: input.member.role,
					member_user_id: input.member.user_id,
					actor_user_id: input.actor.id,
				},
				dedupeKey: `member.added:${input.mutationId}:broadcast`,
			}),
		},
	},
	'member.group_added': {
		severity: 'info',
		dataSchema: MemberGroupAddedDataSchema,
		render: {
			broadcast: (input: MemberGroupAddedNotificationInput) => ({
				title: `Group added to ${input.project.name}`,
				body: `${actorLabel(input.actor)} added group ${input.member.group} to ${input.project.name} as ${input.member.role}.`,
				...optionalLink(projectLink(input.project.id, input.baseUrl)),
				recipients: [],
				context: { pid: input.project.id, role: input.member.role },
				data: {
					...projectData(input.project),
					role: input.member.role,
					member_group: input.member.group,
					actor_user_id: input.actor.id,
				},
				dedupeKey: `member.group_added:${input.mutationId}:broadcast`,
			}),
		},
	},
	'session.takeover': {
		severity: 'warning',
		dataSchema: SessionTakeoverDataSchema,
		render: {
			personal: (
				input: SessionTakeoverNotificationInput,
			): NotificationContent<z.infer<typeof SessionTakeoverDataSchema>> => ({
				title: 'Your editor session was taken over',
				body: `${actorLabel(input.actor)} took over ${input.notebookTitle} in ${input.project.name}.`,
				...optionalLink(notebookLink(input.projectId, input.notebookId, input.baseUrl)),
				recipients: input.recipient ? [input.recipient] : [],
				context: {
					pid: input.projectId,
					nid: input.notebookId,
					takeover_id: input.takeoverId,
				},
				data: {
					...projectData(input.project, input.projectId),
					notebook_id: input.notebookId,
					notebook_title: input.notebookTitle,
					takeover_id: input.takeoverId,
					actor_user_id: input.actor.id,
					displaced_user_id: input.displacedUserId,
				},
				dedupeKey: `session.takeover:${input.takeoverId}:personal`,
			}),
			broadcast: (
				input: SessionTakeoverNotificationInput,
			): NotificationContent<z.infer<typeof SessionTakeoverDataSchema>> => ({
				title: `Editor session takeover in ${input.project.name}`,
				body: `${actorLabel(input.actor)} took over ${input.notebookTitle} in ${input.project.name}, replacing ${recipientLabel(input)}.`,
				...optionalLink(notebookLink(input.projectId, input.notebookId, input.baseUrl)),
				recipients: [],
				context: {
					pid: input.projectId,
					nid: input.notebookId,
					takeover_id: input.takeoverId,
				},
				data: {
					...projectData(input.project, input.projectId),
					notebook_id: input.notebookId,
					notebook_title: input.notebookTitle,
					takeover_id: input.takeoverId,
					actor_user_id: input.actor.id,
					displaced_user_id: input.displacedUserId,
				},
				dedupeKey: `session.takeover:${input.takeoverId}:broadcast`,
			}),
		},
	},
	'member.role_changed': {
		severity: 'warning',
		dataSchema: MemberRoleChangedDataSchema,
		render: {
			broadcast: (input: MemberRoleChangedNotificationInput) => ({
				title: `Member role changed in ${input.project.name}`,
				body: `${actorLabel(input.actor)} changed ${memberLabel(input.member)} from ${input.oldRole} to ${input.member.role}.`,
				...optionalLink(projectLink(input.project.id, input.baseUrl)),
				recipients: [],
				context: { pid: input.project.id },
				data: {
					...projectData(input.project),
					...memberData(input.member),
					old_role: input.oldRole,
					new_role: input.member.role,
					actor_user_id: input.actor.id,
				},
				dedupeKey: `member.role_changed:${input.mutationId}:broadcast`,
			}),
		},
	},
	'member.removed': {
		severity: 'warning',
		dataSchema: MemberRemovedDataSchema,
		render: {
			broadcast: (input: MemberRemovedNotificationInput) => ({
				title: `Member removed from ${input.project.name}`,
				body: `${actorLabel(input.actor)} removed ${memberLabel(input.member)} from ${input.project.name}.`,
				...optionalLink(projectLink(input.project.id, input.baseUrl)),
				recipients: [],
				context: { pid: input.project.id },
				data: {
					...projectData(input.project),
					...memberData(input.member),
					role: input.member.role,
					actor_user_id: input.actor.id,
				},
				dedupeKey: `member.removed:${input.mutationId}:broadcast`,
			}),
		},
	},
	'notebook.deleted': {
		severity: 'warning',
		dataSchema: NotebookDeletedDataSchema,
		render: {
			broadcast: (input: NotebookDeletedNotificationInput) => ({
				title: `Notebook deleted from ${input.project.name}`,
				body: `${actorLabel(input.actor)} deleted ${input.notebookTitle}.`,
				...optionalLink(projectLink(input.project.id, input.baseUrl)),
				recipients: [],
				context: { pid: input.project.id, nid: input.notebookId },
				data: {
					...notebookData(input),
					actor_user_id: input.actor.id,
				},
				dedupeKey: `notebook.deleted:${input.mutationId}:broadcast`,
			}),
		},
	},
	'project.deleted': {
		severity: 'warning',
		dataSchema: ProjectDeletedDataSchema,
		render: {
			broadcast: (input: ProjectDeletedNotificationInput) => ({
				title: `Project deleted: ${input.project.name}`,
				body: `${actorLabel(input.actor)} deleted ${input.project.name}.`,
				recipients: [],
				context: { pid: input.project.id },
				data: {
					...projectData(input.project),
					actor_user_id: input.actor.id,
				},
				dedupeKey: `project.deleted:${input.mutationId}:broadcast`,
			}),
		},
	},
	'project.default_access_changed': {
		severity: 'warning',
		dataSchema: ProjectDefaultAccessChangedDataSchema,
		render: {
			broadcast: (input: ProjectDefaultAccessChangedNotificationInput) => ({
				title: `Default access changed in ${input.project.name}`,
				body: `${actorLabel(input.actor)} changed default access in ${input.project.name} from ${input.oldDefaultRole} to ${input.newDefaultRole}.`,
				...optionalLink(projectLink(input.project.id, input.baseUrl)),
				recipients: [],
				context: { pid: input.project.id },
				data: {
					...projectData(input.project),
					old_default_role: input.oldDefaultRole,
					new_default_role: input.newDefaultRole,
					actor_user_id: input.actor.id,
				},
				dedupeKey: `project.default_access_changed:${input.mutationId}:broadcast`,
			}),
		},
	},
	'app.start_failed': {
		severity: 'error',
		dataSchema: AppFailureDataSchema,
		render: {
			broadcast: (input: AppFailureNotificationInput) =>
				appFailureContent(
					input,
					'app.start_failed',
					`App failed to start in ${input.project.name}`,
					`${input.notebookTitle} failed to start (${input.errorCode}).`,
				),
		},
	},
	'app.unavailable': {
		severity: 'error',
		dataSchema: AppFailureDataSchema,
		render: {
			broadcast: (input: AppFailureNotificationInput) =>
				appFailureContent(
					input,
					'app.unavailable',
					`App unavailable in ${input.project.name}`,
					`${input.notebookTitle} stopped unexpectedly (${input.errorCode}).`,
				),
		},
	},
	'sync.failed': {
		severity: 'error',
		dataSchema: SyncFailedDataSchema,
		render: {
			broadcast: (input: SyncFailedNotificationInput) => ({
				title: `Git sync failed in ${input.project.name}`,
				body: `${input.notebookTitle} failed to sync commit ${input.commit.slice(0, 12)} (${input.errorCode}).`,
				...optionalLink(notebookLink(input.project.id, input.notebookId, input.baseUrl)),
				recipients: [],
				context: { pid: input.project.id, nid: input.notebookId },
				data: {
					...notebookData(input),
					commit: input.commit,
					error_code: input.errorCode,
				},
				dedupeKey: `sync.failed:${input.notebookId}:${input.commit}:broadcast`,
			}),
		},
	},
	'job.run.failed': {
		severity: 'error',
		dataSchema: JobRunDataSchema,
		render: {
			broadcast: (input: JobRunNotificationInput) =>
				jobRunContent(
					input,
					'job.run.failed',
					`Job failed in ${input.project.name}`,
					`${input.job.name} (${input.notebookTitle}) ${input.run.status === 'timed_out' ? 'timed out' : 'failed'}${input.run.error ? ` (${input.run.error.code})` : ''}.`,
				),
		},
	},
	'job.run.succeeded': {
		severity: 'info',
		dataSchema: JobRunDataSchema,
		render: {
			broadcast: (input: JobRunNotificationInput) =>
				jobRunContent(
					input,
					'job.run.succeeded',
					`Job succeeded in ${input.project.name}`,
					`${input.job.name} (${input.notebookTitle}) completed successfully.`,
				),
		},
	},
	'alert.test': {
		severity: 'info',
		dataSchema: AlertTestDataSchema,
		render: {
			broadcast: (input: AlertTestNotificationInput) => ({
				title: `Test alert for ${input.project.name}`,
				body: 'This project alert destination is configured correctly.',
				recipients: [],
				context: { pid: input.project.id },
				data: {
					...projectData(input.project),
					destination_id: input.destinationId,
					actor_user_id: input.actor.id,
					test_id: input.testId,
				},
				dedupeKey: `alert.test:${input.destinationId}:${input.testId}:broadcast`,
			}),
		},
	},
} as const;

export type NotificationKind = keyof typeof NOTIFICATION_KIND_REGISTRY;
export const GLOBAL_NOTIFICATION_KINDS = Object.freeze([
	'support.request',
	'member.invited',
	'member.added',
	'session.takeover',
] as const satisfies readonly NotificationKind[]);
export const NOTIFICATION_KINDS = GLOBAL_NOTIFICATION_KINDS;
export const PROJECT_ALERT_KINDS = Object.freeze([
	'member.invited',
	'member.added',
	'member.group_added',
	'member.role_changed',
	'member.removed',
	'session.takeover',
	'notebook.deleted',
	'project.deleted',
	'project.default_access_changed',
	'app.start_failed',
	'app.unavailable',
	'sync.failed',
	'job.run.failed',
	'job.run.succeeded',
] as const satisfies readonly NotificationKind[]);
export type ProjectAlertKind = (typeof PROJECT_ALERT_KINDS)[number];
export const ProjectAlertKindSchema = z.enum(PROJECT_ALERT_KINDS);

type DefinitionFor<K extends NotificationKind> = (typeof NOTIFICATION_KIND_REGISTRY)[K];
type AudienceFor<K extends NotificationKind> = Extract<
	keyof DefinitionFor<K>['render'],
	NotificationAudience
>;
type DataFor<K extends NotificationKind> = z.infer<DefinitionFor<K>['dataSchema']>;

type NotificationFor<K extends NotificationKind> = {
	schema_version: 1;
	kind: K;
	severity: DefinitionFor<K>['severity'];
	audience: AudienceFor<K>;
	title: string;
	body: string;
	link?: string;
	recipients: NotificationRecipient[];
	context: Record<string, string>;
	data: DataFor<K>;
	dedupe_key: string;
};

export type Notification = {
	[K in NotificationKind]: NotificationFor<K>;
}[NotificationKind];

const NotificationEnvelopeSchema = z.object({
	schema_version: z.literal(1),
	kind: z.string().min(1),
	severity: z.enum(['info', 'warning', 'error']),
	audience: NotificationAudienceSchema,
	title: z.string().min(1),
	body: z.string().min(1),
	link: z.url().optional(),
	recipients: z.array(NotificationRecipientSchema),
	context: z.record(z.string(), z.string()),
	data: z.unknown(),
	dedupe_key: z.string().min(1),
});

function isNotificationKind(kind: string): kind is NotificationKind {
	return Object.hasOwn(NOTIFICATION_KIND_REGISTRY, kind);
}
function validateNotification(
	value: z.output<typeof NotificationEnvelopeSchema>,
	context: z.RefinementCtx,
): value is Notification {
	if (!isNotificationKind(value.kind)) {
		context.addIssue({ code: 'custom', path: ['kind'], message: 'Unknown notification kind' });
		return false;
	}
	const kind = value.kind;
	const definition = NOTIFICATION_KIND_REGISTRY[kind];
	if (value.severity !== definition.severity) {
		context.addIssue({
			code: 'custom',
			path: ['severity'],
			message: `Expected ${definition.severity} severity for ${kind}`,
		});
		return false;
	}
	if (!Object.hasOwn(definition.render, value.audience)) {
		context.addIssue({
			code: 'custom',
			path: ['audience'],
			message: `Unsupported ${value.audience} audience for ${kind}`,
		});
		return false;
	}
	const data = definition.dataSchema.safeParse(value.data);
	if (!data.success) {
		for (const issue of data.error.issues) {
			context.addIssue({ ...issue, path: ['data', ...issue.path] });
		}
		return false;
	}
	value.data = data.data;
	return true;
}
export const NotificationSchema = NotificationEnvelopeSchema.transform((value, context) =>
	validateNotification(value, context) ? value : z.NEVER,
);

export function recipientFromIdentity(
	identity: Identity | null | undefined,
): NotificationRecipient | null {
	if (!identity) return null;
	const name = identity.name.trim();
	const result = NotificationRecipientSchema.safeParse({
		userId: identity.id,
		email: identity.email,
		...(name ? { name } : {}),
	});
	return result.success ? result.data : null;
}

export function resolveMemberRecipient(
	member: ProjectMember,
	identity?: Identity | null,
): NotificationRecipient | null {
	if (member.group !== undefined) return null;
	if (member.email) {
		const result = NotificationRecipientSchema.safeParse({ email: member.email });
		return result.success ? result.data : null;
	}
	return recipientFromIdentity(identity);
}

type Renderer = (input: never) => NotificationContent<unknown>;
type RendererInput<T> = T extends (input: infer I) => NotificationContent<unknown> ? I : never;
type DefinitionInput<T> = T extends { render: infer R }
	? RendererInput<Extract<R[keyof R], Renderer>>
	: never;

type RenderInputs = {
	[K in NotificationKind]: { kind: K } & DefinitionInput<DefinitionFor<K>>;
};
export type NotificationRenderInput = RenderInputs[NotificationKind];
const renderDefinitions: {
	[K in NotificationKind]: {
		severity: DefinitionFor<K>['severity'];
		render: Record<string, (input: RenderInputs[K]) => NotificationContent<unknown>>;
	};
} = NOTIFICATION_KIND_REGISTRY;

export class NotificationRouter {
	render<K extends NotificationKind>(input: RenderInputs[K] & { kind: K }): Notification[] {
		const definition = renderDefinitions[input.kind];
		const renderers = definition.render;
		return Object.entries(renderers).map(([audience, render]) => {
			const content = render(input);
			return NotificationSchema.parse({
				schema_version: 1,
				kind: input.kind,
				severity: definition.severity,
				audience,
				title: content.title,
				body: content.body,
				...optionalLink(content.link),
				recipients: content.recipients,
				context: content.context,
				data: content.data,
				dedupe_key: content.dedupeKey,
			});
		});
	}
}

export const notificationRouter = new NotificationRouter();
