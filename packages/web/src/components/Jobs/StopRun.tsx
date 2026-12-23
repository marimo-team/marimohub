import { useState } from 'react';
import { useCancelJobRun } from '@/api/jobRunMutations';
import { Button, FormDialog } from '@/components/ui';
import { errorMessage } from '@/lib/errors';
import type { JobRun } from '@/types';
import { JobAccessAlert } from './JobAccessAlert';
import type { JobAccess } from './JobAccessAlert';

export function StopRun({ run, access }: { run: JobRun; access: JobAccess }) {
	const { refreshing, retryRefresh } = access;
	const blocked = refreshing || !!retryRefresh;
	const [mode, setMode] = useState<'stop' | 'cancel'>();
	const [grace, setGrace] = useState('30');
	const [error, setError] = useState('');
	const cancel = useCancelJobRun(run.project_id, run.notebook_id);
	const graceful = mode === 'stop';
	const label = graceful ? 'Request stop' : 'Cancel immediately';
	const close = () => {
		setMode(undefined);
		setError('');
	};
	const canStop = run.status === 'running' && !run.stop_request;
	if (graceful && !canStop) close();
	return (
		<>
			{canStop && (
				<Button size="sm" onPress={() => setMode('stop')}>
					Request stop
				</Button>
			)}
			<Button
				variant="ghost"
				size="sm"
				className="text-destructive"
				onPress={() => setMode('cancel')}
			>
				Cancel immediately
			</Button>
			<FormDialog
				isOpen={!!mode}
				submitDisabled={blocked}
				title={label}
				onClose={close}
				submitLabel={label}
				cancelLabel="Keep running"
				submitVariant="danger"
				isPending={cancel.isPending}
				onSubmit={() => {
					if (!mode || blocked || cancel.isPending) return;
					cancel.mutate(
						{
							jobId: run.job_id,
							runId: run.run_id,
							graceSeconds: graceful ? Number(grace) : undefined,
						},
						{ onSuccess: close, onError: (err) => setError(errorMessage(err)) },
					);
				}}
			>
				<p className="text-sm">
					{graceful
						? 'Give the notebook time to respond before cancellation. The execution deadline may shorten this period.'
						: 'Cancel this attempt without waiting for the notebook to respond?'}{' '}
					Results may be lost. If the run finishes first, its result stands.
				</p>
				{graceful && (
					<label className="text-xs">
						Grace period (1–300 seconds)
						<input
							className="mt-1 block w-full rounded-md border bg-background p-2"
							aria-label="Grace period (1–300 seconds)"
							type="number"
							min={1}
							max={300}
							required
							value={grace}
							onChange={(e) => setGrace(e.target.value)}
						/>
					</label>
				)}
				<JobAccessAlert {...access} />
				{error && (
					<p className="text-xs text-destructive" role="alert">
						{error}
					</p>
				)}
			</FormDialog>
		</>
	);
}
