import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react';
import { History } from 'lucide-react';
import { toast } from 'sonner';
import { ApiRequestError } from '@/api/client';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { integrationComparisonOptions, lostHistoryAccess } from '@/api/integrationHistory';
import { integrationVersionsKey, useIntegrationVersions, useUpdateIntegration } from '@/api/hooks';
import type { IntegrationsScope } from '@/api/hooks';
import { Button, DialogModal, Skeleton } from '@/components/ui';
import { isSkillList, sameSkill } from '@/lib/agentSkills';
import type { Skill } from '@/lib/agentSkills';
import { cn } from '@/lib/utils';
import { SupportingFiles } from './SupportingFiles';
import { skillErrors } from './skillValidation';
import type { SkillChange } from './skillHistory';
import { restoreSkill, skillChanges } from './skillHistory';

const VersionDiffView = lazy(() => import('@/components/Notebook/VersionDiffView'));

export interface HistoryContext {
	scope: IntegrationsScope;
	id: string;
	version: number;
	updatedAt: string;
	etag: string;
	config: Record<string, unknown>;
	skills: Skill[];
	dirty: boolean;
	restoreState: 'checking' | 'blocked' | 'ready';
	checkOwners: () => Promise<ReadonlyMap<string, string>>;
	onDone: (saved: { id: string; current_version: number }, skills: Skill[]) => void;
}

interface Props {
	history: HistoryContext;
	initialName?: string;
	taken?: ReadonlyMap<string, string>;
	onClose: () => void;
}

interface RestorePreview {
	change: SkillChange;
	source: Skill;
}

interface ReviewQuery {
	key: readonly unknown[];
	result: { data: unknown; error: unknown };
}

function useRestoreGuard(review: RestorePreview | undefined, queries: ReviewQuery[]) {
	const client = useQueryClient();
	const active = useRef<RestorePreview>(undefined);
	useLayoutEffect(() => {
		active.current = review;
		return () => {
			active.current = undefined;
		};
	}, [review]);

	// A focus refresh can reach the cache before React commits the new review.
	return () =>
		review !== undefined &&
		active.current === review &&
		queries.every(({ key, result }) => {
			const state = client.getQueryState(key);
			return (
				state?.fetchStatus === 'idle' && state.data === result.data && state.error === result.error
			);
		});
}

export function SkillHistoryButton(props: Omit<Props, 'onClose'>) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<Button
				type="button"
				size="sm"
				variant="ghost"
				className="disabled:pointer-events-none"
				isDisabled={props.history.scope === 'org' && props.history.restoreState !== 'ready'}
				onPress={() => setOpen(true)}
			>
				<History className="size-4" aria-hidden /> History
			</Button>
			{open && <SkillHistoryDialog {...props} onClose={() => setOpen(false)} />}
		</>
	);
}

function SkillHistoryDialog({ history, initialName, taken, onClose }: Props) {
	const { scope, id, version, etag, config, skills, dirty, checkOwners, onDone } = history;
	const query = useIntegrationVersions(scope, id);
	const update = useUpdateIntegration(scope, { suppressErrorToast: true });
	const [selectedName, setName] = useState(initialName);
	const [selectedVersion, setVersion] = useState<number>();
	// A conflict refetch can push the reviewed version off the loaded pages.
	const [preview, setPreview] = useState<RestorePreview>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [denied, setDenied] = useState(false);

	const records = query.data?.pages.flatMap((page) => page.items) ?? [];
	const names = [
		...new Set([
			...skills.map((s) => s.name),
			...records.flatMap((v) => v.skill_index?.map((s) => s.name) ?? []),
		]),
	];
	const name =
		preview?.source.name ??
		(selectedName && names.includes(selectedName) ? selectedName : names[0]);
	const current = skills.find((s) => s.name === name);
	const { changes, incomplete } = skillChanges(records, name, query.hasNextPage);
	const loadedChange = changes.find((c) => c.record.version === selectedVersion);
	const change = loadedChange ?? preview?.change;

	const lostIndex = records.some((record) => record.skill_index === undefined);
	const pageFailed = query.isFetchNextPageError && !lostHistoryAccess(query.error);
	const historyFailed = query.isError && !pageFailed;
	const canRead = query.isFetchedAfterMount && !denied && !lostIndex && !historyFailed;
	const selected = canRead ? change?.record.version : undefined;
	const removed = change?.kind === 'Removed';
	const previous = selected && (removed || change?.kind === 'Edited') ? selected - 1 : undefined;
	const historical = selected && selected < version && !removed ? selected : undefined;
	const versions = [previous, historical].filter((v) => v !== undefined);
	const queries = versions.map((v) => integrationComparisonOptions(scope, id, v, etag));
	const requests = useQueries({ queries });
	const reviewed = [
		{ key: integrationVersionsKey(scope, id), result: query },
		...queries.map(({ queryKey }, index) => ({ key: queryKey, result: requests[index] })),
	];

	const predecessor = previous ? requests[0] : undefined;
	const revision = historical ? requests.at(-1) : undefined;
	const loading = requests.some(
		(request) => request.isPending || (!request.isFetchedAfterMount && request.isFetching),
	);
	const savedSkill = (request: typeof revision) => {
		const saved = request?.isSuccess ? request.data.selected?.skills : undefined;
		return isSkillList(saved) ? saved.find((skill) => skill.name === name) : undefined;
	};
	const before = savedSkill(predecessor);
	const after = selected === version ? current : savedSkill(revision);
	const source = preview?.source ?? after;
	const priorError = predecessor?.error;
	const fallback =
		change?.kind === 'Edited' &&
		!!after &&
		priorError instanceof ApiRequestError &&
		priorError.status === 422 &&
		priorError.code === 'VALIDATION_ERROR';
	const unavailable = (!removed && !after) || (previous !== undefined && !before && !fallback);

	const next = source && restoreSkill(skills, source);
	const stale =
		records[0]?.version > version ||
		requests.some(
			({ data }) =>
				data && (data.current_version !== version || data.updated_at !== history.updatedAt),
		) ||
		(update.error instanceof ApiRequestError && update.error.status === 412);
	const missingHead = records[0]?.version !== version;
	if (!denied && (lostIndex || requests.some((request) => lostHistoryAccess(request.error))))
		setDenied(true);

	function restoreBlock(owners?: ReadonlyMap<string, string>) {
		if (dirty) return 'Save or discard your draft before restoring a skill.';
		if (stale) return 'This integration changed. Reopen the editor to review the latest version.';
		if (history.restoreState === 'blocked')
			return 'Review the integration in the editor before restoring.';
		if (preview && (!loadedChange || unavailable || !sameSkill(preview.source, after)))
			return 'Could not verify this version. Reopen history before restoring.';
		if (current && change?.nameReused)
			return 'This name was reused. Rename the current skill before restoring the older one.';
		if (current && (change?.newerGap || missingHead))
			return 'Missing versions prevent checking for name reuse. Rename the current skill before restoring.';
		return next && Object.values(skillErrors(next, owners))[0];
	}

	const problem = error ?? restoreBlock(taken);
	const checking = history.restoreState === 'checking';
	const blocked =
		checking ||
		!!problem ||
		unavailable ||
		!canRead ||
		reviewed.some(({ result }) => result.fetchStatus !== 'idle');
	const stillValid = useRestoreGuard(blocked ? undefined : preview, reviewed);
	const notice = problem ? (
		<p role="alert" className={preview ? 'text-destructive' : 'text-amber-700 dark:text-amber-400'}>
			{problem}
		</p>
	) : checking ? (
		<output>Checking project impact…</output>
	) : null;

	const restore = async () => {
		if (busy || blocked || !preview || !change || !next) return;
		setBusy(true);
		try {
			const owners = await checkOwners();
			if (!stillValid()) return;
			const conflict = restoreBlock(owners);
			if (conflict) {
				setError(conflict);
				return;
			}
			const saved = await update.mutateAsync({
				id,
				etag,
				config: { ...config, skills: next },
				change_note: `Restored skill from v${change.record.version}`,
			});
			toast.success(`Restored ${name} from v${change.record.version}`);
			onDone(saved, next);
		} catch (e) {
			if (lostHistoryAccess(e)) {
				setPreview(undefined);
				setDenied(true);
			} else if (e instanceof ApiRequestError && e.status === 422) {
				setError(e.message);
			} else if (!(e instanceof ApiRequestError && e.status === 412)) {
				setError(
					'Could not restore this skill. Reopen the editor to check the settings and skill names.',
				);
			}
		}
	};
	return (
		<DialogModal
			isOpen
			title={preview ? 'Review skill restore' : 'Skill history'}
			width={denied ? 'sm' : preview ? 'form' : 'xl'}
			isDismissable={!busy}
			onClose={onClose}
		>
			<div className="space-y-4 text-sm">
				{denied ? (
					<p role="alert">The integration is gone or you no longer have access.</p>
				) : !query.isFetchedAfterMount ? (
					<Skeleton className="h-40" />
				) : historyFailed ? (
					<p role="alert">Could not load skill history. Check your access and reopen the editor.</p>
				) : preview ? (
					<>
						<SkillRestoreSummary preview={preview} current={current} fallback={fallback} />
						{notice}
						<div className="flex justify-end gap-2">
							<Button
								type="button"
								isDisabled={busy}
								onPress={() => {
									setPreview(undefined);
									setError(undefined);
								}}
							>
								Back
							</Button>
							<Button
								type="button"
								variant="primary"
								isDisabled={busy || blocked}
								onPress={() => void restore().finally(() => setBusy(false))}
							>
								{busy ? 'Restoring…' : 'Restore skill'}
							</Button>
						</div>
					</>
				) : (
					<>
						<div className="flex flex-wrap items-center gap-3">
							{names.length > 0 && (
								<select
									aria-label="Skill history name"
									className="max-w-full rounded-md border bg-background px-3 py-2 font-medium"
									value={name ?? ''}
									onChange={(event) => {
										setName(event.target.value);
										setVersion(undefined);
									}}
								>
									{names.map((n) => (
										<option key={n} value={n}>
											{n}
											{skills.some((s) => s.name === n) ? '' : ' (removed)'}
										</option>
									))}
								</select>
							)}
							<p className="text-xs text-muted-foreground">
								History follows exact names. Renames appear as a removal and an addition.
							</p>
						</div>
						{(incomplete || missingHead) && (
							<output>
								Some versions are missing. Snapshots show the saved files without a diff or author.
							</output>
						)}
						{notice}
						<div className="grid gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
							<div className="max-h-48 space-y-1 overflow-auto md:max-h-[52dvh]">
								{changes.map((item) => {
									const { record } = item;
									const label = item === change && fallback ? 'Snapshot' : item.kind;
									return (
										<button
											type="button"
											key={record.version}
											aria-pressed={item === change}
											className={cn(
												'block w-full cursor-pointer rounded-md border border-transparent p-3 text-left hover:bg-muted',
												item === change && 'border-border bg-muted',
											)}
											onClick={() => setVersion(record.version)}
										>
											<span className="block font-medium">
												v{record.version} · {label}
											</span>
											<time
												className="block text-xs text-muted-foreground"
												dateTime={record.created_at}
											>
												{new Date(record.created_at).toLocaleString()}
											</time>
											<span className="block text-xs wrap-anywhere text-muted-foreground">
												{label === 'Snapshot' || !record.created_by
													? 'Unknown author'
													: record.created_by}
											</span>
										</button>
									);
								})}
								{pageFailed && (
									<p role="alert" className="text-xs text-destructive">
										Could not load older versions. Try again.
									</p>
								)}
								{query.hasNextPage && (
									<Button
										type="button"
										size="sm"
										isDisabled={query.isFetchingNextPage}
										onPress={() => void query.fetchNextPage()}
									>
										Load older versions
									</Button>
								)}
							</div>
							{change && loading ? (
								<Skeleton className="h-40" />
							) : change && unavailable ? (
								<p role="alert">
									Could not load this change. Select another version or reopen history.
								</p>
							) : change ? (
								<SkillChangeDetails
									change={change}
									current={current}
									source={source}
									before={before}
									fallback={fallback}
									blocked={blocked}
									onPreview={setPreview}
								/>
							) : (
								<p>
									{names.length === 0
										? 'No skills found in the loaded versions.'
										: changes.length > 0
											? 'Select a version to review this skill.'
											: 'No changes found for this skill in the loaded versions.'}
								</p>
							)}
						</div>
					</>
				)}
			</div>
		</DialogModal>
	);
}

function SkillRestoreSummary({
	preview: { change, source },
	current,
	fallback,
}: {
	preview: RestorePreview;
	current?: Skill;
	fallback: boolean;
}) {
	return (
		<>
			<p>
				{current ? 'Replace' : 'Recreate'} <strong>{source.name}</strong> from{' '}
				<strong>v{change.record.version}</strong> in a new integration version. All other skills and
				settings stay unchanged.
			</p>
			{fallback && <p>You’re restoring a snapshot because the previous version is unreadable.</p>}
			{!current && <p>If you renamed this skill, the new name stays in place.</p>}
			<pre
				aria-label="Full SKILL.md"
				className="max-h-[50dvh] overflow-auto rounded-md border bg-muted/40 p-4 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere"
			>
				{source.content || '(Empty file)'}
			</pre>
			<SupportingFiles files={source.files} previous={current?.files ?? []} />
			{current?.files && !source.files && <p>This version removes all supporting files.</p>}
		</>
	);
}

function SkillChangeDetails({
	change,
	current,
	source,
	before,
	fallback,
	blocked,
	onPreview,
}: {
	change: SkillChange;
	current?: Skill;
	source?: Skill;
	before?: Skill;
	fallback: boolean;
	blocked: boolean;
	onPreview: (preview: RestorePreview) => void;
}) {
	const { record } = change;
	const kind = fallback ? 'Snapshot' : change.kind;
	return (
		<div className="min-w-0 space-y-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h3 className="font-medium">
					SKILL.md · {kind === 'Edited' && `v${record.version - 1} → `}v{record.version}
				</h3>
				{source &&
					(sameSkill(source, current) ? (
						<span className="text-xs text-muted-foreground">Matches current skill</span>
					) : (
						<Button
							type="button"
							variant="primary"
							size="sm"
							isDisabled={blocked}
							onPress={() => onPreview({ change, source })}
						>
							Preview restore
						</Button>
					))}
			</div>
			{fallback && (
				<p>
					Snapshot only. Version {record.version - 1} could not be read, so the changes and author
					are unknown.
				</p>
			)}
			<SupportingFiles files={source?.files} previous={before ? (before.files ?? []) : undefined} />
			{record.change_note && (
				<p className="text-xs wrap-anywhere text-muted-foreground">
					Version note · {record.change_note}
				</p>
			)}
			{!source && <p>Removed or renamed. Select an earlier version to recreate this name.</p>}
			{kind === 'Edited' && source?.content === before?.content ? (
				<p className="text-xs text-muted-foreground">SKILL.md is unchanged.</p>
			) : kind === 'Snapshot' || !(source?.content || before?.content) ? (
				<pre className="max-h-72 overflow-auto whitespace-pre-wrap wrap-anywhere">
					{source?.content || '(Empty file)'}
				</pre>
			) : (
				<div className="h-[42dvh]">
					<Suspense fallback={<Skeleton className="h-full" />}>
						<VersionDiffView
							fileName="SKILL.md"
							oldCode={before?.content ?? ''}
							newCode={source?.content ?? ''}
						/>
					</Suspense>
				</div>
			)}
		</div>
	);
}
