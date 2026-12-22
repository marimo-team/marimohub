import { SupportingFiles } from './SupportingFiles';
import { lazy, Suspense, useState } from 'react';
import { History } from 'lucide-react';
import { toast } from 'sonner';
import { ApiRequestError } from '@/api/client';
import { useSkillHistory, useUpdateIntegration } from '@/api/hooks';
import type { IntegrationsScope } from '@/api/hooks';
import { Button, DialogModal, Skeleton } from '@/components/ui';
import { sameSkill } from '@/lib/agentSkills';
import type { Skill } from '@/lib/agentSkills';
import { skillErrors } from './skillValidation';
import { cn } from '@/lib/utils';
import type { SkillChange } from './skillHistory';
import { restoreSkill, skillChanges } from './skillHistory';

const VersionDiffView = lazy(() => import('@/components/Notebook/VersionDiffView'));

export interface HistoryContext {
	scope: IntegrationsScope;
	id: string;
	version: number;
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

function accessLost(error: unknown) {
	return (
		error instanceof ApiRequestError &&
		(error.status === 401 || error.status === 403 || error.status === 404)
	);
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
	const query = useSkillHistory(scope, id);
	const update = useUpdateIntegration(scope, { suppressErrorToast: true });
	const [selectedName, setName] = useState(initialName);
	const [selectedVersion, setVersion] = useState<number>();
	// A conflict refetch can push the reviewed version off the loaded pages.
	const [preview, setPreview] = useState<SkillChange>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [denied, setDenied] = useState(false);
	const records = query.data?.pages.flatMap((page) => page.items) ?? [];
	const names = [
		...new Set([
			...skills.map((s) => s.name),
			...records.flatMap((v) => v.skills?.map((s) => s.name) ?? []),
		]),
	];
	const name =
		preview?.after?.name ??
		(selectedName && names.includes(selectedName) ? selectedName : names[0]);
	const current = skills.find((s) => s.name === name);
	const { changes, incomplete } = skillChanges(records, name, query.hasNextPage);
	const change = preview ?? changes.find((c) => c.record.version === selectedVersion) ?? changes[0];
	const source = change?.after;
	const next = source && restoreSkill(skills, source);
	const stale =
		records[0]?.version > version ||
		(update.error instanceof ApiRequestError && update.error.status === 412);
	const pageFailed = query.isFetchNextPageError && !accessLost(query.error);
	const missingHead = records[0]?.version < version;
	const restoreBlock = (owners?: ReadonlyMap<string, string>) => {
		if (dirty) return 'Save or discard your draft before restoring a skill.';
		if (stale) return 'This integration changed. Reopen the editor to review the latest version.';
		if (history.restoreState === 'blocked')
			return 'Review the integration in the editor before restoring.';
		if (current && change?.nameReused)
			return 'This name was reused after removal. Rename the current skill before restoring the older one.';
		if (current && (change?.newerGap || missingHead))
			return 'Missing versions prevent checking whether this name was reused. Rename the current skill before restoring the older one.';
		return next && Object.values(skillErrors(next, owners))[0];
	};
	const problem = error ?? restoreBlock(taken);
	const checking = history.restoreState === 'checking';
	const blocked = checking || !!problem;
	const notice = problem ? (
		<p role="alert" className={preview ? 'text-destructive' : 'text-amber-700 dark:text-amber-400'}>
			{problem}
		</p>
	) : checking ? (
		<output>Checking project impact…</output>
	) : null;
	const restore = async () => {
		if (busy || blocked || !preview || !next) return;
		setBusy(true);
		try {
			const conflict = restoreBlock(await checkOwners());
			if (conflict) {
				setError(conflict);
				return;
			}
			const saved = await update.mutateAsync({
				id,
				etag,
				config: { ...config, skills: next },
				change_note: `Restored skill ${name} from v${change.record.version}`,
			});
			toast.success(`Restored ${name} from v${change.record.version}`);
			onDone(saved, next);
		} catch (e) {
			if (accessLost(e)) {
				setPreview(undefined);
				setDenied(true);
			} else if (e instanceof ApiRequestError && e.status === 422) {
				setError(e.message);
			} else if (!(e instanceof ApiRequestError && e.status === 412)) {
				setError(
					'Could not restore this skill. Reopen the editor to check the latest settings and skill names.',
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
				) : query.isError && !pageFailed ? (
					<p role="alert">Could not load skill history. Check your access and reopen the editor.</p>
				) : preview && source ? (
					<>
						<p>
							{current ? 'Replace' : 'Recreate'} <strong>{name}</strong> from{' '}
							<strong>v{change.record.version}</strong> in a new integration version. All other
							skills and settings stay unchanged.
						</p>
						{!current && <p>If you renamed this skill, the new name stays in place.</p>}
						<pre
							aria-label="Full SKILL.md"
							className="max-h-[50dvh] overflow-auto rounded-md border bg-muted/40 p-4 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere"
						>
							{source.content || '(Empty file)'}
						</pre>
						<SupportingFiles files={source.files} previous={current?.files ?? []} />
						{current?.files && !source.files && <p>This version removes all supporting files.</p>}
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
						{(incomplete || records.length === 0 || missingHead) && (
							<output>
								Some versions are missing. A snapshot shows the saved file, but we can’t tell who
								changed it.
							</output>
						)}
						{notice}
						<div className="grid gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
							<div className="max-h-48 space-y-1 overflow-auto md:max-h-[52dvh]">
								{changes.map((item) => {
									const { record, kind } = item;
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
												v{record.version} · {kind}
											</span>
											<time
												className="block text-xs text-muted-foreground"
												dateTime={record.created_at}
											>
												{new Date(record.created_at).toLocaleString()}
											</time>
											<span className="block text-xs wrap-anywhere text-muted-foreground">
												{kind === 'Snapshot' || !record.created_by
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
							{change ? (
								<div className="min-w-0 space-y-3">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<h3 className="font-medium">
											SKILL.md · {change.kind === 'Edited' && `v${change.record.version - 1} → `}v
											{change.record.version}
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
													onPress={() => setPreview(change)}
												>
													Preview restore
												</Button>
											))}
									</div>
									<SupportingFiles
										files={source?.files}
										previous={change.kind === 'Edited' ? (change.before?.files ?? []) : undefined}
									/>
									{change.record.change_note && (
										<p className="text-xs wrap-anywhere text-muted-foreground">
											Version note · {change.record.change_note}
										</p>
									)}
									{!source && (
										<p>Removed or renamed. Select an earlier version to recreate this name.</p>
									)}
									{change.kind === 'Edited' && source?.content === change.before?.content ? (
										<p className="text-xs text-muted-foreground">SKILL.md is unchanged.</p>
									) : change.kind === 'Snapshot' || !(source?.content || change.before?.content) ? (
										<pre className="max-h-72 overflow-auto whitespace-pre-wrap wrap-anywhere">
											{source?.content || '(Empty file)'}
										</pre>
									) : (
										<div className="h-[42dvh]">
											<Suspense fallback={<Skeleton className="h-full" />}>
												<VersionDiffView
													fileName="SKILL.md"
													oldCode={change.before?.content ?? ''}
													newCode={source?.content ?? ''}
												/>
											</Suspense>
										</div>
									)}
								</div>
							) : (
								<p>
									{names.length === 0
										? 'No skills found in the loaded versions.'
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
