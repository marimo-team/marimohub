import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plug } from 'lucide-react';
import { toast } from 'sonner';
import {
	connectionStatuses,
	inventoryKey,
	useConnectionInventory,
} from '@/api/connectionInventory';
import type { Connection } from '@/api/connectionInventory';
import {
	useCapabilitiesQuery,
	useCopyIntegration,
	useIntegrationKindsQuery,
	projectsQueryOptions,
} from '@/api/hooks';
import { ApiRequestError } from '@/api/client';
import { useInvalidate } from '@/api/mutation';
import { projectKeys } from '@/api/queryKeys';
import { INTEGRATION_NAME_RE } from '@/components/Project/integrationEditorUtils';
import {
	Button,
	DialogModal,
	EmptyState,
	FormDialog,
	LinkButton,
	TextField,
} from '@/components/ui';
import { Callout } from '@/components/ui/Callout';
import { PageTitle } from '@/components/ui/PageTitle';
import { Select } from '@/components/ui/Select';
import type { SelectOption } from '@/components/ui/Select';
import { useDisclosure } from '@/hooks/useDisclosure';
import { supportsIntegrationDataPage } from '@/lib/integrationNotebook';

function projectOptions(projects: { id: string; name: string }[]) {
	const names = new Map(projects.map(({ id, name }) => [id, name]));
	const counts = new Map<string, number>();
	for (const name of names.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
	return Array.from(names, ([id, name]) => ({
		id,
		label: counts.get(name) === 1 ? name : `${name} (${id})`,
	})).sort((a, b) => a.label.localeCompare(b.label));
}

export default function ConnectionsPage() {
	const title = 'Catalog';
	const capabilities = useCapabilitiesQuery();
	const available = capabilities.data?.integrations?.available;
	return (
		<section aria-label={title} className="min-w-0 flex-1 overflow-auto p-3 md:p-6">
			<PageTitle>{title}</PageTitle>
			<div className="mx-auto max-w-6xl space-y-5">
				<header className="space-y-1">
					<h1 className="text-xl font-semibold tracking-tight">{title}</h1>
					<p className="text-sm text-muted-foreground">
						Project connections and organization defaults across your projects.
					</p>
				</header>
				{capabilities.isPending ? (
					<output>Loading connections…</output>
				) : available ? (
					<Inventory dataAvailable={!!capabilities.data?.data_browser?.available} />
				) : (
					<EmptyState message="Connections are unavailable." />
				)}
			</div>
		</section>
	);
}

function useManagedProjects() {
	return useQuery({ ...projectsQueryOptions({ managed_only: 'true' }), staleTime: 0 });
}

const emptyFilters = { project: '', kind: '', source: '', status: '' };

function Inventory({ dataAvailable }: { dataAvailable: boolean }) {
	const [filters, setFilters] = useState(emptyFilters);
	const { project, kind, source, status } = filters;
	function filterBy(field: keyof typeof filters) {
		return (value: string) => setFilters((current) => ({ ...current, [field]: value }));
	}
	const all = useConnectionInventory(true);
	const partial = all.isSuccess && all.data.partial;
	const roster = useQuery({ ...projectsQueryOptions(), enabled: partial, staleTime: 0 });
	const narrowScan = partial && project !== '';
	const scoped = useConnectionInventory(narrowScan, project || undefined);
	const inventory = narrowScan ? scoped : all;
	const incomplete = inventory.isSuccess && inventory.data.partial;
	const rosterFailed = partial && roster.isError;
	const kinds = useIntegrationKindsQuery();
	const editable = useQuery({
		...projectsQueryOptions({ editable_only: 'true' }),
		staleTime: 0,
		enabled: dataAvailable,
	});
	const managed = useManagedProjects();
	const invalidate = useInvalidate();
	const managers = new Set(managed.isSuccess ? managed.data.map((p) => p.id) : []);
	const editors = new Set(editable.isSuccess ? editable.data.map((p) => p.id) : []);
	const byKind = new Map(kinds.data?.map((k) => [k.kind, k]));
	// Filter after summarizing because a non-data integration can shadow a data connection.
	function dataConnections(scan: typeof all) {
		return scan.isSuccess
			? scan.data.connections.filter((c) => supportsIntegrationDataPage(byKind.get(c.kind)))
			: [];
	}
	const summaries = dataConnections(all);
	const connections = narrowScan ? dataConnections(scoped) : summaries;
	const projects = projectOptions([
		...summaries.flatMap((c) => c.projects),
		...(partial && roster.isSuccess ? roster.data : []),
	]);
	const labels = new Map(projects.map((p) => [p.id, p.label]));
	const kindRows = narrowScan ? [...summaries, ...connections] : summaries;
	const kindIds = new Set(kindRows.map((c) => c.kind));
	if (kind) kindIds.add(kind);
	const results = connections.flatMap((c) => {
		if ((kind && c.kind !== kind) || (source && c.scope !== source)) return [];
		const matches = c.projects.filter(
			(p) => (!project || p.id === project) && (!status || p.status === status),
		);
		if (matches.length === 0) return [];
		return [{ ...c, projects: matches.map((p) => ({ ...p, label: labels.get(p.id) ?? p.name })) }];
	});
	const filtered = project || kind || source || status;
	return (
		<>
			<div className="grid grid-cols-2 gap-3 md:grid-cols-4">
				<Select
					label="Project filter"
					value={project}
					onChange={filterBy('project')}
					options={[{ id: '', label: 'All projects' }, ...projects]}
				/>
				<Select
					label="Kind"
					value={kind}
					onChange={filterBy('kind')}
					options={[
						{ id: '', label: 'All kinds' },
						...[...kindIds].sort().map((id) => ({ id, label: byKind.get(id)?.title ?? id })),
					]}
				/>
				<Select
					label="Source"
					value={source}
					onChange={filterBy('source')}
					options={[
						{ id: '', label: 'All sources' },
						{ id: 'project', label: 'Project' },
						{ id: 'org', label: 'Organization' },
					]}
				/>
				<Select
					label="Status"
					value={status}
					onChange={filterBy('status')}
					options={[
						{ id: '', label: 'All statuses' },
						...connectionStatuses.map((id) => ({ id, label: id })),
					]}
				/>
			</div>
			{rosterFailed && (
				<Callout variant="error" className="flex flex-wrap items-center justify-between gap-2">
					Could not load the full project list. Some projects may be missing from the filter.
					<Button size="sm" isDisabled={roster.isFetching} onPress={() => void roster.refetch()}>
						Retry project list
					</Button>
				</Callout>
			)}
			{incomplete && !rosterFailed && (
				<output className="block text-sm text-muted-foreground">
					Some connections could not be listed. {!project && 'Choose a project to narrow the scan.'}
				</output>
			)}
			{(editable.isError || managed.isError) && (
				<output>Some connection actions are unavailable.</output>
			)}
			{inventory.isError || kinds.isError ? (
				<EmptyState
					message="Could not load connections."
					action={
						<Button
							onPress={() => {
								if (kinds.isError) void kinds.refetch();
								if (inventory.isError) {
									invalidate(projectKeys.list());
									void inventory.refetch();
								}
							}}
						>
							Retry
						</Button>
					}
				/>
			) : inventory.isPending || kinds.isPending ? (
				<output>Loading connections…</output>
			) : results.length === 0 ? (
				<EmptyState
					icon={<Plug />}
					message={
						filtered
							? 'No connections match these filters.'
							: incomplete
								? 'No connections found in the scanned projects.'
								: 'No connections found.'
					}
					action={
						filtered ? (
							<Button onPress={() => setFilters(emptyFilters)}>Clear filters</Button>
						) : undefined
					}
				/>
			) : (
				<ul className="divide-y rounded-lg border bg-card">
					{results.map((c) => {
						const catalog = byKind.get(c.kind);
						const local = c.scope === 'project' ? c.projects[0] : undefined;
						const data = dataAvailable && c.enabled;
						const targets = c.projects.filter(
							(p) =>
								!p.shadowed &&
								(local || c.enabled) &&
								(data ? editors.has(p.id) : managers.has(p.id)),
						);
						return (
							<li
								key={`${local?.id ?? 'org'}/${c.id}`}
								className="grid items-center gap-3 p-4 text-sm md:grid-cols-[1fr_2fr_auto]"
							>
								<div className="min-w-0">
									<h2 className="break-words font-medium">{c.name}</h2>
									<p className="text-xs text-muted-foreground">
										{catalog?.title ?? c.kind} · {local ? 'Project' : 'Organization'}
									</p>
								</div>
								<ProjectStatuses projects={c.projects} />
								<div className="flex gap-2">
									{targets.length > 0 && (
										<OpenConnection
											connection={c}
											data={data}
											targets={targets}
											partial={incomplete && !project && c.scope === 'org'}
										/>
									)}
									{local && managers.has(local.id) && managers.size > 1 && (
										<CopyAction connection={c} />
									)}
								</div>
							</li>
						);
					})}
				</ul>
			)}
		</>
	);
}

function ProjectStatuses({ projects }: { projects: (SelectOption & { status: string })[] }) {
	const { isOpen: expanded, toggle } = useDisclosure();
	const limit = 5;
	const visible = expanded ? projects : projects.slice(0, limit);
	return (
		<div>
			<ul className="space-y-1">
				{visible.map((p) => (
					<li key={p.id} className="flex flex-wrap items-center gap-2">
						<span className="break-all">{p.label}</span>
						<span className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
							{p.status}
						</span>
					</li>
				))}
			</ul>
			{projects.length > limit && (
				<Button
					variant="ghost"
					size="sm"
					className="-ml-2"
					aria-expanded={expanded}
					onPress={toggle}
				>
					{expanded ? 'Show fewer projects' : `Show ${projects.length - limit} more projects`}
				</Button>
			)}
		</div>
	);
}

function OpenConnection({
	connection,
	targets,
	data,
	partial,
}: {
	connection: Connection;
	targets: SelectOption[];
	data: boolean;
	partial: boolean;
}) {
	const dialog = useDisclosure();
	const action = data ? 'Open Data' : connection.scope === 'org' ? 'View integrations' : 'Manage';
	const path = (id: string) =>
		data
			? `/projects/${id}/data/${connection.id}`
			: `/projects/${id}/integrations?iid=${connection.id}`;
	if (targets.length === 1 && !partial)
		return (
			<LinkButton size="sm" to={path(targets[0].id)}>
				{action}
			</LinkButton>
		);
	return (
		<>
			<Button size="sm" onPress={dialog.open}>
				{action}
			</Button>
			<DialogModal
				isOpen={dialog.isOpen}
				onClose={dialog.close}
				title={`Choose a project for ${connection.name}`}
			>
				<div className="flex flex-col gap-2">
					{partial && (
						<p className="text-sm text-muted-foreground">
							Only scanned projects are shown. To check another project, close this dialog and use
							the project filter.
						</p>
					)}
					{targets.map((p) => (
						<LinkButton
							key={p.id}
							className="h-auto justify-start py-2 whitespace-normal break-all"
							to={path(p.id)}
						>
							{p.label}
						</LinkButton>
					))}
				</div>
			</DialogModal>
		</>
	);
}

function CopyAction({ connection }: { connection: Connection }) {
	const dialog = useDisclosure();
	return (
		<>
			<Button size="sm" onPress={dialog.open}>
				Copy
			</Button>
			{dialog.isOpen && <CopyDialog connection={connection} close={dialog.close} />}
		</>
	);
}

function CopyDialog({ connection, close }: { connection: Connection; close: () => void }) {
	const [destination, setDestination] = useState('');
	const [editedName, setEditedName] = useState<string>();
	const name = editedName ?? connection.name;
	const source = connection.projects[0];
	const invalidate = useInvalidate();
	const managed = useManagedProjects();
	const options =
		managed.isSuccess && !managed.isFetching
			? projectOptions(managed.data).filter((p) => p.id !== source.id)
			: [];
	const copy = useCopyIntegration(destination, { suppressErrorToast: true });
	const eligible = options.some((p) => p.id === destination);
	const validName = INTEGRATION_NAME_RE.test(name);
	const valid = eligible && validName;
	function submit() {
		if (!valid || copy.isPending) return;
		copy.mutate(
			{ source_project_id: source.id, source_integration_id: connection.id, name },
			{
				onError: (error) => {
					if (error instanceof ApiRequestError && (error.status === 403 || error.status === 404)) {
						close();
						toast.error('Cannot copy this connection. Check access to both projects.');
						invalidate(projectKeys.list(), inventoryKey);
					}
				},
				onSuccess: () => {
					invalidate(inventoryKey);
					toast.success(`Copied ${name}`);
					close();
				},
			},
		);
	}
	return (
		<FormDialog
			isOpen
			onClose={close}
			title="Copy connection"
			submitLabel="Confirm copy"
			pendingLabel="Copying…"
			isPending={copy.isPending}
			submitDisabled={!valid}
			onSubmit={submit}
		>
			<p className="break-words text-sm">
				Copy <strong>{connection.name}</strong> from {source.name} ({source.id}). Inline secrets are
				re-encrypted for the destination. External references are preserved.
			</p>
			{!connection.enabled && (
				<Callout variant="warning">
					The source is disabled. The copy will be enabled in the destination project.
				</Callout>
			)}
			<fieldset
				disabled={copy.isPending || managed.isFetching}
				className="flex min-w-0 flex-col gap-4"
			>
				<Select
					label="Destination project"
					value={eligible ? destination : ''}
					options={[
						{ id: '', label: managed.isFetching ? 'Checking access…' : 'Choose a project' },
						...options,
					]}
					onChange={(id) => {
						copy.reset();
						setDestination(id);
					}}
				/>
				<TextField
					label="Connection name"
					value={name}
					onChange={(value) => {
						copy.reset();
						setEditedName(value);
					}}
					error={
						validName
							? undefined
							: 'Use up to 32 lowercase letters, digits or hyphens, starting with a letter.'
					}
				/>
			</fieldset>
			{copy.isError && (
				<p role="alert" className="text-sm text-destructive">
					{copy.error instanceof ApiRequestError && copy.error.status === 422
						? 'Could not copy this connection. Check the destination and try a different name.'
						: 'Could not confirm the copy. Check the destination before retrying.'}
				</p>
			)}
		</FormDialog>
	);
}
