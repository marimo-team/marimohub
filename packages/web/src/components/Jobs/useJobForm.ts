import { useState } from 'react';
import { useSelector } from '@tanstack/react-store';
import { toast } from 'sonner';
import { useCapabilitiesQuery, useCreateJob, useUpdateJob } from '@/api/hooks';
import { useJobSchedulePreview, useSavedJob } from '@/api/jobSchedule';
import { jobKeys } from '@/api/queryKeys';
import { useInvalidate } from '@/api/mutation';
import { isApiErrorCode } from '@/api/request';
import { schemaValidators, useAppForm } from '@/components/form';
import { toastError } from '@/lib/errors';
import type { Job } from '@/types';
import type { JobAccess } from './JobAccessAlert';
import {
	jobFormSchema,
	seedValues,
	toCreateBody,
	toUpdateBody,
	sameSchedule,
} from './jobFormValues';
import { toJobSchedule } from './scheduleDraft';

export interface JobFormDialogProps extends Partial<JobAccess> {
	isOpen: boolean;
	onClose: () => void;
	projectId: string;
	notebookId: string;
	notebookTitle?: string;
	unsaved?: boolean;
	job?: Job | null;
	initialJob?: Job;
	onSaved?: (job: Job) => void;
}

export function useJobForm({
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
