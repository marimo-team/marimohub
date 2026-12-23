import { JobAccessAlert } from './JobAccessAlert';
import type { JobAccess } from './JobAccessAlert';
import { z } from 'zod';
import { toast } from 'sonner';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useSelector } from '@tanstack/react-store';
import { useJobSchedulePreview, useSavedJob } from '@/api/jobSchedule';
import { jobKeys } from '@/api/queryKeys';
import { useInvalidate } from '@/api/mutation';
import { isApiErrorCode } from '@/api/request';
import { Button } from '@/components/ui/Button';
import { JobScheduleEditor, SchedulePreview } from './JobScheduleEditor';
import { fromJobSchedule, toJobSchedule, scheduleDraftSchema } from './scheduleDraft';
import {
	FormDialog,
	requiredText,
	schemaValidators,
	useAppForm,
	firstError,
} from '@/components/form';
import { useCapabilitiesQuery, useCreateJob, useUpdateJob } from '@/api/hooks';
import { JobInputs } from './JobInputs';
import { parameterText, parseJobInputs } from './jobInputValues';
import type { InputSchema, InputValues } from './jobInputValues';
import { toastError } from '@/lib/errors';
import { formatJobParameters } from '@/lib/jobs';
import type { Job, JobCreateBody, JobSchedule, JobUpdateBody } from '@/types';

const MIN_TIMEOUT_SECONDS = 60;
const UNKNOWN_POLICY = 'This job uses an unsupported concurrency policy. Choose one before saving.';

type DefaultInputs =
	| { schema: InputSchema; parameters: InputValues }
	| { schema?: undefined; parameters: string };

type JobFormValues = z.input<typeof jobFormSchema>;

const jobFormSchema = z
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
		inputs: z.custom<DefaultInputs>().superRefine(({ schema, parameters }, ctx) => {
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

function seedValues(job?: Job | null, initialJob?: Job): JobFormValues {
	const source = job ?? initialJob;
	return {
		name: source?.name ?? '',
		enabled: job?.enabled ?? !initialJob,
		consumerExecution: job?.consumer_execution ?? false,
		consumerHistory: job?.consumer_history ?? 'private',
		schedule: fromJobSchedule(job?.schedule),
		timeoutSeconds: source?.timeout_seconds?.toString() ?? '',
		inputs: source?.parameter_schema
			? { schema: source.parameter_schema, parameters: source.parameters ?? {} }
			: { parameters: formatJobParameters(source?.parameters) },
		maxRetries: String(source?.retry?.max_retries ?? 0),
		backoffSeconds: String(source?.retry?.backoff_seconds ?? 60),
		concurrencyPolicy: source?.concurrency_policy ?? 'forbid',
		notifyFailure: job?.notifications?.on.includes('failure') ?? false,
		notifySuccess: job?.notifications?.on.includes('success') ?? false,
	};
}

const alertFields = [
	{ name: 'notifyFailure', event: 'failure', label: 'Notify when a run fails (after retries)' },
	{ name: 'notifySuccess', event: 'success', label: 'Notify when a run succeeds' },
] as const;

function notificationEvents(values: JobFormValues) {
	return alertFields.filter(({ name }) => values[name]).map(({ event }) => event);
}

function toCreateBody(values: JobFormValues): JobCreateBody {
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

function sameSchedule(a?: JobSchedule, b?: JobSchedule) {
	return a?.cron === b?.cron && a?.timezone === b?.timezone;
}

// PATCH requires null to clear optional sections; omission preserves their saved values.
function toUpdateBody(values: JobFormValues, original: JobFormValues): JobUpdateBody {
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

function DefaultParameters({
	value: { schema, parameters },
	onChange,
	onBlur,
	error,
}: {
	value: DefaultInputs;
	onChange: (value: DefaultInputs) => void;
	onBlur: () => void;
	error?: string;
}) {
	return (
		<div className="min-w-0 space-y-2">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="text-sm font-medium">Default parameters</span>
				{schema ? (
					<Button
						size="sm"
						variant="ghost"
						onPress={() => onChange({ parameters: formatJobParameters(parameters) })}
					>
						Remove input rules
					</Button>
				) : (
					<Button
						size="sm"
						isDisabled={!!error}
						onPress={() => {
							const values = parseJobInputs(undefined, parameters);
							const fields = Object.fromEntries(
								Object.keys(values).map((name) => [name, { type: 'string' as const }]),
							);
							onChange({ schema: { fields }, parameters: values });
						}}
					>
						Define typed inputs
					</Button>
				)}
			</div>
			<p className="text-xs text-muted-foreground">
				Job and run history readers can see these values. Don’t enter secrets.
			</p>
			{schema ? (
				<JobInputs
					schema={schema}
					values={parameters}
					onChange={(next) => onChange({ schema, parameters: next })}
					onSchemaChange={(next) => onChange({ schema: next, parameters })}
				/>
			) : (
				<>
					<textarea
						aria-label="Parameters"
						value={parameters}
						onChange={(event) => onChange({ parameters: event.target.value })}
						onBlur={onBlur}
						rows={2}
						spellCheck={false}
						placeholder={'region=eu-west-1\nlimit=100'}
						className="block w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs text-foreground shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					/>
					<p className="text-xs text-muted-foreground">
						One <code>key=value</code> per line. Use JSON quotes to preserve whitespace.
					</p>
				</>
			)}
			{error && (
				<p role="alert" className="text-xs text-destructive">
					{error}
				</p>
			)}
		</div>
	);
}

function JobSettings({
	form,
	title,
	summary,
	expanded,
	children,
}: {
	form: JobFormModel['form'];
	title: string;
	summary: (values: JobFormValues) => string;
	expanded?: boolean;
	children: ReactNode;
}) {
	const text = useSelector(form.store, ({ values }) => summary(values));
	return (
		<details className="rounded-md border p-3" open={expanded}>
			<summary className="cursor-pointer text-sm font-medium">
				<span>{title}</span>
				<span className="text-xs font-normal text-muted-foreground sm:float-right max-sm:block">
					{text}
				</span>
			</summary>
			<div className="mt-3 flex flex-col gap-3">{children}</div>
		</details>
	);
}

interface JobFormDialogProps extends Partial<JobAccess> {
	isOpen: boolean;
	onClose: () => void;
	projectId: string;
	notebookId: string;
	notebookTitle?: string;
	unsaved?: boolean;
	job?: Job | null;
	/** Seeds a new, private job without a schedule or notifications. */
	initialJob?: Job;
	onSaved?: (job: Job) => void;
}

export function JobFormDialog(props: JobFormDialogProps) {
	if (!props.isOpen) return null;
	return (
		<OpenJobForm
			key={
				props.job ? `edit:${props.job.id}` : `create:${props.initialJob?.id ?? props.notebookId}`
			}
			{...props}
		/>
	);
}

function useJobForm({
	onClose,
	projectId,
	notebookId,
	job: editTarget,
	refreshing = false,
	retryRefresh,
	initialJob,
	onSaved,
}: JobFormDialogProps) {
	const [job, setJob] = useState(editTarget);
	const [stale, setStale] = useState(false);
	const reload = useSavedJob(projectId, notebookId, job?.id);
	const invalidate = useInvalidate();
	const { data: capabilities, isError: capabilitiesError } = useCapabilitiesQuery();
	const unavailable = !!capabilities && !capabilities.jobs?.available;
	const maxTimeout = capabilities?.jobs?.max_timeout_seconds;
	const create = useCreateJob(projectId, notebookId);
	const update = useUpdateJob(projectId, notebookId);
	const seed = seedValues(job, initialJob);
	const form = useAppForm({
		defaultValues: seed,
		validators: schemaValidators(jobFormSchema),
		onSubmit: async ({ value }) => {
			if (submitDisabled) return;
			try {
				const patch = job ? toUpdateBody(value, seed) : undefined;
				if (patch && Object.keys(patch).length === 0) {
					onClose();
					return;
				}
				const saved = job
					? await update.mutateAsync({
							jobId: job.id,
							updatedAt: job.updated_at,
							...patch,
						})
					: await create.mutateAsync(toCreateBody(value));
				toast.success(job ? 'Job updated' : 'Job created');
				onSaved?.(saved);
				onClose();
			} catch (err) {
				if (job && isApiErrorCode(err, 'PRECONDITION_FAILED')) {
					setStale(true);
					invalidate(jobKeys.list(projectId, notebookId), jobKeys.project(projectId));
				} else toastError(err);
			}
		},
	});
	const draft = useSelector(form.store, (s) => s.values.schedule);
	const timeout = useSelector(form.store, (s) => s.values.timeoutSeconds.trim());
	// A deployment can lower its limit after a job was saved. PATCH only checks changed timeouts.
	const overLimit =
		maxTimeout != null && Number(timeout) > maxTimeout && timeout !== String(job?.timeout_seconds);
	const expandExecution =
		seed.concurrencyPolicy === 'unknown' ||
		(!job && maxTimeout != null && Number(seed.timeoutSeconds) > maxTimeout);
	const schedule = toJobSchedule(draft);
	const preview = useJobSchedulePreview(
		projectId,
		notebookId,
		capabilities?.jobs?.available || capabilitiesError ? schedule : undefined,
	);

	const keepSavedSchedule = preview.invalid && sameSchedule(schedule, job?.schedule);
	const accessPending = refreshing || !!retryRefresh;
	const submitDisabled =
		accessPending || unavailable || (preview.blocked && !keepSavedSchedule) || overLimit || stale;
	async function reloadSaved() {
		if (!job || accessPending) return;
		const { data, error } = await reload.refetch();
		if (error) return toastError(error);
		if (!data) return;
		setJob(data);
		form.reset(seedValues(data));
		setStale(false);
	}

	return {
		refreshing,
		retryRefresh,
		accessPending,
		form,
		job,
		capabilities,
		unavailable,
		schedule,
		preview,
		keepSavedSchedule,
		submitDisabled,
		stale,
		reloadSaved,
		overLimit,
		expandExecution,
		pending: create.isPending || update.isPending || reload.isFetching,
	};
}

function OpenJobForm(props: JobFormDialogProps) {
	return renderJobDialog(props, useJobForm(props));
}

type JobFormModel = ReturnType<typeof useJobForm>;

function renderJobDialog(
	{ notebookTitle, notebookId, onClose, unsaved }: JobFormDialogProps,
	model: JobFormModel,
) {
	const {
		form,
		job,
		unavailable,
		schedule,
		preview,
		keepSavedSchedule,
		submitDisabled,
		stale,
		reloadSaved,
		pending,
	} = model;
	return (
		<FormDialog
			form={form}
			isPending={pending}
			requireDirty={!!job}
			submitDisabled={submitDisabled}
			isOpen
			onClose={onClose}
			title={job ? 'Edit job' : 'New job'}
			submitLabel={job ? 'Save' : 'Create job'}
			pendingLabel="Saving…"
			width="form"
		>
			<p className="break-words text-sm text-muted-foreground">
				Runs use the latest saved version of{' '}
				<strong className="font-medium text-foreground">{notebookTitle ?? notebookId}</strong>.{' '}
				{unsaved ? (
					<span role="alert" className="text-destructive">
						You have unsaved changes. Save them first to include them.
					</span>
				) : (
					'Unsaved edits are excluded.'
				)}
			</p>
			{unavailable && (
				<p role="alert" className="text-sm text-destructive">
					Jobs are unavailable on this deployment.
				</p>
			)}
			<form.AppField name="name">
				{(field) => <field.TextField label="Name" placeholder="Nightly refresh" autoFocus />}
			</form.AppField>
			<form.AppField name="schedule">
				{(field) => <JobScheduleEditor value={field.state.value} onChange={field.handleChange} />}
			</form.AppField>
			{keepSavedSchedule ? (
				<output className="text-sm text-muted-foreground">
					This saved schedule has no preview. You can save other changes.
				</output>
			) : (
				schedule &&
				!unavailable && (
					<SchedulePreview
						timezone={schedule.timezone}
						occurrences={preview.data?.occurrences}
						error={preview.error}
						onRetry={preview.retry}
					/>
				)
			)}
			<form.AppField name="inputs">
				{(field) => (
					<DefaultParameters
						value={field.state.value}
						onChange={field.handleChange}
						onBlur={field.handleBlur}
						error={firstError(field.state.meta)}
					/>
				)}
			</form.AppField>
			<form.AppField name="enabled">
				{(field) => (
					<field.SwitchField>
						{(on) => (
							<span className="text-sm">
								{on ? 'Enabled' : 'Disabled — never fires, can still be run manually'}
							</span>
						)}
					</field.SwitchField>
				)}
			</form.AppField>

			{renderJobOptions(model)}
			<JobAccessAlert refreshing={model.refreshing} retryRefresh={model.retryRefresh} />

			{stale && (
				<div role="alert" className="rounded-md border p-3 text-sm">
					<p>This job changed. Reloading replaces your draft.</p>
					<Button isDisabled={pending || model.accessPending} onPress={() => void reloadSaved()}>
						Reload saved job
					</Button>
				</div>
			)}
		</FormDialog>
	);
}

function renderJobOptions({ form, capabilities, overLimit, expandExecution }: JobFormModel) {
	const maxTimeout = capabilities?.jobs?.max_timeout_seconds;
	const defaultTimeout = capabilities?.jobs?.default_timeout_seconds;
	return (
		<>
			<JobSettings
				form={form}
				title="Retries, timeout and overlap"
				expanded={expandExecution}
				summary={({ concurrencyPolicy: policy }) =>
					policy === 'forbid'
						? 'Skip overlaps'
						: policy === 'allow'
							? 'Allow overlaps'
							: 'Choose a policy'
				}
			>
				<div className="grid gap-3 sm:grid-cols-[minmax(12rem,1.2fr)_minmax(0,1fr)_minmax(0,1fr)]">
					<form.AppField name="timeoutSeconds">
						{(field) => (
							<div className="flex flex-col gap-1">
								<field.TextField
									{...(overLimit
										? { isInvalid: true, 'aria-describedby': 'job-timeout-limit' }
										: {})}
									label={
										maxTimeout ? `Timeout (seconds, up to ${maxTimeout})` : 'Timeout (seconds)'
									}
									placeholder={defaultTimeout ? `${defaultTimeout} (default)` : 'default'}
								/>
								{overLimit && (
									<span className="text-xs text-destructive" id="job-timeout-limit" role="alert">
										At most {maxTimeout} seconds
									</span>
								)}
							</div>
						)}
					</form.AppField>
					<form.AppField name="maxRetries">
						{(field) => <field.TextField label="Retries on failure" placeholder="0" />}
					</form.AppField>
					<form.AppField name="backoffSeconds">
						{(field) => <field.TextField label="Retry backoff (seconds)" placeholder="60" />}
					</form.AppField>
				</div>

				<form.AppField name="concurrencyPolicy">
					{(field) => (
						<>
							<field.RadioGroupField
								label="If the previous run is still active"
								options={[
									{
										value: 'forbid',
										label: 'Skip this fire',
										description: 'Record the run as skipped.',
									},
									{
										value: 'allow',
										label: 'Run anyway',
										description: 'Run in a separate sandbox.',
									},
								]}
							/>
							{field.state.value === 'unknown' && (
								<p className="text-xs text-destructive">{UNKNOWN_POLICY}</p>
							)}
						</>
					)}
				</form.AppField>
			</JobSettings>
			{capabilities?.project_alerts?.available && (
				<JobSettings
					form={form}
					title="Project alerts"
					summary={(values) =>
						notificationEvents(values)
							.map((event) => (event === 'failure' ? 'Failure' : 'Success'))
							.join(' and ') || 'Off'
					}
				>
					{alertFields.map(({ name, label }) => (
						<form.AppField key={name} name={name}>
							{(field) => (
								<field.SwitchField>
									{() => <span className="text-sm">{label}</span>}
								</field.SwitchField>
							)}
						</form.AppField>
					))}
					<p className="text-xs text-muted-foreground">
						Sent to project destinations subscribed to job events.
					</p>
				</JobSettings>
			)}
			<JobSettings
				form={form}
				title="App access"
				summary={({ consumerExecution, consumerHistory }) =>
					`${consumerExecution ? 'Can run' : 'Cannot run'} · ${consumerHistory} history`
				}
			>
				<form.AppField name="consumerExecution">
					{(field) => (
						<field.SwitchField>
							{() => <span className="text-sm">Allow app users to run this job</span>}
						</field.SwitchField>
					)}
				</form.AppField>
				<form.AppField name="consumerHistory">
					{(field) => (
						<field.RadioGroupField
							label="Run history"
							options={[
								{
									value: 'private',
									label: 'Private',
									description: 'Only the person who ran the job and editors.',
								},
								{
									value: 'shared',
									label: 'Shared',
									description:
										'App users can see run summaries, metadata and completed parameters.',
								},
							]}
						/>
					)}
				</form.AppField>
			</JobSettings>
			<p className="-mt-2 text-xs text-muted-foreground">
				Editors can run jobs and see all results. Only editors can view logs.
			</p>
		</>
	);
}
