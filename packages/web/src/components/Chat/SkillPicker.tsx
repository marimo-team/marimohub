import type { SkillDraft } from '@marimo-hub/core/chat/skill-draft';
import { lazy, Suspense, useState } from 'react';
import { Plus, Upload, Settings2, Pencil } from 'lucide-react';
import { useCapabilitiesQuery, useProjectRoleQuery, useIntegrationKindsQuery } from '@/api/hooks';
import { canManageProject } from '@/lib/roles';
import type { SavedSkills } from '@/lib/agentSkills';
import type { SkillAction } from '@/components/Project/IntegrationEditor';
import type { IntegrationKind } from '@/types';
import { asRecord } from '@marimo-hub/core/validation';
import { useChatSkill, useChatSkills } from '@/api/conversations';
import type { ChatSkillSummary, ChatUIMessage } from '@/api/conversations';
import { Button, DialogModal } from '@/components/ui';
import { draftForReview } from './skillDraft';
import { readToolPreview } from './toolActivityModel';
import { ContextPicker } from './ContextPicker';
import type { ContextGroup } from './ContextPicker';

const SkillManagementDialog = lazy(() => import('./SkillManagementDialog'));

interface SkillPickerProps {
	draft?: SkillDraft;
	pid: string;
	transcript: ChatUIMessage[];
	onClose: () => void;
	onSelect?: (skill: ChatSkillSummary) => void;
	onSaved?: (result: SavedSkills, refs: ReadonlySet<string>) => void;
}

const managementActions = [
	['new', 'New skill', Plus],
	['import', 'Import skills', Upload],
	['manage', 'Manage skills', Settings2],
] as const;

const scopeLabels = { project: 'Project', org: 'Organization', deployment: 'Deployment' };

function fromIntegration(skill: ChatSkillSummary, id: string) {
	return (
		skill.scope === 'project' && skill.source.kind === 'agent_context' && skill.source.id === id
	);
}

function sourceName(skill: ChatSkillSummary) {
	return skill.source.kind === 'deployment' ? 'Built-in skills' : skill.source.name;
}

function contextItem(skill: ChatSkillSummary) {
	return {
		id: skill.ref,
		name: skill.name,
		description: skill.access.can_read ? skill.description : null,
		source: `${sourceName(skill)} · ${scopeLabels[skill.scope]}`,
	};
}

function groupSkills(skills: ChatSkillSummary[]) {
	const groups = new Map<string, ContextGroup>();
	for (const skill of skills) {
		const id =
			skill.source.kind === 'deployment' ? 'deployment' : `${skill.scope}:${skill.source.id}`;
		const group = groups.get(id) ?? {
			id,
			name: sourceName(skill),
			scope: scopeLabels[skill.scope],
			items: [],
		};
		group.items.push(contextItem(skill));
		groups.set(id, group);
	}
	return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function recentSkills(transcript: ChatUIMessage[], skills: ChatSkillSummary[]) {
	const byName = new Map(skills.map((skill) => [skill.name, skill]));
	const recent = new Set<ChatSkillSummary>();
	messages: for (const message of transcript.toReversed()) {
		if (message.metadata?.loaded_skills) {
			for (const pin of message.metadata.loaded_skills.toReversed()) {
				const current = byName.get(pin.name);
				if (current?.ref === pin.ref && current.revision === pin.revision) recent.add(current);
				if (recent.size === 3) break messages;
			}
			continue;
		}
		for (const part of message.parts.toReversed()) {
			if (
				part.type !== 'dynamic-tool' ||
				part.toolName !== 'load_agent_skill' ||
				part.state !== 'output-available'
			)
				continue;
			// Budget rejections also arrive as output-available, with an object instead of instructions.
			const output = readToolPreview(part.output);
			if (typeof output !== 'string' || !output.trim()) continue;
			const name = asRecord(readToolPreview(part.input))?.name;
			const skill = typeof name === 'string' && byName.get(name);
			if (skill) recent.add(skill);
			if (recent.size === 3) break messages;
		}
	}
	return [...recent].map(contextItem);
}

function SkillDetails({
	pid,
	skill,
	onSelect,
	onEdit,
}: Pick<SkillPickerProps, 'pid' | 'onSelect'> & { skill: ChatSkillSummary; onEdit?: () => void }) {
	const detail = useChatSkill(pid, skill);
	const current = detail.data?.skill;
	const canRead = skill.access.can_read;
	const available =
		!detail.isError &&
		current?.access.can_read &&
		current.ref === skill.ref &&
		current.revision === skill.revision;
	const manage =
		skill.scope === 'project' && canRead && skill.access.can_manage && current?.access.can_manage
			? onEdit
			: undefined;
	return (
		<div className="space-y-3 wrap-anywhere">
			<div>
				<h3 className="font-semibold">{skill.name}</h3>
				<p className="text-xs text-muted-foreground">{contextItem(skill).source}</p>
			</div>
			{skill.runtime_requirements.includes('sandbox_directory') && (
				<p className="text-xs text-muted-foreground">Requires a sandbox directory</p>
			)}
			{skill.runtime_warnings?.map((warning) => (
				<p key={warning} className="text-xs text-muted-foreground">
					{warning}
				</p>
			))}
			{!canRead ? (
				<p className="text-muted-foreground">
					You don’t have permission to view these instructions.
				</p>
			) : detail.isPending ? (
				<output>Loading instructions…</output>
			) : !available ? (
				<p role="alert">These instructions are unavailable. Reopen Skills to refresh.</p>
			) : (
				current.description && <p>{current.description}</p>
			)}
			{(!canRead || available) && (onSelect || manage) && (
				<div className="flex flex-wrap gap-2">
					{onSelect && (
						<Button variant="primary" onPress={() => onSelect(skill)}>
							Use skill
						</Button>
					)}
					{manage && (
						<Button onPress={manage}>
							<Pencil className="size-4" aria-hidden />
							Edit
						</Button>
					)}
				</div>
			)}
			{canRead && available && (
				<pre className="rounded-lg bg-muted/60 p-3 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere">
					{current.content}
				</pre>
			)}
		</div>
	);
}

export function SkillPicker({
	pid,
	draft,
	transcript,
	onSelect,
	onClose,
	onSaved,
}: SkillPickerProps) {
	const catalog = useChatSkills(pid);
	const skills = catalog.data?.skills ?? [];
	const role = useProjectRoleQuery(pid);
	const capabilities = useCapabilitiesQuery();
	const allowed =
		role.isSuccess &&
		canManageProject(role.data.your_role) &&
		capabilities.data?.integrations.available === true;
	const kinds = useIntegrationKindsQuery(allowed);
	const kind = allowed && kinds.isSuccess && kinds.data?.find((k) => k.kind === 'agent_context');
	const [management, setManagement] = useState<{
		intent: SkillAction;
		title: string;
		kind: IntegrationKind;
	}>();
	const select =
		onSelect &&
		((skill: ChatSkillSummary) => {
			onClose();
			onSelect(skill);
		});
	const [saved, setSaved] = useState<{ count: number; result?: SavedSkills }>({ count: 0 });
	const { result } = saved;
	const drafting = draft && saved.count === 0;
	if (drafting && !management) {
		if (kind && catalog.isSuccess) {
			setManagement({
				kind,
				title: 'Save as skill',
				intent: { action: 'new', draft: draftForReview(draft, skills) },
			});
		}
		return (
			<DialogModal title="Save as skill" isOpen isDismissable onClose={onClose}>
				{role.isPending || (allowed && kinds.isPending) || catalog.isPending ? (
					<output>Loading skills…</output>
				) : (
					<p role="alert">Could not load skills. Check project manager access and try again.</p>
				)}
			</DialogModal>
		);
	}
	const suggestions = result
		? skills.filter(
				(skill) =>
					fromIntegration(skill, result.integrationId) &&
					skill.revision === result.revision &&
					result.changed.has(skill.name),
			)
		: [];
	let status;
	if (catalog.isPending) status = <output>Loading skills…</output>;
	else if (catalog.isError)
		status = (
			<>
				<p role="alert">Skills are unavailable.</p>
				<Button className="mt-3" onPress={() => void catalog.refetch()}>
					Try again
				</Button>
			</>
		);
	else if (skills.length === 0) status = <output>No skills are available in this project.</output>;

	return (
		<>
			{!drafting && (
				<ContextPicker
					key={saved.count}
					actions={
						kind && (
							<div className="grid grid-cols-3 gap-1 border-t p-2 sm:flex">
								{managementActions.map(([action, title, Icon]) => (
									<Button
										key={action}
										size="sm"
										variant="ghost"
										className="max-sm:h-auto max-sm:flex-col max-sm:gap-1 max-sm:px-0 sm:last:ml-auto"
										onPress={() => setManagement({ kind, title, intent: { action } })}
									>
										<Icon className="size-4" aria-hidden />
										{title}
									</Button>
								))}
							</div>
						)
					}
					suggestions={
						select &&
						!catalog.isFetching &&
						suggestions.length > 0 && (
							<div className="flex max-h-32 flex-wrap gap-2 overflow-auto border-b p-3">
								{suggestions.map((skill) => (
									<Button
										key={skill.ref}
										className="max-w-full"
										size="sm"
										onPress={() => select(skill)}
									>
										<Plus className="size-4" aria-hidden />
										<span className="truncate">Use {skill.name}</span>
									</Button>
								))}
							</div>
						)
					}
					title="Skills"
					groups={groupSkills(skills)}
					recent={recentSkills(transcript, skills)}
					status={status}
					onClose={onClose}
					renderDetails={(id) => {
						const skill = skills.find((s) => s.ref === id);
						if (!skill) return <p role="alert">This skill is no longer available.</p>;
						const { source, name, revision } = skill;
						const edit =
							kind && source.kind === 'agent_context'
								? () =>
										setManagement({
											kind,
											title: 'Edit skill',
											intent: {
												action: 'edit',
												integrationId: source.id,
												skillName: name,
												revision,
											},
										})
								: undefined;
						return <SkillDetails pid={pid} skill={skill} onEdit={edit} onSelect={select} />;
					}}
				/>
			)}
			{management && (
				<Suspense fallback={null}>
					<SkillManagementDialog
						pid={pid}
						{...management}
						deploymentNames={skills.flatMap((s) => (s.scope === 'deployment' ? [s.name] : []))}
						checkAccess={async () => {
							const fresh = await role.refetch();
							return fresh.isSuccess && canManageProject(fresh.data.your_role);
						}}
						onClose={drafting ? onClose : () => setManagement(undefined)}
						onSaved={(result) => {
							if (result?.baseline) {
								const refs = new Set<string>();
								for (const skill of skills) {
									if (fromIntegration(skill, result.integrationId)) refs.add(skill.ref);
								}
								onSaved?.(result, refs);
							}
							setSaved((previous) => ({ count: previous.count + 1, result }));
							setManagement(undefined);
						}}
					/>
				</Suspense>
			)}
		</>
	);
}
