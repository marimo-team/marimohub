import { useState } from 'react';
import { z } from 'zod';
import { useSearchParams } from 'react-router-dom';
import { History, SlidersHorizontal } from 'lucide-react';
import type { JobRun, ProjectRole } from '@/types';
import { useProjectRuns } from '@/api/projectJobs';
import type { DataTableColumn } from '@/components/ui';
import {
	Button,
	DataTable,
	DialogModal,
	DropdownMenu,
	EmptyState,
	TextField,
} from '@/components/ui';
import { RunStatusChip } from '@/components/Jobs/RunStatusChip';
import { useDisclosure } from '@/hooks/useDisclosure';
import { useNow } from '@/hooks/useNow';
import { RUN_STATUS_LABELS, runDurationMs } from '@/lib/jobs';
import { formatAbsolute, formatElapsed, formatRelative } from '@/lib/time';
import { JobLinks, ProjectJobList, RefreshList, useJobPosition } from './ProjectJobList';

const statuses = [
	'active',
	'queued',
	'provisioning',
	'running',
	'succeeded',
	'failed',
	'timed_out',
	'cancelled',
	'skipped',
] as const;

const statusLabels = { ...RUN_STATUS_LABELS, active: 'Active', all: 'All statuses' };
const statusOptions = (['all', ...statuses] as const).map((id) => ({
	id,
	label: statusLabels[id],
}));
const quickFilterClass =
	'max-md:px-2 aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:text-primary';
const tagKeyPattern = String.raw`[a-zA-Z][a-zA-Z0-9_.\-]{0,63}`;
const MAX_ACTOR_LENGTH = 1024;
const MAX_TAG_LENGTH = 256;

const runFilters = z
	.object({
		status: z.enum(statuses).optional(),
		triggered_by: z.string().min(1).max(MAX_ACTOR_LENGTH).optional(),
		triggered_by_me: z.literal('true').optional(),
		tag_key: z
			.string()
			.regex(new RegExp(`^${tagKeyPattern}$`))
			.optional(),
		tag_value: z.string().max(MAX_TAG_LENGTH).optional(),
	})
	.refine(
		(f) =>
			!(f.triggered_by && f.triggered_by_me) &&
			(f.tag_key === undefined) === (f.tag_value === undefined),
	);

type Filters = z.infer<typeof runFilters>;

function RunFilters({ filters }: { filters: Filters }) {
	const [params, setParams] = useSearchParams();
	const dialog = useDisclosure();
	const [missingKey, setMissingKey] = useState(false);
	const { status, triggered_by: actor, tag_key: tag, tag_value: value } = filters;
	const mine = filters.triggered_by_me === 'true';
	function change(changes: Record<string, string | null>) {
		const next = new URLSearchParams(params);
		for (const [key, v] of Object.entries(changes)) {
			if (v === null) next.delete(key);
			else next.set(key, v);
		}
		setParams(next);
	}
	return (
		<>
			{(['active', 'failed'] as const).map((s) => (
				<Button
					key={s}
					aria-pressed={status === s}
					onPress={() => change({ status: status === s ? null : s })}
					className={quickFilterClass}
				>
					{statusLabels[s]}
				</Button>
			))}
			<Button
				aria-pressed={mine}
				onPress={() => change({ triggered_by_me: mine ? null : 'true', triggered_by: null })}
				className={quickFilterClass}
			>
				Mine
			</Button>
			<DropdownMenu
				label="Filter by status"
				triggerClassName="max-md:px-1"
				triggerLabel={statusLabels[status ?? 'all']}
				selectedKey={status ?? 'all'}
				options={statusOptions}
				onAction={(id) => change({ status: id === 'all' ? null : id })}
			/>
			<Button
				aria-label="Filters"
				onPress={() => {
					setMissingKey(false);
					dialog.open();
				}}
			>
				<SlidersHorizontal className="size-4" />
				<span className="max-md:hidden">Filters</span>
			</Button>
			{actor && (
				<Button className="max-w-full" onPress={() => change({ triggered_by: null })}>
					<span className="truncate">Actor: {actor} ×</span>
				</Button>
			)}
			{tag && (
				<Button className="max-w-full" onPress={() => change({ tag_key: null, tag_value: null })}>
					<span className="truncate">
						{tag}={value} ×
					</span>
				</Button>
			)}
			{(mine || status || actor || tag) && (
				<Button variant="ghost" onPress={() => setParams({})}>
					Clear
				</Button>
			)}
			<DialogModal isOpen={dialog.isOpen} onClose={dialog.close} title="Filter runs">
				<form
					className="space-y-4"
					onSubmit={(e) => {
						e.preventDefault();
						const data = new FormData(e.currentTarget);
						const field = (name: string) => {
							const entry = data.get(name);
							return typeof entry === 'string' ? entry : '';
						};
						const by = field('actor');
						const key = field('key');
						const tagValue = field('value');
						if (!key && tagValue) {
							setMissingKey(true);
							return;
						}
						change({
							triggered_by: by || null,
							triggered_by_me: mine && !by ? 'true' : null,
							tag_key: key || null,
							tag_value: key ? tagValue : null,
						});
						dialog.close();
					}}
				>
					<TextField
						label="Exact user ID"
						name="actor"
						defaultValue={actor}
						maxLength={MAX_ACTOR_LENGTH}
						autoFocus
					/>
					{mine && (
						<p className="text-xs text-muted-foreground">Entering a user ID replaces Mine.</p>
					)}
					<TextField
						label="Tag key"
						name="key"
						error={missingKey ? 'Enter a key for the tag value.' : undefined}
						onChange={() => setMissingKey(false)}
						defaultValue={tag}
						pattern={tagKeyPattern}
						validationBehavior="native"
					/>
					<TextField
						label="Tag value"
						name="value"
						defaultValue={value}
						maxLength={MAX_TAG_LENGTH}
					/>
					<Button type="submit" variant="primary">
						Apply filters
					</Button>
				</form>
			</DialogModal>
		</>
	);
}

export function ProjectRuns({ pid, role }: { pid: string; role: ProjectRole | null }) {
	const [params, setParams] = useSearchParams();
	const parsed = runFilters.safeParse(Object.fromEntries(params));
	if (!parsed.success)
		return (
			<div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
				This link contains invalid run filters.
				<Button onPress={() => setParams({}, { replace: true })}>Clear filters</Button>
			</div>
		);
	return <RunHistory role={role} pid={pid} filters={parsed.data} />;
}

function RunHistory({
	pid,
	filters,
	role,
}: {
	pid: string;
	filters: Filters;
	role: ProjectRole | null;
}) {
	const { anchor, entryKey } = useJobPosition();
	const query = useProjectRuns(pid, filters, entryKey, anchor?.run, role);
	const filtered = Object.keys(filters).length > 0;
	const now = useNow(10_000);
	return (
		<>
			<div className="mb-4 flex flex-wrap items-center gap-2 max-md:gap-1">
				<RunFilters filters={filters} />
				<div className="ml-auto">
					<RefreshList query={query} />
				</div>
			</div>
			<ProjectJobList
				query={query}
				noun="runs"
				empty={
					<EmptyState
						icon={<History />}
						message={filtered ? 'No matching runs' : 'No runs yet'}
						description={
							filtered
								? 'Try changing the filters.'
								: 'Runs from jobs you can access will appear here.'
						}
					/>
				}
			>
				{query.items.length > 0 && (
					<DataTable
						label="Project runs"
						items={query.items}
						getRowKey={(run) => run.run_id}
						rowClassName={() => 'has-[a[aria-current]]:bg-accent/60'}
						columns={runColumns(pid, now)}
					/>
				)}
			</ProjectJobList>
		</>
	);
}

function runColumns(pid: string, now: number): DataTableColumn<JobRun>[] {
	return [
		{
			id: 'job',
			header: 'Job / notebook',
			cell: (run) => (
				<>
					<JobLinks pid={pid} item={run} />
					<p className="mt-1 truncate text-xs text-muted-foreground md:hidden">
						{run.triggered_by || (run.trigger === 'schedule' ? 'Schedule' : run.trigger)} · Attempt{' '}
						{run.attempt}
					</p>
				</>
			),
		},
		{
			id: 'status',
			header: 'Status',
			className: 'w-32 max-md:w-28',
			cell: (run) => (
				<>
					<RunStatusChip run={run} />
					<p
						className="mt-1 text-xs text-muted-foreground md:hidden"
						title={formatAbsolute(run.queued_at)}
					>
						{formatRelative(run.queued_at, now)}
					</p>
				</>
			),
		},
		{
			id: 'actor',
			header: 'Trigger',
			className: 'max-md:hidden w-1/5',
			cell: (run) => (
				<div className="truncate text-xs" title={run.triggered_by}>
					<span className="capitalize">{run.trigger}</span>
					{run.triggered_by && <p className="truncate text-muted-foreground">{run.triggered_by}</p>}
				</div>
			),
		},
		{
			id: 'queued',
			header: 'Queued',
			className: 'max-md:hidden w-32 text-xs',
			cell: (run) => (
				<time title={formatAbsolute(run.queued_at)} dateTime={run.queued_at}>
					{formatRelative(run.queued_at, now)}
				</time>
			),
		},
		{
			id: 'duration',
			header: 'Duration',
			className: 'max-lg:hidden w-24 text-xs tabular-nums',
			cell: (run) => {
				const ms = runDurationMs(run, now);
				return ms === null ? '—' : formatElapsed(ms);
			},
		},
		{
			id: 'attempt',
			header: 'Attempt',
			className: 'max-md:hidden w-20 text-xs tabular-nums',
			cell: (run) => run.attempt,
		},
	];
}
