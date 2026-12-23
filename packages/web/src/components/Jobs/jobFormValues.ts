import { z } from 'zod';
import { requiredText } from '@/components/form';
import { formatJobParameters } from '@/lib/jobs';
import type { Job, JobCreateBody, JobSchedule, JobUpdateBody } from '@/types';
import { fromJobSchedule, toJobSchedule, scheduleDraftSchema } from './scheduleDraft';
import { parameterDraft, parameterText, parseJobInputs } from './jobInputValues';
import type { ParameterDraft } from './jobInputValues';

const MIN_TIMEOUT_SECONDS = 60;
export const UNKNOWN_POLICY =
	'This job uses an unsupported concurrency policy. Choose one before saving.';

export type JobFormValues = z.input<typeof jobFormSchema>;

export const jobFormSchema = z
	.object({
		name: requiredText('Name'),
		enabled: z.boolean(),
		consumerExecution: z.boolean(),
		consumerHistory: z.enum(['private', 'shared']),
		schedule: scheduleDraftSchema,
		timeoutSeconds: z
			.string()
			.trim()
			.regex(/^\d*$/, 'Whole seconds only')
			.refine(
				(value) => !value || Number(value) >= MIN_TIMEOUT_SECONDS,
				`At least ${MIN_TIMEOUT_SECONDS} seconds`,
			),
		inputs: z.custom<ParameterDraft>().superRefine(({ schema, parameters }, ctx) => {
			try {
				parseJobInputs(schema, parameters);
			} catch (err) {
				ctx.addIssue({
					code: 'custom',
					message: err instanceof Error ? err.message : 'Invalid parameters',
				});
			}
		}),
		maxRetries: z
			.string()
			.trim()
			.regex(/^[0-5]$/, 'Between 0 and 5'),
		backoffSeconds: z.string().trim(),
		concurrencyPolicy: z
			.enum(['forbid', 'allow', 'unknown'])
			.refine((policy) => policy !== 'unknown', UNKNOWN_POLICY),
		notifyFailure: z.boolean(),
		notifySuccess: z.boolean(),
	})
	.superRefine(({ maxRetries, backoffSeconds }, ctx) => {
		if (!(Number(maxRetries) > 0)) return;
		if (!/^\d{1,4}$/.test(backoffSeconds)) {
			ctx.addIssue({
				code: 'custom',
				path: ['backoffSeconds'],
				message: 'Whole seconds, at most 3600',
			});
		} else if (Number(backoffSeconds) > 3600) {
			ctx.addIssue({ code: 'custom', path: ['backoffSeconds'], message: 'At most 3600 seconds' });
		}
	});

export function seedValues(job?: Job | null, initialJob?: Job): JobFormValues {
	// Copies inherit execution settings but start private, unscheduled and silent.
	const source = job ?? initialJob;
	return {
		name: source?.name ?? '',
		enabled: job?.enabled ?? !initialJob,
		consumerExecution: job?.consumer_execution ?? false,
		consumerHistory: job?.consumer_history ?? 'private',
		schedule: fromJobSchedule(job?.schedule),
		timeoutSeconds: source?.timeout_seconds?.toString() ?? '',
		inputs: parameterDraft(source?.parameter_schema, source?.parameters),
		maxRetries: String(source?.retry?.max_retries ?? 0),
		backoffSeconds: String(source?.retry?.backoff_seconds ?? 60),
		concurrencyPolicy: source?.concurrency_policy ?? 'forbid',
		notifyFailure: job?.notifications?.on.includes('failure') ?? false,
		notifySuccess: job?.notifications?.on.includes('success') ?? false,
	};
}

export const alertFields = [
	{ name: 'notifyFailure', event: 'failure', label: 'Notify when a run fails (after retries)' },
	{ name: 'notifySuccess', event: 'success', label: 'Notify when a run succeeds' },
] as const;

export function notificationEvents(values: JobFormValues) {
	return alertFields.filter(({ name }) => values[name]).map(({ event }) => event);
}

export function toCreateBody(values: JobFormValues): JobCreateBody {
	const { schema } = values.inputs;
	const parameters = parseJobInputs(schema, values.inputs.parameters);
	const schedule = toJobSchedule(values.schedule);
	const maxRetries = Number(values.maxRetries);
	if (values.concurrencyPolicy === 'unknown') throw new Error(UNKNOWN_POLICY);
	const on = notificationEvents(values);
	return {
		name: values.name.trim(),
		enabled: values.enabled,
		consumer_execution: values.consumerExecution,
		consumer_history: values.consumerHistory,
		...(schedule ? { schedule } : {}),
		...(Object.keys(parameters).length > 0 ? { parameters } : {}),
		...(schema ? { parameter_schema: schema } : {}),
		...(maxRetries > 0
			? { retry: { max_retries: maxRetries, backoff_seconds: Number(values.backoffSeconds) } }
			: {}),
		...(values.timeoutSeconds.trim() ? { timeout_seconds: Number(values.timeoutSeconds) } : {}),
		concurrency_policy: values.concurrencyPolicy,
		...(on.length > 0 ? { notifications: { on } } : {}),
	};
}

export function sameSchedule(a?: JobSchedule, b?: JobSchedule) {
	return a?.cron === b?.cron && a?.timezone === b?.timezone;
}

// PATCH requires null to clear optional sections; omission preserves their saved values.
export function toUpdateBody(values: JobFormValues, original: JobFormValues): JobUpdateBody {
	const body = toCreateBody(values);
	const patch: JobUpdateBody = {};
	if (values.name !== original.name) patch.name = body.name;
	if (values.enabled !== original.enabled) patch.enabled = body.enabled;
	if (values.consumerExecution !== original.consumerExecution)
		patch.consumer_execution = body.consumer_execution;
	if (values.consumerHistory !== original.consumerHistory)
		patch.consumer_history = body.consumer_history;
	const saved = toJobSchedule(original.schedule);
	if (!sameSchedule(body.schedule, saved)) patch.schedule = body.schedule ?? null;
	if (formatJobParameters(body.parameters) !== parameterText(original.inputs.parameters))
		patch.parameters = body.parameters ?? null;
	if (body.parameter_schema !== original.inputs.schema)
		patch.parameter_schema = body.parameter_schema ?? null;
	if (
		values.maxRetries !== original.maxRetries ||
		values.backoffSeconds !== original.backoffSeconds
	)
		patch.retry = body.retry ?? null;
	if (values.timeoutSeconds.trim() !== original.timeoutSeconds)
		patch.timeout_seconds = body.timeout_seconds ?? null;
	if (values.concurrencyPolicy !== original.concurrencyPolicy)
		patch.concurrency_policy = body.concurrency_policy;
	if (alertFields.some(({ name }) => values[name] !== original[name]))
		patch.notifications = body.notifications ?? null;
	return patch;
}
