import { asRecord } from '@marimo-hub/core/validation';
import { useChatSkill, useChatSkills } from '@/api/conversations';
import type { ChatSkillSummary, ChatUIMessage } from '@/api/conversations';
import { Button } from '@/components/ui';
import { ContextPicker } from './ContextPicker';
import type { ContextGroup } from './ContextPicker';

interface SkillPickerProps {
	pid: string;
	transcript: ChatUIMessage[];
	onClose: () => void;
	onSelect?: (skill: ChatSkillSummary) => void;
	onManage?: (skill: ChatSkillSummary) => void;
}

const scopeLabels = { project: 'Project', org: 'Organization', deployment: 'Deployment' };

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

function readToolPreview(value: unknown): unknown {
	if (typeof value !== 'string' || !value.trimStart().startsWith('{')) return value;
	try {
		return JSON.parse(value);
	} catch {
		// Bounded tool previews may end mid-object.
		return undefined;
	}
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
	onClose,
	onSelect,
	onManage,
}: Omit<SkillPickerProps, 'transcript'> & { skill: ChatSkillSummary }) {
	const detail = useChatSkill(pid, skill);
	const current = detail.data?.skill;
	const canRead = skill.access.can_read;
	const available =
		!detail.isError &&
		current?.access.can_read &&
		current.ref === skill.ref &&
		current.revision === skill.revision;
	const manage =
		canRead && skill.access.can_manage && current?.access.can_manage ? onManage : undefined;
	const run = (action: (skill: ChatSkillSummary) => void) => {
		onClose();
		action(skill);
	};

	return (
		<div className="space-y-3 wrap-anywhere">
			<div>
				<h3 className="font-semibold">{skill.name}</h3>
				<p className="text-xs text-muted-foreground">{contextItem(skill).source}</p>
			</div>
			{skill.runtime_requirements.includes('sandbox_directory') && (
				<p className="text-xs text-muted-foreground">Requires a sandbox directory</p>
			)}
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
						<Button variant="primary" onPress={() => run(onSelect)}>
							Use skill
						</Button>
					)}
					{manage && <Button onPress={() => run(manage)}>Manage integration</Button>}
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

export function SkillPicker({ transcript, ...props }: SkillPickerProps) {
	const catalog = useChatSkills(props.pid);
	const skills = catalog.data?.skills ?? [];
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
		<ContextPicker
			title="Skills"
			groups={groupSkills(skills)}
			recent={recentSkills(transcript, skills)}
			status={status}
			onClose={props.onClose}
			renderDetails={(id) => {
				const skill = skills.find((s) => s.ref === id);
				return skill ? (
					<SkillDetails {...props} skill={skill} />
				) : (
					<p role="alert">This skill is no longer available.</p>
				);
			}}
		/>
	);
}
