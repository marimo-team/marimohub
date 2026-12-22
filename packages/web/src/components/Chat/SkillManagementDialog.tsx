import { useState } from 'react';
import { Plus, Folder } from 'lucide-react';
import { useIntegrationsQuery } from '@/api/hooks';
import type { SavedSkills } from '@/lib/agentSkills';
import type { SkillAction } from '@/components/Project/IntegrationEditor';
import { IntegrationEditor } from '@/components/Project/IntegrationEditor';
import {
	IntegrationEditorGuard,
	useIntegrationGuard,
} from '@/components/Project/IntegrationEditorGuard';
import { Button, DialogModal, Skeleton } from '@/components/ui';
import type { IntegrationEntry, IntegrationKind } from '@/types';

interface Props {
	pid: string;
	kind: IntegrationKind;
	intent: SkillAction;
	title: string;
	checkAccess: () => Promise<boolean>;
	deploymentNames: string[];
	onClose: () => void;
	onSaved: (result?: SavedSkills) => void;
}

export default function SkillManagementDialog(props: Props) {
	return (
		<IntegrationEditorGuard>
			<Management {...props} />
		</IntegrationEditorGuard>
	);
}

function Management({
	pid,
	kind,
	intent,
	title,
	checkAccess,
	deploymentNames,
	onClose,
	onSaved,
}: Props) {
	const draft = intent.action === 'new' ? intent.draft : undefined;
	const guard = useIntegrationGuard();
	const integrations = useIntegrationsQuery({ pid });
	const [saving, setSaving] = useState(false);
	const [target, setTarget] = useState<IntegrationEntry | 'new'>();
	const entries = integrations.data?.filter(
		(entry) =>
			entry.kind === 'agent_context' &&
			entry.scope === 'project' &&
			entry.enabled &&
			!entry.shadowed,
	);
	// Keep the opened editor mounted across list refreshes, including an initially empty list.
	if (!target && entries && integrations.isSuccess) {
		if (intent.action === 'edit') {
			const entry = entries.find((entry) => entry.id === intent.integrationId);
			if (entry) setTarget(entry);
		} else if (entries.length === 0) setTarget('new');
	}
	const cancel = () => guard.requestLeave(onClose);
	return (
		<DialogModal title={title} isOpen isDismissable={!saving} width="form" onClose={cancel}>
			<div className="space-y-4 text-sm">
				<p className="text-muted-foreground">
					Saving shares these skills with everyone in this project. They apply to the next chat turn
					and new sandboxes.
				</p>
				{draft && draft.similar.length > 0 && (
					<p className="rounded-md bg-muted px-3 py-2 text-xs wrap-anywhere">
						Similar skills: {draft.similar.map((name) => `/${name}`).join(', ')}. Use a unique name
						for a new skill.
					</p>
				)}
				{target ? (
					<>
						{target !== 'new' && <p className="font-medium">Agent context · {target.name}</p>}
						<IntegrationEditor
							scope={{ pid }}
							kind={kind}
							entry={target === 'new' ? undefined : target}
							skillMode={{
								...intent,
								saving,
								setSaving,
								checkAccess,
								deploymentNames,
								onCancel: cancel,
							}}
							onDone={onSaved}
						/>
					</>
				) : integrations.isError || integrations.data === null ? (
					<div role="alert" className="space-y-2">
						<p>Could not load project integrations.</p>
						<Button onPress={() => void integrations.refetch()}>Try again</Button>
					</div>
				) : !entries ? (
					<Skeleton className="h-24" />
				) : intent.action === 'edit' ? (
					<p role="alert">This project integration is no longer available.</p>
				) : (
					<div className="flex flex-col items-start gap-2">
						<h3 className="font-medium">Choose a project Agent context integration</h3>
						{entries.map((entry) => (
							<Button
								key={entry.id}
								className="w-full justify-start"
								onPress={() => setTarget(entry)}
							>
								<Folder className="size-4" aria-hidden />
								{entry.name}
							</Button>
						))}
						<Button onPress={() => setTarget('new')}>
							<Plus className="size-4" aria-hidden />
							New integration
						</Button>
					</div>
				)}
			</div>
		</DialogModal>
	);
}
