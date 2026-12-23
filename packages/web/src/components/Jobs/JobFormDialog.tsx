import type { ReactNode } from 'react';
import { useSelector } from '@tanstack/react-store';
import { FormDialog, firstError } from '@/components/form';
import { Button } from '@/components/ui/Button';
import { JobAccessAlert } from './JobAccessAlert';
import { JobScheduleEditor, SchedulePreview } from './JobScheduleEditor';
import { DefaultParameters } from './ParameterEditor';
import { UNKNOWN_POLICY, notificationEvents, alertFields } from './jobFormValues';
import type { JobFormValues } from './jobFormValues';
import { useJobForm } from './useJobForm';
import type { JobFormDialogProps } from './useJobForm';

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

type JobFormModel = ReturnType<typeof useJobForm>;

function OpenJobForm(props: JobFormDialogProps) {
	return renderJobDialog(props, useJobForm(props));
}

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
