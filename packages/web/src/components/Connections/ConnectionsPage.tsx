import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
	ArrowUpRight,
	Building2,
	ChevronDown,
	Copy,
	Database,
	Filter,
	Folder,
	HardDrive,
	Library,
	Plug,
	Settings2,
	Zap,
} from 'lucide-react';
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
import type { IntegrationKind } from '@/types';
import { BRAND_ICONS } from '@/components/Project/brandIcons';
import { INTEGRATION_NAME_RE } from '@/components/Project/integrationEditorUtils';
import {
	Button,
	DialogModal,
	EmptyState,
	FormDialog,
	LinkButton,
	StatusDot,
	TextField,
	Tooltip,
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
		<section
			aria-label={title}
			className="min-w-0 flex-1 overflow-auto px-3 md:px-6 lg:scroll-pt-10"
		>
			<PageTitle>{title}</PageTitle>
			<div className="mx-auto my-3 max-w-6xl space-y-3 md:my-6">
				<header className="space-y-1">
					<h1 className="text-xl font-semibold tracking-tight">{title}</h1>
					<p className="text-sm text-muted-foreground">Data connections across your projects.</p>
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

function projectIds(query: ReturnType<typeof useManagedProjects>) {
	return new Set(query.isSuccess ? query.data.map((p) => p.id) : []);
}

// Duplicate project names can differ only at the end of the ID.
const projectSelectClass =
	'[&_button]:h-auto [&_button]:min-h-10 [&_button]:py-2 max-md:[&_button]:min-h-11 [&_button>span]:whitespace-normal';

const emptyFilters = { project: '', kind: '', source: '', status: '' };

function Inventory({ dataAvailable }: { dataAvailable: boolean }) {
	const [filters, setFilters] = useState(emptyFilters);
	const { project, kind, source, status } = filters;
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
	const managers = projectIds(managed);
	const editors = projectIds(editable);
	const byKind = new Map(kinds.data?.map((k) => [k.kind, k]));
	// Filter after summarizing because a non-data integration can shadow a data connection.
	function dataConnections(scan: typeof all) {
		return scan.isSuccess
			? scan.data.connections.filter((c) => supportsIntegrationDataPage(byKind.get(c.kind)))
			: [];
	}
	const summaries = dataConnections(all);
	const connections = narrowScan ? dataConnections(scoped) : summaries;
	const filterRows = narrowScan ? [...summaries, ...connections] : summaries;
	const projects = projectOptions([
		...filterRows.flatMap((c) => c.projects),
		...(partial && roster.isSuccess ? roster.data : []),
	]);
	const labels = new Map(projects.map((p) => [p.id, p.label]));
	if (project && !labels.has(project)) projects.push({ id: project, label: 'Unavailable project' });
	const kindIds = new Set(filterRows.map((c) => c.kind));
	if (kind) kindIds.add(kind);
	const results = connections.flatMap((c) => {
		if ((kind && c.kind !== kind) || (source && c.scope !== source)) return [];
		const matches = c.projects.filter(
			(p) => (!project || p.id === project) && (!status || p.status === status),
		);
		if (matches.length === 0) return [];
		return [{ ...c, projects: matches.map((p) => ({ ...p, label: labels.get(p.id) ?? p.name })) }];
	});
	const activeCount = Object.values(filters).filter(Boolean).length;
	return (
		<>
			<CatalogFilters
				filters={filters}
				onChange={setFilters}
				activeCount={activeCount}
				resultCount={inventory.isSuccess && kinds.isSuccess ? results.length : undefined}
				projects={projects}
				providers={[...kindIds].sort().map((id) => ({ id, label: byKind.get(id)?.title ?? id }))}
			/>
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
					Some connections could not be listed.{' '}
					{!project && 'Open Filters and choose a project to narrow the scan.'}
				</output>
			)}
			{(editable.isError || managed.isError) && (
				<Callout variant="warning" className="flex flex-wrap items-center justify-between gap-2">
					Some connection actions are unavailable.
					<Button
						size="sm"
						isDisabled={editable.isFetching || managed.isFetching}
						onPress={() => {
							if (editable.isError) void editable.refetch();
							if (managed.isError) void managed.refetch();
						}}
					>
						Retry permissions
					</Button>
				</Callout>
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
						activeCount > 0
							? 'No connections match these filters.'
							: incomplete
								? 'No connections found in the scanned projects.'
								: 'No connections found.'
					}
				/>
			) : (
				<div className="overflow-clip rounded-lg border bg-card">
					<table
						aria-label="Connections"
						className="w-full table-fixed text-left text-sm max-lg:block lg:[&_:is(th,td)]:px-2 xl:[&_:is(th,td)]:px-4"
					>
						<thead className="sticky top-0 z-10 bg-muted text-xs text-muted-foreground max-lg:sr-only [&_th]:py-2 [&_th]:font-medium">
							<tr>
								<th scope="col" className="w-[22%]">
									Connection
								</th>
								<th scope="col" className="w-[21%]">
									Provider
								</th>
								<th scope="col">Project</th>
								<th scope="col" className="w-[18%]">
									Status
								</th>
								<th scope="col" className="w-40 xl:w-44">
									<span className="sr-only">Actions</span>
								</th>
							</tr>
						</thead>
						{results.map((c) => (
							<ConnectionRows
								key={`${c.scope}/${c.scope === 'project' ? c.projects[0].id : ''}/${c.id}`}
								connection={c}
								kind={byKind.get(c.kind)}
								dataAvailable={dataAvailable}
								editors={editors}
								managers={managers}
								partial={incomplete && !project && c.scope === 'org'}
							/>
						))}
					</table>
				</div>
			)}
		</>
	);
}

function CatalogFilters({
	filters,
	onChange,
	activeCount,
	resultCount,
	projects,
	providers,
}: {
	filters: typeof emptyFilters;
	onChange: (filters: typeof emptyFilters) => void;
	activeCount: number;
	resultCount?: number;
	projects: SelectOption[];
	providers: SelectOption[];
}) {
	const panel = useDisclosure();
	const panelId = useId();
	const fields: { key: keyof typeof filters; label: string; options: SelectOption[] }[] = [
		{ key: 'project', label: 'Project', options: [{ id: '', label: 'All projects' }, ...projects] },
		{ key: 'kind', label: 'Provider', options: [{ id: '', label: 'All providers' }, ...providers] },
		{
			key: 'source',
			label: 'Source',
			options: [
				{ id: '', label: 'All sources' },
				{ id: 'project', label: 'Project' },
				{ id: 'org', label: 'Organization' },
			],
		},
		{
			key: 'status',
			label: 'Status',
			options: [
				{ id: '', label: 'All statuses' },
				...connectionStatuses.map((id) => ({ id, label: id })),
			],
		},
	];
	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					size="sm"
					className="group"
					aria-expanded={panel.isOpen}
					aria-controls={panel.isOpen ? panelId : undefined}
					onPress={panel.toggle}
				>
					<Filter className="size-3.5" aria-hidden />
					Filters
					{activeCount > 0 && (
						<span className="rounded-full bg-primary px-1.5 text-primary-foreground">
							{activeCount}
							<span className="sr-only"> active</span>
						</span>
					)}
					<ChevronDown className="size-3.5 group-aria-expanded:rotate-180" aria-hidden />
				</Button>
				{activeCount > 0 && (
					<Button size="sm" variant="ghost" onPress={() => onChange(emptyFilters)}>
						Clear filters
					</Button>
				)}
				{resultCount !== undefined && (
					<output className="text-xs text-muted-foreground tabular-nums">
						{resultCount} {resultCount === 1 ? 'connection' : 'connections'}
					</output>
				)}
			</div>
			{panel.isOpen && (
				<div
					id={panelId}
					className="grid grid-cols-2 gap-3 rounded-lg border bg-card p-3 lg:grid-cols-4"
				>
					{fields.map(({ key, label, options }) => (
						<Select
							key={key}
							label={label}
							className={key === 'project' ? projectSelectClass : undefined}
							value={filters[key]}
							onChange={(value) => onChange({ ...filters, [key]: value })}
							options={options}
						/>
					))}
				</div>
			)}
		</>
	);
}

const categoryIcons = {
	database: Database,
	storage: HardDrive,
	catalog: Library,
	engine: Zap,
	other: Plug,
	package_registry: Library,
};

function ProviderIcon({ kind }: { kind?: IntegrationKind }) {
	const brand = kind?.brand;
	const logo =
		brand?.icon && Object.hasOwn(BRAND_ICONS, brand.icon) ? BRAND_ICONS[brand.icon] : undefined;
	const Icon = logo ?? categoryIcons[kind?.category ?? 'other'];
	return (
		<span
			aria-hidden
			className="grid size-7 shrink-0 place-items-center rounded-md bg-current/10 max-lg:size-5"
			style={{ color: brand?.color }}
		>
			<Icon className="size-4.5 max-lg:size-4 text-[oklch(from_currentColor_min(l,0.54)_c_h)] dark:text-[oklch(from_currentColor_max(l,0.78)_c_h)]" />
		</span>
	);
}

const statusDots = {
	Enabled: 'bg-emerald-500',
	Inherited: 'bg-blue-500',
	Overridden: 'bg-muted-foreground/60',
	'Project override': 'bg-violet-500',
	'Blocked by disabled override': 'bg-amber-500',
	'Disabled at source': 'bg-muted-foreground/60',
};

function ConnectionRows({
	connection: c,
	kind,
	dataAvailable,
	editors,
	managers,
	partial,
}: {
	connection: Omit<Connection, 'projects'> & {
		projects: (Connection['projects'][number] & SelectOption)[];
	};
	kind?: IntegrationKind;
	dataAvailable: boolean;
	editors: Set<string>;
	managers: Set<string>;
	partial: boolean;
}) {
	const { isOpen: expanded, toggle } = useDisclosure();
	const limit = 5;
	const visible = expanded ? c.projects : c.projects.slice(0, limit);
	const more = c.projects.length - limit;
	const span = visible.length + (more > 0 ? 1 : 0);
	const local = c.scope === 'project' ? c.projects[0] : undefined;
	const data = dataAvailable && c.enabled;
	const allowed = data ? editors : managers;
	const targets =
		local || c.enabled ? c.projects.filter((p) => !p.shadowed && allowed.has(p.id)) : [];
	const canCopy = local && managers.has(local.id) && managers.size > 1;
	return (
		<tbody className="group border-t hover:bg-accent/50 focus-within:bg-accent/50 max-lg:grid max-lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] max-lg:items-center max-lg:gap-x-2 max-lg:gap-y-1 max-lg:p-3 lg:[&_td]:py-1">
			{visible.map((p, index) => {
				const status = !local && p.status === 'Project override' ? 'Overridden' : p.status;
				return (
					<tr key={p.id} className="max-lg:contents lg:first:[&>td]:pt-2 lg:last:[&>td]:pb-2">
						{index === 0 && (
							<>
								<th scope="rowgroup" rowSpan={span} className="font-medium lg:py-2">
									<h2 className="wrap-anywhere">{c.name}</h2>
									{!local && (
										<span className="mt-0.5 flex items-center gap-1 text-xs font-normal text-muted-foreground">
											<Building2 aria-hidden className="size-3.5" />
											Org default
										</span>
									)}
								</th>
								<td rowSpan={span}>
									<div className="flex items-center gap-2 wrap-anywhere max-lg:text-xs max-lg:text-muted-foreground">
										<ProviderIcon kind={kind} />
										{kind?.title ?? c.kind}
									</div>
								</td>
							</>
						)}
						<td>
							<div className="flex items-center gap-1.5 max-lg:mt-1 max-lg:text-xs">
								<Folder aria-hidden className="size-3.5 shrink-0 text-muted-foreground lg:hidden" />
								<span className="wrap-anywhere">{p.label}</span>
							</div>
						</td>
						<td>
							<span className="flex items-center gap-2 text-xs max-lg:mt-1">
								<StatusDot aria-hidden className={statusDots[status]} />
								{status}
							</span>
						</td>
						{index === 0 && (
							<td
								rowSpan={span}
								className="max-lg:col-start-2 max-lg:row-span-2 max-lg:row-start-1"
							>
								<div className="flex justify-end gap-1 max-lg:-mr-2 group-focus-within:opacity-100 lg:[@media(hover:hover)_and_(not_(any-pointer:coarse))]:opacity-0 group-hover:opacity-100">
									{targets.length > 0 && (
										<OpenConnection
											connection={c}
											data={data}
											targets={targets}
											partial={partial}
										/>
									)}
									{canCopy && <CopyAction connection={c} />}
								</div>
							</td>
						)}
					</tr>
				);
			})}
			{more > 0 && (
				<tr className="max-lg:contents" aria-label={`Projects for ${c.name}`}>
					<td colSpan={2} className="max-lg:col-span-full">
						<Button
							variant="ghost"
							size="sm"
							className="-ml-2 pointer-coarse:min-h-11"
							aria-expanded={expanded}
							onPress={toggle}
						>
							{expanded ? 'Show fewer projects' : `Show ${more} more projects`}
						</Button>
					</td>
				</tr>
			)}
		</tbody>
	);
}

const actionSize = 'max-lg:size-11 max-lg:px-0 pointer-coarse:min-h-11';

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
	const chooserTitle = `Choose a project for ${connection.name}`;
	const ActionIcon = data ? ArrowUpRight : Settings2;
	const content = (
		<>
			<ActionIcon aria-hidden className="size-4.5 lg:hidden" />
			<span className="max-lg:sr-only">{action}</span>
		</>
	);
	const actionClass = `${actionSize} max-lg:border-transparent max-lg:bg-transparent max-lg:text-primary`;
	if (targets.length === 1 && !partial)
		return (
			<Tooltip content={`${action} for ${connection.name}`}>
				<LinkButton size="sm" className={actionClass} to={path(targets[0].id)}>
					{content}
				</LinkButton>
			</Tooltip>
		);
	return (
		<>
			<Tooltip content={`${action} · ${chooserTitle}`}>
				<Button size="sm" className={actionClass} onPress={dialog.open}>
					{content}
				</Button>
			</Tooltip>
			<DialogModal isOpen={dialog.isOpen} onClose={dialog.close} title={chooserTitle}>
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
			<Tooltip content={`Copy ${connection.name} to another project`}>
				<Button
					size="sm"
					variant="ghost"
					className={`${actionSize} gap-1 px-2`}
					onPress={dialog.open}
				>
					<Copy aria-hidden className="size-3.5 max-lg:size-4" />
					<span className="max-lg:sr-only">Copy</span>
				</Button>
			</Tooltip>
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
					className={projectSelectClass}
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
