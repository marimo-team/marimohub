import { Button } from '@/components/ui';
import type { RunHistory } from '@/api/jobRuns';
import { useNow } from '@/hooks/useNow';
import { hasLiveDuration, runDurationMs } from '@/lib/jobs';
import { formatAbsolute, formatElapsed, formatRelative } from '@/lib/time';
import { cn } from '@/lib/utils';
import type { JobRun } from '@/types';
import { RunStatusChip } from './RunStatusChip';

export function LoadMoreRuns({ history, label }: { history: RunHistory; label: string }) {
	if (!history.hasNextPage) return null;
	return (
		<Button
			size="sm"
			isDisabled={history.isFetchingNextPage}
			onPress={() => void history.fetchNextPage()}
		>
			{history.isFetchingNextPage ? 'Loading…' : label}
		</Button>
	);
}

interface RunTableProps {
	runs: JobRun[];
	selectedRunId: string | null;
	onSelect: (run: JobRun) => void;
}

export function RunTable({ runs, selectedRunId, onSelect }: RunTableProps) {
	const now = useNow(runs.some(hasLiveDuration) ? 1000 : null);
	if (runs.length === 0) {
		return <p className="text-xs text-muted-foreground">No runs yet.</p>;
	}
	return (
		<table className="w-full text-xs">
			<thead className="text-left text-muted-foreground">
				<tr className="border-b">
					<th className="py-1.5 pr-3 font-medium">Status</th>
					<th className="py-1.5 pr-3 font-medium max-md:hidden">Trigger</th>
					<th className="py-1.5 pr-3 font-medium">Queued</th>
					<th className="py-1.5 pr-3 font-medium">Duration</th>
					<th className="py-1.5 font-medium">Attempt</th>
				</tr>
			</thead>
			<tbody>
				{runs.map((run) => {
					const duration = runDurationMs(run, now);
					return (
						<tr
							key={run.run_id}
							data-testid="run-row"
							className={cn(
								'relative cursor-pointer border-b transition-colors hover:bg-muted/50',
								run.run_id === selectedRunId && 'bg-muted',
							)}
						>
							<td className="py-1.5 pr-3">
								<button
									type="button"
									aria-label={`Open run ${run.run_id}`}
									aria-pressed={run.run_id === selectedRunId}
									onClick={() => onSelect(run)}
									className="absolute inset-0 z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
								/>
								<RunStatusChip run={run} />
							</td>
							<td className="py-1.5 pr-3 capitalize max-md:hidden">{run.trigger}</td>
							<td className="py-1.5 pr-3 tabular-nums" title={formatAbsolute(run.queued_at)}>
								{formatRelative(run.queued_at)}
							</td>
							<td className="py-1.5 pr-3 tabular-nums">
								{duration === null ? '—' : formatElapsed(duration)}
							</td>
							<td className="py-1.5 tabular-nums">{run.attempt}</td>
						</tr>
					);
				})}
			</tbody>
		</table>
	);
}
