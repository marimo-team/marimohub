import { utcTimestamp } from '@marimo-hub/core/string-formats';
import { z } from '@hono/zod-openapi';
import {
	JOB_CONCURRENCY_POLICIES,
	JOB_NOTIFICATION_EVENTS,
	JobParameterSchema,
	JobParametersSchema as JobParametersShape,
	JobId,
	MAX_JOB_NAME_LENGTH,
	MAX_JOB_RETRIES,
	MAX_JOB_RETRY_BACKOFF_SECONDS,
	MAX_RUN_DIAGNOSTIC_SUMMARY_BYTES,
	MIN_JOB_TIMEOUT_SECONDS,
	RUN_STATUSES,
	RUN_TRIGGERS,
	RunId,
	RunTagsSchema,
	RunDiagnosticSummarySchema,
	RunMetadataSchema,
	SchedulingMetadataSchema,
	RunStopRequestSchema,
} from '@marimo-hub/core';
import { ComputeResourcesResponseSchema, extensibleResponseEnum } from '../shared';

export const JobScheduleShape = z.object({
	cron: z.string().min(1).max(100).openapi({
		description: 'Five-field cron expression (minute hour day-of-month month day-of-week).',
		example: '0 6 * * 1-5',
	}),
	timezone: z.string().min(1).max(64).openapi({
		description: 'IANA time zone the cron fields are evaluated in.',
		example: 'Europe/Berlin',
	}),
});
const JobScheduleSchema = JobScheduleShape.openapi('JobSchedule');

const JobRetryPolicyShape = z.object({
	max_retries: z.number().int().min(0).max(MAX_JOB_RETRIES),
	backoff_seconds: z.number().int().min(0).max(MAX_JOB_RETRY_BACKOFF_SECONDS).default(60),
});
const JobRetryPolicySchema = JobRetryPolicyShape.openapi('JobRetryPolicy');

const ParameterSchema = JobParameterSchema.clone().openapi('JobParameterSchema', {
	description:
		'Rules for saved defaults and complete replacement maps. Unknown keys are allowed unless unknown_keys is reject. Use lowercase true or false and finite decimal strings. Never include secrets.',
});
const JobParametersSchema = JobParametersShape.clone().openapi('JobParameters', {
	description:
		'Stored as strings and passed as individual `--key=value` arguments after `--`. marimo converts numeric and boolean strings in `mo.cli_args()`. Job and run history readers can see these values. Do not include secrets.',
	example: { region: 'eu-west-1' },
});

const JobInputShape = {
	parameters: JobParametersSchema.optional(),
	parameter_schema: ParameterSchema.optional(),
};

const JobNotificationsShape = z.object({
	on: z
		.array(z.enum(JOB_NOTIFICATION_EVENTS))
		.min(1)
		.refine((events) => new Set(events).size === events.length, {
			error: 'Notification events must be unique',
		})
		.meta({ uniqueItems: true }),
});
const JobNotificationsSchema = JobNotificationsShape.openapi('JobNotifications', {
	description:
		'Deliver `job.run.failed` / `job.run.succeeded` project alerts for this job. Failures notify once retries are exhausted.',
});

const TimeoutSchema = z.number().int().min(MIN_JOB_TIMEOUT_SECONDS).openapi({
	description: 'Run deadline in seconds; capped by MARIMOHUB_JOBS_MAX_TIMEOUT_SECONDS.',
	example: 1800,
});

const ConsumerPolicyShape = {
	consumer_execution: z
		.boolean()
		.optional()
		.describe(
			'Allow authorized consumers to trigger this job. Scoped credentials also need job.trigger and source access. Defaults to false.',
		),
	consumer_history: z
		.enum(['private', 'shared'])
		.optional()
		.describe(
			'Defaults to private (triggerer and editors). Shared exposes run identity, status, triggerer, timestamps, tags, metadata and completed parameters to other authorized app users and viewers. Active inputs and diagnostics remain private. Disabling sharing restricts future reads; viewed data cannot be recalled.',
		),
};

export const CreateJobBody = z
	.strictObject({
		name: z.string().min(1).max(MAX_JOB_NAME_LENGTH).openapi({ example: 'Nightly refresh' }),
		...ConsumerPolicyShape,
		enabled: z.boolean().default(true),
		/** Absent = manual-trigger only. */
		schedule: JobScheduleSchema.optional(),
		...JobInputShape,
		retry: JobRetryPolicySchema.optional(),
		timeout_seconds: TimeoutSchema.optional(),
		concurrency_policy: z.enum(JOB_CONCURRENCY_POLICIES).default('forbid'),
		notifications: JobNotificationsSchema.optional(),
	})
	.openapi('JobCreateBody');

export const UpdateJobBody = z
	.strictObject({
		name: z.string().min(1).max(MAX_JOB_NAME_LENGTH).optional(),
		...ConsumerPolicyShape,
		enabled: z.boolean().optional(),
		// Inline (unnamed) shapes: a nullable `$ref` renders as an `allOf` the
		// generated client cannot assign `null` to.
		schedule: JobScheduleShape.nullable().optional(),
		parameters: JobParametersShape.nullable().optional(),
		parameter_schema: JobParameterSchema.nullable().optional(),
		retry: JobRetryPolicyShape.nullable().optional(),
		timeout_seconds: TimeoutSchema.nullable().optional(),
		concurrency_policy: z.enum(JOB_CONCURRENCY_POLICIES).optional(),
		notifications: JobNotificationsShape.nullable().optional(),
	})
	.refine((body) => Object.values(body).some((value) => value !== undefined), {
		error: 'At least one field is required.',
	})
	.openapi('JobUpdateBody');

export const TriggerRunBody = z
	.strictObject({
		metadata: RunMetadataSchema.optional(),
		tags: RunTagsSchema.optional().openapi({
			description:
				'Immutable submission tags. Exact-match history filters use these values; tags never grant access.',
			example: { app: 'calibration-runner', app_version: 'v3' },
		}),
		/** Overrides the job's stored parameters for this run only. */
		parameters: JobParametersSchema.optional(),
	})
	.openapi('JobRunTriggerBody');

const JobActions = z.object({
	trigger: z.boolean(),
	manage: z.boolean(),
});

export const JobResponseSchema = z
	.object({
		id: z.string().regex(JobId.regex),
		notebook_title: z.string().optional(),
		actions: JobActions.optional().describe(
			'Caller-specific permissions. Treat absent actions as unavailable.',
		),
		next_scheduled_at: utcTimestamp()
			.optional()
			.describe('Next scheduled instant for an enabled schedule, when known.'),
		notebook_id: z.string(),
		project_id: z.string(),
		name: z.string(),
		...ConsumerPolicyShape,
		enabled: z.boolean(),
		schedule: JobScheduleSchema.optional(),
		...JobInputShape,
		retry: JobRetryPolicySchema.optional(),
		timeout_seconds: z.number().int().optional(),
		concurrency_policy: extensibleResponseEnum(JOB_CONCURRENCY_POLICIES, 'forbid'),
		notifications: JobNotificationsSchema.optional(),
		created_by: z.string(),
		created_at: utcTimestamp(),
		updated_at: utcTimestamp(),
	})
	.openapi('Job');

const RunErrorSchema = z.object({ code: z.string(), message: z.string() });

export const JobRunResponseSchema = z
	.object({
		metadata: RunMetadataSchema.optional(),
		stop_request: RunStopRequestSchema.optional(),
		tags: RunTagsSchema.optional(),
		run_id: z.string().regex(RunId.regex),
		notebook_title: z.string().optional(),
		job_name: z.string().optional(),
		actions: JobActions.extend({
			stop: z.boolean(),
			inspect_output: z.boolean(),
			follow: z.boolean(),
			read_logs: z.boolean(),
		})
			.optional()
			.describe(
				'Actions available to this caller for this attempt. Treat absent actions as unavailable.',
			),
		job_id: z.string(),
		notebook_id: z.string(),
		project_id: z.string(),
		status: extensibleResponseEnum(RUN_STATUSES, 'queued').openapi({
			description:
				'queued/provisioning/running are active. succeeded/failed/timed_out/cancelled/skipped are terminal; terminal records are never rewritten.',
		}),
		trigger: extensibleResponseEnum(RUN_TRIGGERS, 'manual'),
		triggered_by: z.string().optional(),
		scheduled_for: utcTimestamp().optional(),
		source_version_id: z.string().optional(),
		parameters: JobParametersSchema.optional(),
		attempt: z.number().int().positive().openapi({
			description:
				'One-based attempt number. A failed or timed-out attempt can create a new run with attempt + 1 and retry_of set, subject to the job retry policy.',
		}),
		retry_of: z.string().optional(),
		image: z.string().optional(),
		compute_profile: z.string().optional(),
		scheduling_metadata: SchedulingMetadataSchema.optional(),
		compute_resources: ComputeResourcesResponseSchema.optional(),
		timeout_seconds: z.number().int(),
		queued_at: utcTimestamp(),
		eligible_at: utcTimestamp().optional(),
		started_at: utcTimestamp().optional().openapi({
			description: 'Present after the run enters running.',
		}),
		finished_at: utcTimestamp().optional().openapi({
			description: 'Present on terminal runs.',
		}),
		deadline_at: utcTimestamp().optional().openapi({
			description: 'Present after provisioning establishes the watchdog deadline.',
		}),
		exit_code: z.number().int().optional().openapi({
			description: 'Process exit code when the run command reported one.',
		}),
		diagnostic_summary: RunDiagnosticSummarySchema.optional().openapi({
			description: `App-authored plain text for this attempt, up to ${MAX_RUN_DIAGNOSTIC_SUMMARY_BYTES} UTF-8 bytes. Visible to the triggerer and editors. Fall back to error.message when absent.`,
		}),
		error: RunErrorSchema.optional().openapi({
			description:
				'Sanitized failure detail for the triggerer and editors on failed, timed-out, or skipped runs.',
		}),
		output: z
			.object({
				html_bytes: z.number().int().nonnegative(),
				logs_bytes: z.number().int().nonnegative().optional(),
			})
			.optional()
			.openapi({ description: 'Captured write-once artifacts, present after execution.' }),
		cancelled_by: z.string().optional(),
		live: z.boolean().optional().openapi({
			description:
				'True when the run executes under a marimo server in its sandbox. `jobs.runs.follow` returns a live view of such a run while it is running.',
		}),
	})
	.openapi('JobRun');
