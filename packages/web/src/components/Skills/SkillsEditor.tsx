import { SupportingFiles } from './SupportingFiles';
import type { KeyboardEvent, Ref } from 'react';
import { useImperativeHandle, useState } from 'react';
import {
	ArrowLeft,
	History,
	Upload,
	ChevronRight,
	Copy,
	Plus,
	Search,
	Trash2,
	TriangleAlert,
} from 'lucide-react';
import { AssistantMessage } from '@/components/Chat/AssistantMessage';
import { Button, IconButton, TextField } from '@/components/ui';
import { filterBySearch } from '@/lib/search';
import { cn } from '@/lib/utils';
import { SkillHistoryDialog } from './SkillHistoryDialog';
import type { HistoryContext } from './SkillHistoryDialog';
import { ImportSkillsDialog } from './ImportSkillsDialog';
import { inspectSkill, renameSkill } from './frontmatter';
import {
	MAX_SKILLS,
	MAX_SKILL_BYTES,
	newSkill,
	nextSkillName,
	skillErrors,
	skillBytes,
} from '@/lib/agentSkills';
import type { Skill } from '@/lib/agentSkills';

interface SkillsEditorProps {
	history?: HistoryContext;
	initialIndex?: number;
	initialImport?: boolean;
	createOnly?: boolean;
	skills: readonly Skill[];
	ref?: Ref<(index: number) => void>;
	taken?: ReadonlyMap<string, string>;
	onChange?: (skills: Skill[]) => void;
}

export default function SkillsEditor({
	skills,
	taken,
	onChange,
	ref,
	history,
	initialIndex,
	initialImport = false,
	createOnly,
}: SkillsEditorProps) {
	const [importing, setImporting] = useState(initialImport);
	const [query, setQuery] = useState('');
	const [selection, setSelected] = useState(initialIndex);
	const selected = createOnly ? initialIndex : selection;
	const [showHistory, setShowHistory] = useState(false);
	const historyAction = history && (
		<>
			<Button type="button" size="sm" variant="ghost" onPress={() => setShowHistory(true)}>
				<History className="size-4" aria-hidden /> History
			</Button>
			{showHistory && (
				<SkillHistoryDialog
					history={history}
					taken={taken}
					initialName={selected === undefined ? undefined : skills[selected]?.name}
					onClose={() => setShowHistory(false)}
				/>
			)}
		</>
	);
	const [returned, setReturned] = useState(false);
	const [preview, setPreview] = useState(false);
	const [removeTrigger, setRemoveTrigger] = useState<HTMLElement>();
	const cancelRemove = () => {
		setRemoveTrigger(undefined);
		removeTrigger?.focus();
	};
	const onRemoveKeyDown = (event: KeyboardEvent) => {
		if (event.key === 'Escape') cancelRemove();
	};
	const full = skills.length >= MAX_SKILLS;
	const errors = skillErrors(skills, taken);
	const open = (index: number) => {
		setRemoveTrigger(undefined);
		setPreview(!onChange);
		setSelected(index);
	};
	useImperativeHandle(ref, () => open);
	const back = () => {
		setRemoveTrigger(undefined);
		setSelected(undefined);
		setReturned(true);
	};
	const add = (source?: Skill) => {
		if (!onChange || full) return;
		const name = nextSkillName(skills, source?.name, taken);
		const skill = source ? renameSkill(source, name) : newSkill(name);
		onChange([...skills, skill]);
		setQuery('');
		open(skills.length);
	};

	if (selected !== undefined && skills[selected]) {
		const skill = skills[selected];
		const { body, warning } = inspectSkill(skill);
		const update = (next: Skill) => onChange?.(skills.map((s, i) => (i === selected ? next : s)));
		const path = `skills[${selected}]`;
		const contentError = errors[`${path}.content`];
		return (
			<section
				aria-label="Skills"
				data-schema-field="skills"
				className="space-y-3 rounded-lg border p-3"
				key={selected}
			>
				{!createOnly && (
					<div className="flex flex-wrap items-center gap-1">
						<Button type="button" size="sm" variant="ghost" onPress={back} autoFocus={!onChange}>
							<ArrowLeft className="size-4" aria-hidden /> All skills
						</Button>
						{historyAction}
						{onChange && (
							<div className="ml-auto flex items-center gap-1">
								<Button type="button" size="sm" isDisabled={full} onPress={() => add(skill)}>
									<Copy className="size-3.5" aria-hidden /> Duplicate
								</Button>
								<IconButton
									type="button"
									tone="danger"
									label="Remove skill"
									tooltip="Remove skill"
									onPress={({ target }) => {
										if (target instanceof HTMLElement) setRemoveTrigger(target);
									}}
								>
									<Trash2 className="size-4" aria-hidden />
								</IconButton>
							</div>
						)}
					</div>
				)}
				{removeTrigger && onChange && (
					<fieldset
						aria-label="Confirm removal"
						className="flex flex-wrap items-center gap-2 rounded-md bg-muted p-2 text-xs"
					>
						<p className="mr-auto wrap-anywhere">
							Remove {skill.name || 'this skill'} from this draft?
						</p>
						<Button
							type="button"
							size="sm"
							autoFocus
							onKeyDown={onRemoveKeyDown}
							onPress={cancelRemove}
						>
							Cancel
						</Button>
						<Button
							type="button"
							variant="danger"
							onKeyDown={onRemoveKeyDown}
							size="sm"
							onPress={() => {
								onChange(skills.filter((_, i) => i !== selected));
								back();
							}}
						>
							Remove
						</Button>
					</fieldset>
				)}
				{onChange ? (
					<div data-schema-field={`${path}.name`}>
						<TextField
							autoFocus
							label="Skill name"
							value={skill.name}
							error={errors[`${path}.name`]}
							onKeyDown={(event) => {
								if (event.key === 'Enter') event.preventDefault();
							}}
							onChange={(name) => update(renameSkill(skill, name))}
						/>
					</div>
				) : (
					<h4 className="wrap-anywhere font-medium">{skill.name}</h4>
				)}
				<div data-schema-field={`${path}.content`} className="space-y-2">
					<div className="flex items-center justify-between gap-2">
						<span className="font-mono text-xs font-medium">SKILL.md</span>
						<Button type="button" size="sm" onPress={() => setPreview(!preview)}>
							{preview ? (onChange ? 'Edit Markdown' : 'View source') : 'Preview'}
						</Button>
					</div>
					{preview ? (
						<div className="max-h-80 min-h-48 overflow-auto rounded-md border p-3">
							{body.trim() ? (
								<AssistantMessage content={body} />
							) : (
								<p className="text-muted-foreground">No Markdown body.</p>
							)}
						</div>
					) : (
						<textarea
							aria-label="SKILL.md"
							readOnly={!onChange}
							value={skill.content}
							aria-invalid={!!contentError}
							spellCheck={false}
							className="block h-60 w-full resize-y rounded-md border border-input bg-background p-3 font-mono text-xs leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							onChange={(event) => update({ ...skill, content: event.target.value })}
						/>
					)}
					{contentError && (
						<p role="alert" className="text-xs text-destructive">
							{contentError}
						</p>
					)}
					<div className="flex flex-wrap items-start gap-2 text-xs text-muted-foreground">
						{warning && (
							<output className="flex gap-1.5">
								<TriangleAlert aria-hidden className="size-4 shrink-0 text-amber-600" />
								{warning}
							</output>
						)}
						<span className="ml-auto whitespace-nowrap tabular-nums">
							{skillBytes(skill.content).toLocaleString()} / {MAX_SKILL_BYTES.toLocaleString()}{' '}
							bytes
						</span>
					</div>
				</div>
				<SupportingFiles files={skill.files} />
			</section>
		);
	}

	const rows = skills.map((item, index) => {
		const { description, warning } = inspectSkill(item);
		return { index, name: item.name, description, warning };
	});
	const matches = filterBySearch(rows, query, (row) => `${row.name} ${row.description ?? ''}`);
	return (
		<section aria-label="Skills" data-schema-field="skills" className="space-y-2">
			<div className="flex flex-wrap items-center gap-2">
				<h3 className="text-sm font-medium">Skills</h3>
				<span className="text-xs whitespace-nowrap tabular-nums text-muted-foreground">
					{skills.length} / {MAX_SKILLS}
				</span>
				{historyAction}
				{onChange && (
					<>
						<Button
							className="ml-auto max-sm:px-1.5"
							type="button"
							size="sm"
							onPress={() => setImporting(true)}
						>
							<Upload className="size-4" aria-hidden /> Import skills
						</Button>
						{importing && (
							<ImportSkillsDialog
								skills={skills}
								taken={taken}
								onClose={() => setImporting(false)}
								onImport={(next) => {
									onChange(next);
									setQuery('');
									setImporting(false);
								}}
							/>
						)}
						<Button
							type="button"
							size="sm"
							isDisabled={full}
							className="max-sm:px-1.5"
							autoFocus={returned && skills.length === 0}
							onPress={() => add()}
						>
							<Plus className="size-4" aria-hidden /> New skill
						</Button>
					</>
				)}
			</div>
			{errors.skills && (
				<p role="alert" className="text-xs text-destructive">
					{errors.skills}
				</p>
			)}
			{skills.length === 0 ? (
				<p className="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">
					No skills configured.
				</p>
			) : (
				<div className="overflow-hidden rounded-lg border">
					<div className="flex items-center gap-2 border-b px-3 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring">
						<Search className="size-4 text-muted-foreground" aria-hidden />
						<input
							type="search"
							aria-label="Search skills"
							placeholder="Search by name or description"
							autoFocus={returned}
							className="h-9 w-full bg-transparent text-sm outline-none"
							value={query}
							onChange={(event) => setQuery(event.target.value)}
							onKeyDown={(event) => {
								if (event.nativeEvent.isComposing) return;
								if (event.key === 'Enter') {
									event.preventDefault();
									if (matches[0]) open(matches[0].index);
								}
								if (event.key === 'Escape' && query) {
									event.stopPropagation();
									setQuery('');
								}
							}}
						/>
					</div>
					<ul className="max-h-64 divide-y overflow-y-auto">
						{matches.map(({ index, name, description, warning }) => {
							const error = errors[`skills[${index}].name`] ?? errors[`skills[${index}].content`];
							return (
								<li key={index} data-schema-field={`skills[${index}]`}>
									<button
										type="button"
										onClick={() => open(index)}
										className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
									>
										<span className="min-w-0 flex-1">
											<span className="block truncate text-sm font-medium">
												{name || 'Untitled skill'}
											</span>
											<span
												className={cn(
													'block truncate text-xs text-muted-foreground',
													error && 'text-destructive',
												)}
											>
												{error ?? description ?? warning}
											</span>
										</span>
										{warning && (
											<TriangleAlert aria-label={warning} className="size-4 text-amber-600" />
										)}
										<ChevronRight className="size-4 text-muted-foreground" aria-hidden />
									</button>
								</li>
							);
						})}
					</ul>
					{matches.length === 0 && (
						<output className="block p-4 text-center text-sm text-muted-foreground">
							No matching skills.
						</output>
					)}
				</div>
			)}
		</section>
	);
}
