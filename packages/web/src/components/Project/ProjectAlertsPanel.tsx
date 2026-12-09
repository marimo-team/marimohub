import { useRef, useState } from 'react';
import { Bell, CheckCircle2, Pencil, Plus, Send, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import {
	useCreateProjectAlert,
	useDeleteProjectAlert,
	useProjectAlertsQuery,
	useTestProjectAlert,
	useUpdateProjectAlert,
} from '@/api/hooks';
import { Button, ConfirmDialog, DialogModal, EmptyState, TextField } from '@/components/ui';
import { useDialogTarget } from '@/hooks/useDialogTarget';
import { toastError } from '@/lib/errors';
import type { ProjectAlertDestination, ProjectAlertKind } from '@/types';

const LABELS: Record<ProjectAlertKind, string> = {
	'member.invited': 'Member invited',
	'member.added': 'Member added',
	'member.group_added': 'Group added',
	'member.role_changed': 'Member role changed',
	'member.removed': 'Member removed',
	'session.takeover': 'Editor takeover',
	'notebook.deleted': 'Notebook deleted',
	'project.deleted': 'Project deleted',
	'project.default_access_changed': 'Default access changed',
	'app.start_failed': 'App start failed',
	'app.unavailable': 'App unavailable',
	'sync.failed': 'Git sync failed',
	'job.run.failed': 'Job run failed',
	'job.run.succeeded': 'Job run succeeded',
};

function knownKinds(values: readonly string[]): ProjectAlertKind[] {
	return values.filter((value): value is ProjectAlertKind => Object.hasOwn(LABELS, value));
}

function sameKinds(a: readonly ProjectAlertKind[], b: readonly ProjectAlertKind[]): boolean {
	if (a.length !== b.length) return false;
	const values = new Set(a);
	return b.every((kind) => values.has(kind));
}

const GROUPS: { label: string; kinds: ProjectAlertKind[] }[] = [
	{
		label: 'Access',
		kinds: [
			'member.invited',
			'member.added',
			'member.group_added',
			'member.role_changed',
			'member.removed',
			'project.default_access_changed',
		],
	},
	{ label: 'Content', kinds: ['session.takeover', 'notebook.deleted', 'project.deleted'] },
	{ label: 'Runtime', kinds: ['app.start_failed', 'app.unavailable', 'sync.failed'] },
	{ label: 'Jobs', kinds: ['job.run.failed', 'job.run.succeeded'] },
];

interface Props {
	projectId: string;
	selectableKinds: string[];
	maxDestinations: number;
}

type EditorState = {
	destination?: ProjectAlertDestination;
	type: 'slack' | 'webhook';
	name: string;
	kinds: ProjectAlertKind[];
	endpoint: string;
	secret: string;
};

function fresh(kinds: readonly string[]): EditorState {
	return { type: 'slack', name: '', kinds: knownKinds(kinds), endpoint: '', secret: '' };
}

function useProjectAlertsPanelState({
	projectId,
	selectableKinds,
}: Pick<Props, 'projectId' | 'selectableKinds'>) {
	const { data: destinations = [], isLoading, isError, refetch } = useProjectAlertsQuery(projectId);
	const create = useCreateProjectAlert(projectId);
	const update = useUpdateProjectAlert(projectId);
	const remove = useDeleteProjectAlert(projectId);
	const test = useTestProjectAlert(projectId);
	const testKeys = useRef(
		new Map<string, { destinationVersion: string; idempotencyKey: string }>(),
	);
	const confirmDelete = useDialogTarget<ProjectAlertDestination>();
	const [editor, setEditor] = useState<EditorState | null>(null);
	const pending = create.isPending || update.isPending;

	const edit = (destination: ProjectAlertDestination) =>
		setEditor({
			destination,
			type: destination.type,
			name: destination.name,
			kinds: knownKinds(destination.kinds),
			endpoint: '',
			secret: '',
		});

	// An untouched selection is omitted from the PATCH: the response enum is
	// widened, so echoing back only the kinds this build knows would silently
	// unsubscribe server-newer ones.
	const kindsPristine =
		editor?.destination !== undefined &&
		sameKinds(editor.kinds, knownKinds(editor.destination.kinds));
	const unknownKinds =
		editor?.destination?.kinds.filter((kind) => !Object.hasOwn(LABELS, kind)) ?? [];
	const hasSelectedKinds = (editor?.kinds.length ?? 0) > 0 || unknownKinds.length > 0;
	const selectableKindSet = new Set(selectableKinds);
	const selectedKindSet = new Set(editor?.kinds);
	const visibleGroups = GROUPS.map((group) => ({
		...group,
		kinds: group.kinds.filter((kind) => selectableKindSet.has(kind)),
	})).filter((group) => group.kinds.length > 0);

	const save = async () => {
		if (!editor?.name.trim() || (!hasSelectedKinds && !kindsPristine)) return;
		try {
			if (!editor.destination) {
				if (!editor.endpoint.trim() || (editor.type === 'webhook' && !editor.secret)) return;
				await create.mutateAsync(
					editor.type === 'slack'
						? {
								name: editor.name.trim(),
								type: 'slack',
								kinds: editor.kinds,
								webhook_url: editor.endpoint.trim(),
							}
						: {
								name: editor.name.trim(),
								type: 'webhook',
								kinds: editor.kinds,
								url: editor.endpoint.trim(),
								signing_secret: editor.secret,
							},
				);
				toast.success('Alert destination created. Send a test before enabling it.');
			} else {
				await update.mutateAsync({
					id: editor.destination.id,
					updatedAt: editor.destination.updated_at,
					type: editor.type,
					name: editor.name.trim(),
					...(kindsPristine ? {} : { kinds: editor.kinds, retainedKinds: unknownKinds }),
					...(editor.type === 'slack' && editor.endpoint.trim()
						? { webhook_url: editor.endpoint.trim() }
						: {}),
					...(editor.type === 'webhook' && editor.endpoint.trim()
						? { url: editor.endpoint.trim() }
						: {}),
					...(editor.type === 'webhook' && editor.secret ? { signing_secret: editor.secret } : {}),
				});
				toast.success('Alert destination updated.');
			}
			setEditor(null);
		} catch (error) {
			toastError(error);
		}
	};

	const deleteDestination = async () => {
		const destination = confirmDelete.target;
		if (!destination) return;
		try {
			await remove.mutateAsync({ id: destination.id, updatedAt: destination.updated_at });
			toast.success('Alert destination deleted.');
			confirmDelete.close();
		} catch (error) {
			toastError(error);
		}
	};
	return {
		confirmDelete,
		deleteDestination,
		destinations,
		edit,
		editor,
		hasSelectedKinds,
		isError,
		isLoading,
		kindsPristine,
		pending,
		refetch,
		remove,
		save,
		selectedKindSet,
		setEditor,
		test,
		testKeys,
		update,
		visibleGroups,
	};
}

export function ProjectAlertsPanel(props: Props) {
	const { selectableKinds, maxDestinations } = props;
	const {
		confirmDelete,
		deleteDestination,
		destinations,
		edit,
		editor,
		hasSelectedKinds,
		isError,
		isLoading,
		kindsPristine,
		pending,
		refetch,
		remove,
		save,
		selectedKindSet,
		setEditor,
		test,
		testKeys,
		update,
		visibleGroups,
	} = useProjectAlertsPanelState(props);

	return (
		<>
			<div className="space-y-5">
				<div className="flex items-start justify-between gap-4 max-sm:flex-col">
					<p className="max-w-xl text-sm text-muted-foreground">
						Send selected project events to Slack or a signed HTTPS webhook. Destinations stay
						disabled until a test succeeds.
					</p>
					<Button
						size="sm"
						onPress={() => setEditor(fresh(selectableKinds))}
						isDisabled={isLoading || isError || destinations.length >= maxDestinations}
					>
						<Plus className="size-3.5" /> Add destination
					</Button>
				</div>

				{editor && (
					<DialogModal
						isOpen
						onClose={() => setEditor(null)}
						isDismissable={!pending}
						title={editor.destination ? 'Edit destination' : 'New destination'}
						width="form"
						contentClassName="space-y-4"
					>
						{!editor.destination && (
							<label className="flex flex-col gap-1.5 text-sm font-medium">
								Destination type
								<select
									aria-label="Destination type"
									value={editor.type}
									onChange={(event) => {
										const type = event.target.value;
										if (type === 'slack' || type === 'webhook') setEditor({ ...editor, type });
									}}
									className="h-9 rounded-md border bg-background px-3 text-sm"
								>
									<option value="slack">Slack</option>
									<option value="webhook">Signed webhook</option>
								</select>
							</label>
						)}
						<TextField
							label="Name"
							value={editor.name}
							onChange={(value) => setEditor({ ...editor, name: value })}
							placeholder="Engineering alerts"
						/>
						<TextField
							label={editor.type === 'slack' ? 'Slack incoming webhook URL' : 'Webhook URL'}
							value={editor.endpoint}
							onChange={(value) => setEditor({ ...editor, endpoint: value })}
							placeholder={
								editor.destination
									? `Configured for ${editor.destination.endpoint_host}; leave blank to keep it`
									: 'https://…'
							}
						/>
						{editor.type === 'webhook' && (
							<TextField
								label="HMAC signing secret"
								type="password"
								value={editor.secret}
								onChange={(value) => setEditor({ ...editor, secret: value })}
								placeholder={editor.destination ? 'Leave blank to keep the stored secret' : ''}
							/>
						)}
						<div className="grid gap-4 sm:grid-cols-3">
							{visibleGroups.map((group) => (
								<fieldset key={group.label} className="space-y-2">
									<legend className="text-xs font-semibold text-muted-foreground">
										{group.label}
									</legend>
									{group.kinds.map((kind) => (
										<label key={kind} className="flex items-center gap-2 text-xs">
											<input
												type="checkbox"
												aria-label={LABELS[kind]}
												checked={selectedKindSet.has(kind)}
												onChange={(event) =>
													setEditor({
														...editor,
														kinds: event.target.checked
															? [...editor.kinds, kind]
															: editor.kinds.filter((value) => value !== kind),
													})
												}
											/>
											{LABELS[kind]}
										</label>
									))}
								</fieldset>
							))}
						</div>
						<div className="flex justify-end gap-2">
							<Button
								size="sm"
								variant="ghost"
								onPress={() => setEditor(null)}
								isDisabled={pending}
							>
								Cancel
							</Button>
							<Button
								size="sm"
								variant="primary"
								onPress={() => void save()}
								isDisabled={
									pending ||
									!editor.name.trim() ||
									(!hasSelectedKinds && !kindsPristine) ||
									(!editor.destination &&
										(!editor.endpoint.trim() || (editor.type === 'webhook' && !editor.secret)))
								}
							>
								{pending ? 'Saving…' : 'Save'}
							</Button>
						</div>
					</DialogModal>
				)}

				{isLoading ? (
					<p className="text-sm text-muted-foreground">Loading destinations…</p>
				) : isError ? (
					<div role="alert" className="space-y-3 text-sm">
						<p>Could not load alert destinations.</p>
						<Button onPress={() => void refetch()}>Retry</Button>
					</div>
				) : destinations.length === 0 ? (
					<EmptyState
						icon={<Bell className="size-5" />}
						message="No alert destinations"
						description="Add Slack or a signed webhook destination for this project."
					/>
				) : (
					<div className="divide-y rounded-lg border">
						{destinations.map((destination) => (
							<div key={destination.id} className="flex flex-wrap items-center gap-3 p-3">
								<div className="min-w-0 flex-1 max-sm:basis-full">
									<div className="flex items-center gap-2">
										<span className="truncate text-sm font-medium">{destination.name}</span>
										<span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase">
											{destination.type}
										</span>
										{destination.verified_at && (
											<CheckCircle2 className="size-3.5 text-emerald-600" aria-label="Verified" />
										)}
									</div>
									<p className="truncate text-xs text-muted-foreground">
										{destination.endpoint_host} · {destination.kinds.length} events ·{' '}
										{destination.enabled ? 'enabled' : 'disabled'}
									</p>
								</div>
								<Button
									size="sm"
									onPress={() => {
										const retry = testKeys.current.get(destination.id);
										const idempotencyKey =
											retry?.destinationVersion === destination.updated_at
												? retry.idempotencyKey
												: crypto.randomUUID();
										testKeys.current.set(destination.id, {
											destinationVersion: destination.updated_at,
											idempotencyKey,
										});
										test.mutate(
											{
												id: destination.id,
												updatedAt: destination.updated_at,
												idempotencyKey,
											},
											{
												onSuccess: () => {
													if (
														testKeys.current.get(destination.id)?.idempotencyKey === idempotencyKey
													) {
														testKeys.current.delete(destination.id);
													}
													toast.success('Test alert delivered.');
												},
												onError: toastError,
											},
										);
									}}
									isDisabled={test.isPending}
								>
									<Send className="size-3.5" /> Test
								</Button>
								<Button
									size="sm"
									onPress={() =>
										update.mutate(
											{
												id: destination.id,
												updatedAt: destination.updated_at,
												type: destination.type,
												enabled: !destination.enabled,
											},
											{ onError: toastError },
										)
									}
									isDisabled={!destination.verified_at || update.isPending}
								>
									{destination.enabled ? 'Disable' : 'Enable'}
								</Button>
								<Button
									size="sm"
									variant="ghost"
									aria-label={`Edit ${destination.name}`}
									onPress={() => edit(destination)}
								>
									<Pencil className="size-3.5" />
								</Button>
								<Button
									size="sm"
									variant="ghost"
									aria-label={`Delete ${destination.name}`}
									onPress={() => confirmDelete.open(destination)}
								>
									<Trash2 className="size-3.5 text-destructive" />
								</Button>
							</div>
						))}
					</div>
				)}
			</div>
			<ConfirmDialog
				isOpen={confirmDelete.isOpen}
				onClose={confirmDelete.close}
				title="Delete alert destination"
				description={`Delete "${confirmDelete.target?.name}"? Its stored endpoint and secret cannot be recovered.`}
				confirmLabel="Delete"
				pendingLabel="Deleting…"
				isPending={remove.isPending}
				onConfirm={() => void deleteDestination()}
			/>
		</>
	);
}
