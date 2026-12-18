import { z } from 'zod';
import { SessionLinkSchema } from './sessionLinks';
import { SchedulingMetadataSchema } from './schedulingMetadata';
import { PreviewSessionOriginSchema, SessionSchema, SessionStopAttemptSchema } from './schema';
import { EDITOR_SANDBOX_SHARING_VALUES, SESSION_MODES, SESSION_STATUSES } from './constants';

const dt = () => z.string().meta({ format: 'date-time', example: '2025-03-05T14:00:00Z' });

export function sessionResponseSchemas(
	named: <T extends z.ZodType>(schema: T, name: string) => T = (schema) => schema,
) {
	const ComputeResourcesResponseSchema = named(
		z.object({
			cpu: z.number().optional(),
			memory_bytes: z.number().optional(),
			gpu: z.string().optional(),
		}),
		'ComputeResources',
	);

	const SurfaceResponseSchema = named(
		z.object({
			status: z.enum(['starting', 'ready', 'stopping', 'stopped', 'failed', 'unavailable']),
			port: z.number().int().positive().optional(),
			url: z.string().optional(),
			started_at: dt().optional(),
			probe: z
				.object({
					available: z.boolean(),
					reason: z.string().optional(),
					version: z.string().optional(),
				})
				.optional(),
			last_error: z.string().optional(),
		}),
		'Surface',
	);

	const SessionResponseSchema = named(
		z.object({
			stop: SessionStopAttemptSchema.pick({
				id: true,
				outcome: true,
				force: true,
				trigger: true,
				requested_at: true,
				updated_at: true,
				runtime_state: true,
				failure: true,
				captured_at: true,
				version_id: true,
			}).optional(),
			last_durable_capture: z.object({ at: dt(), version_id: z.string() }).optional(),
			origin: PreviewSessionOriginSchema.optional(),
			resource_path: z.string().optional(),
			app_assignment: z.object({ visit_id: z.string(), generation: z.string() }).optional(),
			app_pool: z
				.object({
					state: z.enum(['starting', 'ready', 'draining', 'retiring']),
					users: z.number().describe('Occupied browser-session slots, including reconnect grace.'),
					max_users: z.number().nullable().describe('Maximum browser-session slots per sandbox.'),
				})
				.optional(),
			session_id: z.string(),
			notebook_id: z.string(),
			project_id: z.string(),
			/** Session starter; omitted for app-only access. Resolve via /api/v1/users. */
			user_id: z.string().optional(),
			status: z.enum(SESSION_STATUSES),
			/**
			 * The kernel URL the browser embeds. Absent while `starting`, and absent
			 * from list/get projections for callers who may not reach this kernel: in
			 * `subdomain` exposure the URL contains the kernel token, so it is shown
			 * only to callers the kernel gates would admit.
			 */
			sandbox_url: z.string().optional(),
			links: z.array(SessionLinkSchema).optional(),
			started_at: dt(),
			last_heartbeat: dt(),
			/**
			 * A discard-only viewer or temporary-editor session. Edits run live but
			 * are discarded at teardown. Drives the client's warning banner.
			 */
			ephemeral: z.boolean().optional(),
			persistence_mode: SessionSchema.shape.persistence_mode.describe(
				'Editor persistence policy at session start.',
			),
			editor_sandbox_sharing: z.enum(EDITOR_SANDBOX_SHARING_VALUES).optional(),
			ended_reason: z.enum(['takeover']).optional(),
			ended_by_user_id: z.string().optional(),
			/**
			 * `edit` (an editor sandbox) or `app` (the notebook served read-only —
			 * a per-notebook singleton shared by everyone admitted to it). Always
			 * present in responses; stored records may omit it (= `edit`).
			 */
			mode: z.enum(SESSION_MODES),
			source_version_id: z
				.string()
				.optional()
				.describe(
					'Version used to provision the session. Working-branch saves preserve this launch provenance.',
				),
			pending_publish_request_id: z.uuid().optional(),
			working_branch_version_id: z
				.string()
				.optional()
				.describe(
					'Latest source version acknowledged by a working-branch save. Omitted for app-only access and preview sessions.',
				),
			head_version_id: z
				.string()
				.nullable()
				.optional()
				.describe(
					'Current head version of the notebook source. Sent only in heartbeat responses for running or starting app sessions. Omitted for app users, credentials without project.read, preview runtimes, and edit sessions. Start, get, and list responses never include it.',
				),
			edit_active: z
				.boolean()
				.optional()
				.describe(
					'True when a persistent editor holds the notebook editor claim. Sent and omitted under the same rules as head_version_id.',
				),
			/**
			 * The caller's grants on this session, evaluated server-side (the same
			 * `sessionCan` the gates enforce): `attach` — may reach the kernel (open,
			 * heartbeat; `sandbox_url` is present iff true), `stop` — may stop or
			 * restart it, `surfaces` — may use each secondary editor. Clients
			 * render from these instead of re-deriving policy.
			 */
			can: z.object({
				attach: z.boolean(),
				stop: z.boolean(),
				surfaces: z.object({ vscode: z.boolean(), opencode: z.boolean() }).optional(),
			}),
			surfaces: z.record(z.string(), SurfaceResponseSchema).optional(),
			/**
			 * Shared app/editor kernel connection count as of the lifecycle sweep's last
			 * probe (approximate). Drives the "~N connected" stop-confirm hint.
			 */
			active_connections: z.number().optional(),
			connections_checked_at: dt().optional(),
			/** Named compute profile used to provision the sandbox. */
			compute_profile: z.string().optional(),
			scheduling_metadata: SchedulingMetadataSchema.optional(),
			/** CPU and memory resolved when the session was provisioned. */
			compute_resources: ComputeResourcesResponseSchema.optional(),
			/** The session booted from a provider snapshot whose resources are immutable. */
			compute_from_snapshot: z.boolean().optional(),
			/** Integration config versions used to provision this session. */
			integrations: z
				.array(
					z.object({
						id: z.string(),
						name: z.string(),
						kind: z.string(),
						version: z.number().int(),
					}),
				)
				.optional(),
			/** Why the session went `failed` (sanitized); absent unless it failed. */
			error: z.object({ code: z.string(), message: z.string() }).optional(),
		}),
		'Session',
	);

	return { ComputeResourcesResponseSchema, SurfaceResponseSchema, SessionResponseSchema };
}
