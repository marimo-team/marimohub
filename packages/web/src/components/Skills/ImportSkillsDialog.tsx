import { SupportingFiles } from './SupportingFiles';
import { useRef, useState } from 'react';
import { FileText, FolderOpen, TriangleAlert, Upload } from 'lucide-react';
import { Button, DialogModal, TextField } from '@/components/ui';
import { MAX_SKILLS } from '@/lib/agentSkills';
import type { Skill } from '@/lib/agentSkills';
import { cn } from '@/lib/utils';
import { discoverSkills } from './discoverSkills';
import type { Discovery } from './discoverSkills';
import { planImport } from './planImport';
import type { ImportChoice } from './planImport';

const statusColors = {
	New: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
	Invalid: 'bg-destructive/10 text-destructive',
	Conflict: 'bg-amber-500/10 text-amber-700 dark:text-amber-400',
	Unchanged: 'bg-muted text-muted-foreground',
};

interface Props {
	skills: readonly Skill[];
	taken?: ReadonlyMap<string, string>;
	onClose: () => void;
	onImport: (skills: Skill[]) => void;
}

export function ImportSkillsButton({
	defaultOpen = false,
	...props
}: Omit<Props, 'onClose'> & { defaultOpen?: boolean }) {
	const [open, setOpen] = useState(defaultOpen);
	return (
		<>
			<Button
				className="ml-auto max-sm:px-1.5"
				type="button"
				size="sm"
				onPress={() => setOpen(true)}
			>
				<Upload className="size-4" aria-hidden /> Import skills
			</Button>
			{open && <ImportSkillsDialog {...props} onClose={() => setOpen(false)} />}
		</>
	);
}

export function ImportSkillsDialog({ skills, taken, onClose, onImport }: Props) {
	const folder = useRef<HTMLInputElement>(null);
	const file = useRef<HTMLInputElement>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [result, setResult] = useState<Discovery>();
	const [choices, setChoices] = useState<Record<string, ImportChoice>>({});
	const choose = async (input: HTMLInputElement) => {
		if (!input.files?.length) return;
		setBusy(true);
		setResult(undefined);
		setError(undefined);
		setChoices({});
		try {
			const discovery = await discoverSkills(input.files);
			setResult(discovery);
			if (discovery.sources.length === 0)
				setError('No skills found. Choose SKILL.md or a folder containing skills.');
		} catch (e) {
			setError(e instanceof Error ? e.message : 'Could not read selection.');
		}
		input.value = '';
		setBusy(false);
	};
	const { rows, count, next, overflow, oversized } = planImport(
		result?.sources ?? [],
		choices,
		skills,
		taken,
	);
	const update = (path: string, change: ImportChoice) =>
		setChoices({ ...choices, [path]: { ...choices[path], ...change } });
	const select = (all: boolean) =>
		setChoices(
			Object.fromEntries(
				rows.map(({ source, choice, selectable, canReplace }) => [
					source.path,
					{
						...choice,
						selected: all && selectable && (!canReplace || choice.replace === true),
						replace: all && choice.replace,
						selectedBeforeRename: all && choice.selectedBeforeRename,
					},
				]),
			),
		);
	return (
		<DialogModal
			isOpen
			title="Import skills"
			width="form"
			onClose={onClose}
			contentClassName="flex flex-col overflow-hidden p-0"
		>
			<div className="space-y-4 overflow-y-auto p-5 text-sm">
				<div className="flex flex-wrap items-center gap-2">
					<input
						type="file"
						hidden
						ref={(element) => {
							folder.current = element;
							element?.setAttribute('webkitdirectory', '');
						}}
						aria-label="Skill folder"
						onChange={(e) => void choose(e.currentTarget)}
					/>
					<input
						type="file"
						hidden
						ref={file}
						accept=".md"
						aria-label="Skill file"
						onChange={(e) => void choose(e.currentTarget)}
					/>
					{'webkitdirectory' in HTMLInputElement.prototype && (
						<Button type="button" isDisabled={busy} onPress={() => folder.current?.click()}>
							<FolderOpen className="size-4" />
							Choose folder
						</Button>
					)}
					<Button type="button" isDisabled={busy} onPress={() => file.current?.click()}>
						<FileText className="size-4" />
						Choose SKILL.md
					</Button>
					<span className="ml-auto text-xs text-muted-foreground">
						{MAX_SKILLS - skills.length} of {MAX_SKILLS} slots available
					</span>
				</div>
				{rows.length === 0 && (
					<p className="text-muted-foreground">
						Choose a skill folder, a skills directory, a Claude Code plugin or a collection of
						plugins.
					</p>
				)}
				<p className="flex gap-2 rounded-md bg-muted p-3 text-xs leading-5">
					<TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" />
					Review SKILL.md and files in references/, assets/ and scripts/ for secrets before sharing.
					Other files are skipped.
				</p>
				{busy && <output>Reading skills…</output>}
				{error && (
					<p role="alert" className="text-destructive">
						{error}
					</p>
				)}
				{result?.warnings.map((warning) => (
					<p key={warning} className="text-xs wrap-anywhere text-amber-700 dark:text-amber-400">
						{warning}
					</p>
				))}
				{rows.length > 0 && (
					<div className="overflow-hidden rounded-lg border">
						<div className="flex items-center gap-1 bg-muted/40 px-3 py-1.5">
							<span className="mr-auto text-xs font-medium">{rows.length} found</span>
							<Button type="button" size="sm" variant="ghost" onPress={() => select(true)}>
								Select all
							</Button>
							<Button type="button" size="sm" variant="ghost" onPress={() => select(false)}>
								Clear
							</Button>
						</div>
						<ul>
							{rows.map((row) => (
								<ImportRow
									key={row.source.path}
									row={row}
									update={(change) => update(row.source.path, change)}
								/>
							))}
						</ul>
					</div>
				)}
			</div>
			<div className="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-3">
				{oversized ? (
					<p role="alert" className="mr-auto text-xs text-destructive">
						Supporting files exceed 2 MiB per integration.
					</p>
				) : overflow > 0 ? (
					<p role="alert" className="mr-auto text-xs text-destructive">
						Deselect {overflow} new {overflow === 1 ? 'skill' : 'skills'} to fit the {MAX_SKILLS}
						-skill limit.
					</p>
				) : count > 0 && !next ? (
					<p role="alert" className="mr-auto text-xs text-destructive">
						Resolve or deselect highlighted skills.
					</p>
				) : (
					<span className="mr-auto w-full text-xs text-muted-foreground sm:w-auto">
						Review the draft before saving.
					</span>
				)}
				<Button type="button" onPress={onClose}>
					Cancel
				</Button>
				<Button
					type="button"
					variant="primary"
					isDisabled={!next}
					onPress={() => {
						if (!next) return;
						onImport(next);
						onClose();
					}}
				>
					Import selected ({count})
				</Button>
			</div>
		</DialogModal>
	);
}

function ImportRow({
	row,
	update,
}: {
	row: ReturnType<typeof planImport>['rows'][number];
	update: (change: ImportChoice) => void;
}) {
	const { source, choice, skill, selected, selectable, canReplace, status, message } = row;
	const { path } = source;
	const renaming = choice.rename !== undefined;
	const toggleRename = () => {
		const keep = selected && !choice.replace;
		update(
			renaming
				? { rename: undefined, replace: false, selected: choice.selectedBeforeRename }
				: { rename: source.name, replace: false, selected: keep, selectedBeforeRename: keep },
		);
	};
	return (
		<li className="flex items-start gap-3 border-t p-3">
			<input
				type="checkbox"
				aria-label={`Import ${path}`}
				checked={selected}
				disabled={!selectable && !selected}
				className="mt-1 size-3.5 shrink-0 accent-primary"
				onChange={(e) => update({ selected: e.target.checked, replace: false })}
			/>
			<div className="min-w-0 flex-1 space-y-1 wrap-anywhere">
				<div className="flex items-start justify-between gap-2">
					<span className="font-medium">{skill.name || 'Untitled skill'}</span>
					<span className={cn('rounded px-1.5 py-0.5 text-xs font-medium', statusColors[status])}>
						{status}
					</span>
				</div>
				{source.description && <p className="text-xs">{source.description}</p>}
				<p className="font-mono text-xs text-muted-foreground">{path}</p>
				<SupportingFiles
					files={source.files}
					previous={canReplace ? (row.previous?.files ?? []) : undefined}
				/>
				{message && (
					<p
						className={cn(
							'text-xs',
							selected || status === 'Invalid' ? 'text-destructive' : 'text-muted-foreground',
						)}
					>
						{message}
					</p>
				)}
				{renaming && (
					<TextField
						autoFocus
						label="Import as"
						value={choice.rename}
						onChange={(rename) => update({ rename, replace: false, selected: true })}
						onKeyDown={(e) => {
							if (e.key === 'Enter') e.preventDefault();
						}}
					/>
				)}
				{!source.error && (
					<div className="flex flex-wrap items-center gap-2">
						<Button type="button" size="sm" onPress={toggleRename}>
							{renaming ? 'Cancel rename' : 'Rename'}
						</Button>
						{canReplace && (
							<Button
								type="button"
								size="sm"
								variant={choice.replace ? 'default' : 'danger'}
								onPress={() =>
									update({
										selected: !choice.replace,
										replace: !choice.replace,
									})
								}
							>
								{choice.replace ? 'Undo replace' : 'Replace'}
							</Button>
						)}
					</div>
				)}
			</div>
		</li>
	);
}
