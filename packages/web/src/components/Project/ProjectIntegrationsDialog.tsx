import { hasInheritedSettings } from '@marimo-hub/core/ports/integrations';
import { asRecord } from '@marimo-hub/core/validation';
import {
	IntegrationEditorGuard,
	useIntegrationGuard,
	useIntegrationDirty,
} from './IntegrationEditorGuard';
import { FormErrorSummary } from '@/components/form/schema-form/FormErrorSummary';
import { validateCodeFields } from '@/components/form/schema-form/codeValidation';
import { lazy, Suspense, useId, useMemo, useRef, useState } from 'react';
import {
	AMBIENT_ENV_CONFLICT_HELP,
	INTEGRATION_TEST_HELP,
	validateIntegrations,
} from '@marimo-hub/core/integration-validation';
import { toast } from 'sonner';
import {
	ArrowLeft,
	Braces,
	Database,
	FlaskConical,
	FolderInput,
	HardDrive,
	Library,
	Pencil,
	Plus,
	Puzzle,
	SearchX,
	Snowflake,
	Trash2,
	Zap,
} from 'lucide-react';
import {
	Protect,
	Button,
	ComboBox,
	ConfirmDialog,
	DialogModal,
	IconButton,
	SearchField,
	Skeleton,
	TextField,
} from '@/components/ui';
import { Callout } from '@/components/ui/Callout';
import {
	SchemaForm,
	buildDefaults,
	pruneForSubmit,
	redactSecretsForRequest,
	validateValue,
} from '@/components/form/schema-form';
import type { JsonSchemaNode, UiHints } from '@/components/form/schema-form';
import {
	useCreateIntegration,
	useDeleteIntegration,
	useCopyIntegration,
	useIntegrationDetailQuery,
	useInheritedSettingsQuery,
	useSkillOwners,
	useIntegrationKindsQuery,
	useIntegrationsQuery,
	useProjectPickerQuery,
	useProjectRoleQuery,
	useQueryReadinessQuery,
	useTestIntegration,
	useUpdateIntegration,
} from '@/api/hooks';
import { isSkillList, skillErrors } from '@/lib/agentSkills';
import { ApiRequestError } from '@/api/client';
import type { IntegrationsScope } from '@/api/hooks';
import { BRAND_ICONS } from './brandIcons';
import { SqlReadinessChecklist } from './SqlReadinessChecklist';
import { useDialogTarget } from '@/hooks/useDialogTarget';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { canManageProject } from '@/lib/roles';
import { filterBySearch } from '@/lib/search';
import type { IntegrationEntry, IntegrationKind, ProjectDetail } from '@/types';

const SkillsEditor = lazy(() => import('@/components/Skills/SkillsEditor'));

// Mirrors the server's `assertValidIntegrationName` for instant feedback.
const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

type IntegrationCategory = IntegrationKind['category'];

const CATEGORY_PRESENTATION: Record<
	IntegrationCategory,
	{
		label: string;
		icon: typeof Database;
		iconClassName: string;
		badgeClassName: string;
	}
> = {
	database: {
		label: 'Database',
		icon: Database,
		iconClassName: 'bg-blue-500/[0.06] text-blue-600 dark:text-blue-300',
		badgeClassName:
			'border-blue-500/10 bg-blue-500/[0.05] text-blue-600 dark:border-blue-400/10 dark:text-blue-300',
	},
	catalog: {
		label: 'Catalog',
		icon: Library,
		iconClassName: 'bg-sky-500/[0.06] text-sky-700 dark:text-sky-300',
		badgeClassName:
			'border-sky-500/10 bg-sky-500/[0.05] text-sky-700 dark:border-sky-400/10 dark:text-sky-300',
	},
	engine: {
		label: 'Engine',
		icon: Zap,
		iconClassName: 'bg-slate-500/[0.06] text-slate-600 dark:text-slate-300',
		badgeClassName:
			'border-slate-500/10 bg-slate-500/[0.05] text-slate-600 dark:border-slate-400/10 dark:text-slate-300',
	},
	storage: {
		label: 'Storage',
		icon: HardDrive,
		iconClassName: 'bg-blue-500/[0.06] text-blue-600 dark:text-blue-300',
		badgeClassName:
			'border-blue-500/10 bg-blue-500/[0.05] text-blue-600 dark:border-blue-400/10 dark:text-blue-300',
	},
	package_registry: {
		label: 'Package registries',
		icon: Library,
		iconClassName: 'bg-slate-500/[0.06] text-slate-600 dark:text-slate-300',
		badgeClassName:
			'border-slate-500/10 bg-slate-500/[0.05] text-slate-600 dark:border-slate-400/10 dark:text-slate-300',
	},
	other: {
		label: 'Other',
		icon: Puzzle,
		iconClassName: 'bg-slate-500/[0.06] text-slate-600 dark:text-slate-300',
		badgeClassName:
			'border-slate-500/10 bg-slate-500/[0.05] text-slate-600 dark:border-slate-400/10 dark:text-slate-300',
	},
};

// Lucide fallbacks for kinds without a vendor mark in `brand.icon`.
const KIND_ICONS: Record<string, typeof Database> = {
	custom_env: Braces,
};

const CATEGORY_ORDER = Object.keys(CATEGORY_PRESENTATION).filter(
	(key): key is IntegrationCategory => Object.hasOwn(CATEGORY_PRESENTATION, key),
);

function getKindPresentation(kind: IntegrationKind | undefined) {
	const category = kind?.category ?? 'other';
	const presentation = CATEGORY_PRESENTATION[category];
	const brandIcon = kind?.brand.icon === undefined ? undefined : BRAND_ICONS[kind.brand.icon];
	const Icon =
		brandIcon ??
		(kind?.kind.startsWith('iceberg_') ? Snowflake : kind && KIND_ICONS[kind.kind]) ??
		presentation.icon;
	// A brand hex can't be a Tailwind class, so vendor logos are tinted inline.
	const iconStyle = brandIcon && kind ? { color: kind.brand.color } : undefined;
	return { ...presentation, Icon, iconStyle };
}

function exportsAmbientEnv(schema: JsonSchemaNode, config: Record<string, unknown>): boolean {
	const property = schema.properties?.ambient_env;
	return property !== undefined && (config.ambient_env ?? property.default) === true;
}

type View =
	| { mode: 'list' }
	| { mode: 'catalog' }
	| { mode: 'copy' }
	| { mode: 'create'; kind: IntegrationKind }
	| { mode: 'edit'; entry: IntegrationEntry };

export function ProjectIntegrationsPanel({
	project,
	modalEditor = false,
}: {
	project: ProjectDetail;
	modalEditor?: boolean;
}) {
	return (
		<IntegrationEditorGuard>
			<IntegrationsContent
				scope={{ pid: project.id }}
				canManage={canManageProject(project.your_role)}
				modalEditor={modalEditor}
			/>
		</IntegrationEditorGuard>
	);
}

export interface OrgIntegrationsDialogProps {
	isOpen: boolean;
	onClose: () => void;
}

// No client-side gating: only super admins can open this, and the server
// rejects everyone else anyway.
export function OrgIntegrationsDialog({ isOpen, onClose }: OrgIntegrationsDialogProps) {
	return (
		<IntegrationEditorGuard>
			<IntegrationsDialog isOpen={isOpen} onClose={onClose} />
		</IntegrationEditorGuard>
	);
}

function IntegrationsDialog({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
	const guard = useIntegrationGuard();
	return (
		<DialogModal
			isOpen={isOpen}
			onClose={() =>
				guard.requestLeave(() => {
					guard.reset();
					onClose();
				})
			}
			title="Org integrations"
			width="xl"
		>
			<IntegrationsContent key={String(isOpen)} scope="org" canManage enabled={isOpen} />
		</DialogModal>
	);
}

function blocksIntegrationEditor(query: {
	isError: boolean;
	isRefetchError: boolean;
	error: unknown;
}) {
	if (!query.isRefetchError) return query.isError;
	const { error } = query;
	return !(
		error instanceof TypeError ||
		(error instanceof ApiRequestError && (error.status === undefined || error.status >= 500))
	);
}

function IntegrationsContent({
	scope,
	canManage,
	enabled = true,
	modalEditor = false,
}: {
	scope: IntegrationsScope;
	canManage: boolean;
	enabled?: boolean;
	modalEditor?: boolean;
}) {
	const [view, setView] = useState<View>({ mode: 'list' });
	const guard = useIntegrationGuard();
	const kindsQuery = useIntegrationKindsQuery(enabled);
	const entriesQuery = useIntegrationsQuery(scope, enabled);
	const kinds = kindsQuery.data;
	const entries = entriesQuery.data;
	const closeEditor = () => {
		guard.reset();
		setView({ mode: 'list' });
	};
	const title =
		view.mode === 'catalog'
			? 'Add integration'
			: view.mode === 'copy'
				? 'Copy integration'
				: view.mode === 'create'
					? `Add ${view.kind.title}`
					: view.mode === 'edit'
						? `Edit ${view.entry.name}`
						: scope === 'org'
							? 'Org integrations'
							: 'Integrations';

	const header = view.mode !== 'list' &&
		(!modalEditor || view.mode === 'create' || view.mode === 'copy') && (
			<div className="flex items-center gap-3">
				<button
					type="button"
					className="flex w-fit items-center gap-1 rounded-sm text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					onClick={() =>
						guard.requestLeave(() => {
							guard.reset();
							setView(
								view.mode === 'create' || view.mode === 'copy'
									? { mode: 'catalog' }
									: { mode: 'list' },
							);
						})
					}
				>
					<ArrowLeft className="size-3.5" aria-hidden />
					Back
				</button>
				{!modalEditor && <h3 className="font-semibold">{title}</h3>}
			</div>
		);

	const loadFailed =
		view.mode === 'list'
			? kindsQuery.isError || entriesQuery.isError
			: blocksIntegrationEditor(kindsQuery) || blocksIntegrationEditor(entriesQuery);
	if (
		loadFailed ||
		kinds === undefined ||
		entries === undefined ||
		kinds === null ||
		entries === null
	) {
		return (
			<div className="flex flex-col gap-4 text-sm">
				{header}
				{loadFailed ? (
					<div role="alert" className="space-y-3">
						<p className="text-destructive">Could not load integrations.</p>
						<Button
							onPress={() => {
								void kindsQuery.refetch();
								void entriesQuery.refetch();
							}}
						>
							Retry integrations
						</Button>
					</div>
				) : kinds === undefined || entries === undefined ? (
					<Skeleton className="h-24" />
				) : (
					<p className="text-muted-foreground">Integrations are not enabled on this deployment.</p>
				)}
			</div>
		);
	}

	const editor = canManage && view.mode !== 'list' && (
		<div className="flex flex-col gap-4 text-sm">
			{header}
			{view.mode === 'catalog' ? (
				<CatalogView
					kinds={kinds}
					onPick={(kind) => setView({ mode: 'create', kind })}
					onCopy={scope === 'org' ? undefined : () => setView({ mode: 'copy' })}
				/>
			) : view.mode === 'copy' ? (
				scope !== 'org' ? (
					<CopyView pid={scope.pid} kinds={kinds} onDone={closeEditor} />
				) : null
			) : view.mode === 'create' ? (
				<EditorView scope={scope} kind={view.kind} onDone={closeEditor} />
			) : view.mode === 'edit' ? (
				<EditorView
					key={view.entry.id}
					scope={scope}
					kind={kinds.find((k) => k.kind === view.entry.kind)}
					entry={view.entry}
					onDone={closeEditor}
				/>
			) : null}
		</div>
	);

	return (
		<div className="flex flex-col gap-4 text-sm">
			{!modalEditor && editor}
			{(modalEditor || !editor) && (
				<ListView
					scope={scope}
					entries={entries}
					kinds={kinds}
					canManage={canManage}
					onAdd={() => setView({ mode: 'catalog' })}
					onEdit={(entry) => setView({ mode: 'edit', entry })}
				/>
			)}
			{modalEditor && editor && (
				<DialogModal
					isOpen
					onClose={() => guard.requestLeave(closeEditor)}
					title={title}
					width="xl"
				>
					{editor}
				</DialogModal>
			)}
		</div>
	);
}

function InheritedSettings({ pid, iid }: { pid: string; iid: string }) {
	const query = useInheritedSettingsQuery(pid, iid);
	if (query.isError) return <p role="alert">Could not load inherited settings.</p>;
	if (!query.isFetchedAfterMount || !query.data) return <Skeleton className="h-24" />;
	const settings = query.data;
	return (
		<div className="space-y-4 text-sm">
			<p className="text-muted-foreground">
				Super admins manage this entry in Org integrations. To override it, add a project
				integration with the same name.
			</p>
			{settings.kind === 'mcp_server' ? (
				<>
					<p>
						<strong>Allowed tools</strong>
						<br />
						{settings.allowed_tools?.map((tool) => tool.name).join(', ') || 'None'}
					</p>
					<p>
						<strong>Send user identity</strong>
						<br />
						{settings.send_user_identity ? 'Yes' : 'No'}
					</p>
				</>
			) : (
				<>
					<h3 className="font-medium">Instructions</h3>
					<pre className="whitespace-pre-wrap break-words">
						{settings.instructions || 'No instructions configured.'}
					</pre>
					<Suspense fallback={<Skeleton className="h-24" />}>
						<SkillsEditor skills={settings.skills ?? []} />
					</Suspense>
				</>
			)}
		</div>
	);
}

function ListView({
	scope,
	entries,
	kinds,
	canManage,
	onAdd,
	onEdit,
}: {
	scope: IntegrationsScope;
	entries: IntegrationEntry[];
	kinds: IntegrationKind[];
	canManage: boolean;
	onAdd: () => void;
	onEdit: (entry: IntegrationEntry) => void;
}) {
	const [query, setQuery] = useState('');
	const updateIntegration = useUpdateIntegration(scope);
	const deleteIntegration = useDeleteIntegration(scope);
	const confirmDelete = useDialogTarget<IntegrationEntry>();
	const settings = useDialogTarget<string>();
	const isInherited = (entry: IntegrationEntry) => scope !== 'org' && entry.scope === 'org';
	const canView = (entry: IntegrationEntry) =>
		canManage && isInherited(entry) && hasInheritedSettings(entry);
	const selected = entries.find((entry) => entry.id === settings.target && canView(entry));
	const kindsByName = new Map(kinds.map((kind) => [kind.kind, kind]));
	const validationResults = validateIntegrations(entries, kinds);
	const visibleEntries = filterBySearch(entries, query, (entry) => {
		const kind = kindsByName.get(entry.kind);
		return `${entry.name} ${entry.kind} ${kind?.title ?? ''} ${kind?.category ?? ''}`;
	});

	const toggleEnabled = (entry: IntegrationEntry) => {
		updateIntegration.mutate(
			{ id: entry.id, enabled: !entry.enabled },
			{
				onSuccess: () =>
					toast.success(entry.enabled ? `${entry.name} disabled` : `${entry.name} enabled`),
			},
		);
	};

	const handleRemove = () => {
		const target = confirmDelete.target;
		if (!target) return;
		deleteIntegration.mutate(target.id, {
			onSuccess: () => {
				toast.success('Integration deleted');
				confirmDelete.close();
			},
		});
	};

	return (
		<>
			<div className="flex flex-col gap-3 border-b pb-4">
				<div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
					<p className="max-w-3xl text-muted-foreground">
						{scope === 'org'
							? 'Connections, tools, and shared configuration for new sessions across all projects. ' +
								'A project overrides (or opts out of) an org integration by creating ' +
								'one with the same name.'
							: 'Connections, tools, and shared configuration for this project. Changes apply to new ' +
								'sessions. Running sessions keep their current configuration.'}
					</p>
					<Protect can={canManage}>
						<Button variant="primary" onPress={onAdd} className="shrink-0">
							<Plus className="size-4" aria-hidden />
							Add integration
						</Button>
					</Protect>
				</div>
				{entries.length > 0 && (
					<div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
						<SearchField
							aria-label="Search configured integrations"
							placeholder="Search integrations…"
							value={query}
							onChange={setQuery}
							className="w-full sm:max-w-sm"
						/>
						<p className="shrink-0 text-xs tabular-nums text-muted-foreground" aria-live="polite">
							{visibleEntries.length === entries.length
								? `${entries.length} integration${entries.length === 1 ? '' : 's'}`
								: `${visibleEntries.length} of ${entries.length} integrations`}
						</p>
					</div>
				)}
			</div>

			{validationResults.map((result) => (
				<Callout
					key={`${result.ruleId}:${result.integrationIds.join(',')}`}
					variant={result.severity}
				>
					<p className="font-medium">{result.title}</p>
					<p className="mt-1 text-muted-foreground">
						{result.message}
						{canManage && result.remedy ? ` ${result.remedy}` : null}
					</p>
				</Callout>
			))}

			{entries.length === 0 ? (
				<div className="flex flex-col items-center gap-3 rounded-xl border border-dashed bg-muted/20 px-6 py-12 text-center">
					<div className="flex size-11 items-center justify-center rounded-xl bg-primary/10 text-primary">
						<Puzzle className="size-5" aria-hidden />
					</div>
					<div>
						<p className="font-medium">No integrations yet.</p>
						<p className="mt-1 text-xs text-muted-foreground">
							Add an integration to make it available to new project sessions.
						</p>
					</div>
				</div>
			) : visibleEntries.length === 0 ? (
				<div className="flex flex-col items-center gap-3 rounded-xl border border-dashed bg-muted/20 px-6 py-12 text-center">
					<SearchX className="size-5 text-muted-foreground" aria-hidden />
					<div>
						<p className="font-medium">No matching integrations</p>
						<p className="mt-1 text-xs text-muted-foreground">Try a different search term.</p>
					</div>
					<Button variant="ghost" size="sm" onPress={() => setQuery('')}>
						Clear Search
					</Button>
				</div>
			) : (
				<ul className="grid grid-cols-1 gap-3 lg:grid-cols-2">
					{visibleEntries.map((entry) => {
						const kind = kindsByName.get(entry.kind);
						const presentation = getKindPresentation(kind);
						const { Icon } = presentation;
						return (
							<li
								key={entry.id}
								data-testid="integration-row"
								className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-3.5 shadow-xs sm:flex-row sm:items-center sm:justify-between"
							>
								<span className="flex min-w-0 items-center gap-3">
									<span
										className={`flex size-10 shrink-0 items-center justify-center rounded-lg ${presentation.iconClassName}`}
									>
										<Icon className="size-5" style={presentation.iconStyle} aria-hidden />
									</span>
									<span className="flex min-w-0 flex-col gap-1">
										<span className="flex min-w-0 items-center gap-1.5">
											<code className="truncate text-xs font-medium">{entry.name}</code>
											{!entry.enabled && (
												<span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
													disabled
												</span>
											)}
											{isInherited(entry) && (
												<span
													className="rounded-full border border-primary/20 bg-primary/[0.06] px-2 py-0.5 text-[10px] font-medium text-primary"
													title="Managed by your org's super admins; inherited by every project."
												>
													org
												</span>
											)}
											{entry.shadowed && (
												<span
													className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
													title="Overridden by this project's same-name integration."
												>
													overridden
												</span>
											)}
										</span>
										<span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
											<span className="truncate">{kind?.title ?? entry.kind}</span>
											<span aria-hidden>·</span>
											<span className="shrink-0 tabular-nums">v{entry.current_version}</span>
										</span>
									</span>
								</span>
								{canView(entry) && (
									<Button
										variant="ghost"
										size="sm"
										aria-label={`View ${entry.name}`}
										onPress={() => settings.open(entry.id)}
									>
										View
									</Button>
								)}
								<Protect can={canManage && !isInherited(entry)}>
									<span className="flex shrink-0 items-center justify-end gap-1 border-t pt-2 sm:border-0 sm:pt-0">
										<Button variant="ghost" size="sm" onPress={() => toggleEnabled(entry)}>
											{entry.enabled ? 'Disable' : 'Enable'}
										</Button>
										<IconButton
											label={`Edit ${entry.name}`}
											tooltip="Edit"
											onPress={() => onEdit(entry)}
										>
											<Pencil className="size-4" aria-hidden />
										</IconButton>
										<IconButton
											label={`Delete ${entry.name}`}
											tooltip="Delete"
											tone="danger"
											onPress={() => confirmDelete.open(entry)}
										>
											<Trash2 className="size-4" aria-hidden />
										</IconButton>
									</span>
								</Protect>
							</li>
						);
					})}
				</ul>
			)}

			{scope !== 'org' && selected && (
				<DialogModal isOpen onClose={settings.close} title={selected.name} width="xl">
					<InheritedSettings pid={scope.pid} iid={selected.id} />
				</DialogModal>
			)}
			<ConfirmDialog
				isOpen={confirmDelete.isOpen}
				onClose={confirmDelete.close}
				title="Delete integration"
				description={`Delete "${confirmDelete.target?.name}"? New sessions in ${scope === 'org' ? 'every project' : 'this project'} will no longer receive it.`}
				confirmLabel="Delete"
				pendingLabel="Deleting..."
				isPending={deleteIntegration.isPending}
				onConfirm={handleRemove}
			/>
		</>
	);
}

function CatalogView({
	kinds,
	onPick,
	onCopy,
}: {
	kinds: IntegrationKind[];
	onPick: (kind: IntegrationKind) => void;
	onCopy?: () => void;
}) {
	const [query, setQuery] = useState('');
	const [category, setCategory] = useState<'all' | IntegrationCategory>('all');
	const categoryCounts = new Map<IntegrationCategory, number>();
	for (const kind of kinds) {
		categoryCounts.set(kind.category, (categoryCounts.get(kind.category) ?? 0) + 1);
	}
	const categories = CATEGORY_ORDER.filter((value) => categoryCounts.has(value));
	const searchedKinds = filterBySearch(
		kinds,
		query,
		(kind) =>
			`${kind.title} ${kind.kind} ${kind.description} ${kind.category} ${kind.requirements.join(' ')}`,
	);
	const visibleKinds =
		category === 'all' ? searchedKinds : searchedKinds.filter((kind) => kind.category === category);

	return (
		<>
			<div className="flex flex-col gap-3 border-b pb-4">
				<div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
					<SearchField
						aria-label="Search integration catalog"
						placeholder="Search by name, category, or package…"
						value={query}
						onChange={setQuery}
						className="w-full sm:max-w-md"
					/>
					{onCopy && (
						<Button variant="ghost" onPress={onCopy} className="shrink-0">
							<FolderInput className="size-4" aria-hidden />
							Copy from another project
						</Button>
					)}
				</div>
				<fieldset className="flex flex-wrap gap-2">
					<legend className="sr-only">Filter integration categories</legend>
					<button
						type="button"
						aria-pressed={category === 'all'}
						onClick={() => setCategory('all')}
						className="rounded-full border bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-ring hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[active=true]:border-primary/30 data-[active=true]:bg-primary/10 data-[active=true]:text-primary"
						data-active={category === 'all'}
					>
						All <span className="tabular-nums opacity-70">{kinds.length}</span>
					</button>
					{categories.map((value) => {
						const presentation = CATEGORY_PRESENTATION[value];
						const CategoryIcon = presentation.icon;
						return (
							<button
								key={value}
								type="button"
								aria-pressed={category === value}
								onClick={() => setCategory(value)}
								className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${presentation.badgeClassName} ${category === value ? 'ring-1 ring-current' : ''}`}
							>
								<CategoryIcon className="size-3.5" aria-hidden />
								{presentation.label}{' '}
								<span className="tabular-nums opacity-70">{categoryCounts.get(value)}</span>
							</button>
						);
					})}
				</fieldset>
			</div>

			{visibleKinds.length === 0 ? (
				<div className="flex flex-col items-center gap-3 rounded-xl border border-dashed bg-muted/20 px-6 py-12 text-center">
					<SearchX className="size-5 text-muted-foreground" aria-hidden />
					<div>
						<p className="font-medium">No matching integration types</p>
						<p className="mt-1 text-xs text-muted-foreground">Try another search or category.</p>
					</div>
					<Button
						variant="ghost"
						size="sm"
						onPress={() => {
							setQuery('');
							setCategory('all');
						}}
					>
						Clear Filters
					</Button>
				</div>
			) : (
				<ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
					{visibleKinds.map((kind) => {
						const presentation = getKindPresentation(kind);
						const { Icon } = presentation;
						return (
							<li key={kind.kind} className="min-w-0">
								<button
									type="button"
									data-testid="kind-card"
									onClick={() => onPick(kind)}
									className="group flex h-full w-full flex-col items-start gap-3 rounded-xl border border-input bg-card p-4 text-left shadow-xs transition-[border-color,box-shadow,transform] hover:-translate-y-0.5 hover:border-ring hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-reduce:transform-none"
								>
									<span className="flex w-full items-start justify-between gap-3">
										<span
											className={`flex size-10 shrink-0 items-center justify-center rounded-lg transition-transform group-hover:scale-105 motion-reduce:transform-none ${presentation.iconClassName}`}
										>
											<Icon className="size-5" style={presentation.iconStyle} aria-hidden />
										</span>
										<span
											className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${presentation.badgeClassName}`}
										>
											{presentation.label}
										</span>
									</span>
									<span className="flex min-w-0 flex-1 flex-col gap-1.5">
										<span className="text-sm font-semibold">{kind.title}</span>
										<span className="line-clamp-2 text-xs leading-5 text-muted-foreground">
											{kind.description}
										</span>
									</span>
									{kind.requirements.length > 0 && (
										<span className="w-full truncate border-t pt-2.5 text-[11px] text-muted-foreground/80">
											Notebook packages: <code>{kind.requirements.join(', ')}</code>
										</span>
									)}
								</button>
							</li>
						);
					})}
				</ul>
			)}
		</>
	);
}

function CopyView({
	pid,
	kinds,
	onDone,
}: {
	pid: string;
	kinds: IntegrationKind[];
	onDone: () => void;
}) {
	const [projectInput, setProjectInput] = useState('');
	const [sourcePid, setSourcePid] = useState<string>();
	const [sourceEntry, setSourceEntry] = useState<IntegrationEntry>();
	const [name, setName] = useState('');
	const [nameError, setNameError] = useState<string>();
	useIntegrationDirty(sourcePid !== undefined || name !== '');
	const projectsQuery = useProjectPickerQuery(true);
	const sourceProject = useProjectRoleQuery(sourcePid);
	const canManageSource = canManageProject(sourceProject.data?.your_role ?? null);
	// Entries (and with them the pick/submit form) wait for a resolved manager
	// role — otherwise a viewer could select and submit before the role check
	// lands and get a failed POST instead of the explanation below.
	const entriesQuery = useIntegrationsQuery({ pid: sourcePid ?? '' }, canManageSource);
	const copyIntegration = useCopyIntegration(pid);
	const kindsByName = new Map(kinds.map((kind) => [kind.kind, kind]));

	const normalizedProjectInput = projectInput.trim().toLowerCase();
	const projectOptions = (projectsQuery.data ?? []).flatMap((project) =>
		project.id !== pid && project.name.toLowerCase().includes(normalizedProjectInput)
			? [{ id: project.id, textValue: project.name }]
			: [],
	);

	// Only the source project's own instances: inherited org entries already
	// reach the destination through inheritance.
	const entries = (entriesQuery.data ?? []).filter((e) => e.scope !== 'org');

	const pickProject = (id: string) => {
		setSourcePid(id);
		setSourceEntry(undefined);
		setProjectInput(projectsQuery.data?.find((p) => p.id === id)?.name ?? id);
	};

	const submit = async () => {
		if (!sourcePid || !sourceEntry) return;
		const trimmed = name.trim();
		if (!NAME_RE.test(trimmed)) {
			setNameError('Lowercase letters, digits, and hyphens; starting with a letter.');
			return;
		}
		setNameError(undefined);
		try {
			await copyIntegration.mutateAsync({
				source_project_id: sourcePid,
				source_integration_id: sourceEntry.id,
				name: trimmed,
			});
			toast.success(`Copied ${trimmed}`);
			onDone();
		} catch {
			return;
		}
	};

	return (
		<div className="flex flex-col gap-4">
			<p className="max-w-3xl text-muted-foreground">
				Copy an integration&apos;s current config from a project you manage. Secrets are
				re-encrypted for this project; the copy starts its own version history.
			</p>
			{/* An errored roster must not masquerade as "no matching projects". */}
			{projectsQuery.isError ? (
				<p className="text-destructive">Could not load the project list. Go back and retry.</p>
			) : (
				<ComboBox
					label="Source project"
					placeholder="Search projects…"
					inputValue={projectInput}
					onInputChange={(value) => {
						setProjectInput(value);
						setSourcePid(undefined);
						setSourceEntry(undefined);
					}}
					options={projectOptions}
					onSelect={pickProject}
					renderOption={(option) => <span className="truncate text-sm">{option.textValue}</span>}
					emptyState={
						projectsQuery.data === undefined ? 'Loading projects…' : 'No matching projects'
					}
				/>
			)}

			{sourcePid && sourceProject.data && !canManageSource ? (
				<p className="text-muted-foreground">
					You need the <code>manager</code> role on both projects to copy an integration.
				</p>
			) : sourcePid && (entriesQuery.isError || sourceProject.isError) ? (
				<p className="text-destructive">Could not load that project&apos;s integrations.</p>
			) : sourcePid && canManageSource && entriesQuery.data !== undefined ? (
				entries.length === 0 ? (
					<p className="text-muted-foreground">That project has no integrations of its own.</p>
				) : (
					<fieldset className="flex flex-col gap-2">
						<legend className="pb-1 text-xs font-medium text-muted-foreground">
							Integration to copy
						</legend>
						<ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
							{entries.map((entry) => {
								const kind = kindsByName.get(entry.kind);
								const presentation = getKindPresentation(kind);
								const { Icon } = presentation;
								const selected = sourceEntry?.id === entry.id;
								return (
									<li key={entry.id}>
										<button
											type="button"
											data-testid="copy-source-row"
											aria-pressed={selected}
											onClick={() => {
												setSourceEntry(entry);
												setName(entry.name);
												setNameError(undefined);
											}}
											className={`flex w-full items-center gap-3 rounded-xl border bg-card p-3 text-left shadow-xs transition-colors hover:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${selected ? 'border-primary/40 ring-1 ring-primary/30' : 'border-input'}`}
										>
											<span
												className={`flex size-9 shrink-0 items-center justify-center rounded-lg ${presentation.iconClassName}`}
											>
												<Icon className="size-4.5" style={presentation.iconStyle} aria-hidden />
											</span>
											<span className="flex min-w-0 flex-col">
												<code className="truncate text-xs font-medium">{entry.name}</code>
												<span className="truncate text-xs text-muted-foreground">
													{kind?.title ?? entry.kind}
												</span>
											</span>
										</button>
									</li>
								);
							})}
						</ul>
					</fieldset>
				)
			) : sourcePid ? (
				<Skeleton className="h-16" />
			) : null}

			{sourceEntry && (
				<form
					className="flex flex-col gap-4 border-t pt-4"
					onSubmit={(e) => {
						e.preventDefault();
						void submit();
					}}
				>
					<TextField
						label="Name in this project"
						value={name}
						onChange={setName}
						error={nameError}
					/>
					<div className="flex justify-end">
						<Button type="submit" variant="primary" isDisabled={copyIntegration.isPending}>
							{copyIntegration.isPending ? 'Copying…' : 'Copy integration'}
						</Button>
					</div>
				</form>
			)}
		</div>
	);
}

function EditorView({
	scope,
	kind,
	entry,
	onDone,
}: {
	scope: IntegrationsScope;
	kind: IntegrationKind | undefined;
	entry?: IntegrationEntry;
	onDone: () => void;
}) {
	const editing = entry !== undefined;
	const detailQuery = useIntegrationDetailQuery(scope, entry?.id);
	const [opened, setOpened] = useState<typeof detailQuery.data>();
	if (opened && blocksIntegrationEditor(detailQuery)) {
		setOpened(undefined);
	} else if (!opened && detailQuery.isFetchedAfterMount && detailQuery.isSuccess) {
		setOpened(detailQuery.data);
	}
	const detail = opened?.detail;
	if (!kind) {
		// A stored custom kind may be unavailable after a deployment change.
		return <p className="text-muted-foreground">This integration&apos;s kind is not available.</p>;
	}
	if (editing && detailQuery.isError && !opened) {
		return <p className="text-destructive">Could not load this integration. Go back and retry.</p>;
	}
	if (editing && detail === undefined) return <Skeleton className="h-40" />;
	return (
		<EditorForm
			key={detail?.id ?? kind.kind}
			scope={scope}
			kind={kind}
			initialName={detail?.name ?? ''}
			initialConfig={detail?.config ?? asRecord(buildDefaults(kind.json_schema)) ?? {}}
			entryId={detail?.id}
			version={detail?.current_version}
			etag={opened?.etag ?? (detail && JSON.stringify(detail.updated_at))}
			onDone={onDone}
		/>
	);
}

function EditorForm({
	scope,
	kind,
	initialName,
	initialConfig,
	entryId,
	version,
	etag,
	onDone,
}: {
	scope: IntegrationsScope;
	kind: IntegrationKind;
	initialName: string;
	initialConfig: Record<string, unknown>;
	entryId?: string;
	version?: number;
	etag?: string;
	onDone: () => void;
}) {
	const editing = entryId !== undefined;
	const schema = kind.json_schema as JsonSchemaNode;
	const optInId = useId();
	const initialOptIn = initialConfig.allow_skill_updates_from_chat;
	const isAgentContext = kind.kind === 'agent_context';
	const hints: UiHints = { ...kind.ui_hints };
	if (isAgentContext) {
		for (const key of ['opencode_json', 'claude_settings_json']) {
			hints[key] = { ...hints[key], advanced: true, group: 'Advanced settings' };
		}
	}
	const [name, setName] = useState(initialName);
	const [config, setConfig] = useState(initialConfig);
	const skillList = config.skills ?? [];
	const skills =
		isAgentContext && schema.properties?.skills && isSkillList(skillList) ? skillList : undefined;
	const owners = useSkillOwners(scope, entryId, name.trim(), !!skills);
	const hasSkills = (skills?.length ?? 0) > 0;
	const checking =
		hasSkills && (owners.isFetching || !owners.isFetchedAfterMount || owners.isError);
	const taken = owners.isFetchedAfterMount && owners.isSuccess ? owners.data : undefined;
	const [checkingSave, setCheckingSave] = useState(false);
	const [validationMode, setValidationMode] = useState<'save' | 'test' | null>(null);
	const form = useRef<HTMLFormElement>(null);
	const openSkill = useRef<(index: number) => void>(null);
	const [baseline] = useState(() => JSON.stringify({ name: initialName, config: initialConfig }));
	const dirty = JSON.stringify({ name, config }) !== baseline;
	useIntegrationDirty(dirty);
	const savedSkills = initialConfig.skills ?? [];
	const createIntegration = useCreateIntegration(scope);
	const updateIntegration = useUpdateIntegration(scope);
	const testIntegration = useTestIntegration(scope);
	const readinessConfig = useMemo(
		() => asRecord(redactSecretsForRequest(schema, pruneForSubmit(schema, config), config)) ?? {},
		[schema, config],
	);
	const debouncedReadinessConfig = useDebouncedValue(readinessConfig);
	const readinessQuery = useQueryReadinessQuery(
		scope,
		{ kind: kind.kind, config: debouncedReadinessConfig },
		kind.kind === 'iceberg_rest',
	);
	const isPending = checkingSave || createIntegration.isPending || updateIntegration.isPending;

	const conflict =
		updateIntegration.error instanceof ApiRequestError && updateIntegration.error.status === 412;
	const saveDisabled = isPending || conflict || checking;
	const validateDraft = (requireName: boolean, peers?: ReadonlyMap<string, string>) => {
		const nextErrors = {
			...validateValue(
				schema,
				skills ? { ...config, skills: undefined } : config,
				'',
				true,
				kind.secret_sources,
			),
			...validateCodeFields(schema, config, hints),
			...(skills && skillErrors(skills, peers)),
		};
		if (requireName && !NAME_RE.test(name.trim())) {
			nextErrors.__name = 'Lowercase letters, digits, and hyphens; starting with a letter.';
		}
		return nextErrors;
	};
	const errors = validationMode ? validateDraft(validationMode === 'save', taken) : {};

	const prepareConfig = ({ requireName = false } = {}) => {
		setValidationMode(requireName ? 'save' : 'test');
		return Object.keys(validateDraft(requireName)).length > 0
			? undefined
			: asRecord(pruneForSubmit(schema, config));
	};

	const checkOwners = async () => {
		const fresh = await owners.refetch({ throwOnError: true });
		if (!fresh.isSuccess) throw new Error('Could not check skill names');
		return fresh.data;
	};

	const submit = async () => {
		if (saveDisabled) return;
		const body = prepareConfig({ requireName: true });
		if (!body) return;
		try {
			if (skills && hasSkills) {
				setCheckingSave(true);
				const peers = await checkOwners().finally(() => setCheckingSave(false));
				if (skills.some((skill) => peers.has(skill.name))) return;
			}
			if (entryId !== undefined) {
				await updateIntegration.mutateAsync({
					id: entryId,
					etag,
					name: name.trim(),
					config: body,
				});
				toast.success('Integration updated');
			} else {
				await createIntegration.mutateAsync({ kind: kind.kind, name: name.trim(), config: body });
				toast.success('Integration added');
			}
			onDone();
		} catch {
			return;
		}
	};

	const handleTest = async () => {
		const body = prepareConfig();
		if (!body) return;
		try {
			const result = await testIntegration.mutateAsync({
				source: 'draft',
				kind: kind.kind,
				config: body,
				...(entryId ? { id: entryId } : {}),
			});
			if (result.ok) {
				toast.success(
					`Connection OK${result.latency_ms !== undefined ? ` (${result.latency_ms} ms)` : ''}${
						result.details ? ` — ${result.details}` : ''
					}`,
				);
			} else {
				toast.error(`Connection failed${result.details ? ` — ${result.details}` : ''}`);
			}
		} catch {
			return;
		}
	};

	return (
		<form
			ref={form}
			inert={isAgentContext && isPending}
			className="flex flex-col gap-4"
			onSubmit={(e) => {
				e.preventDefault();
				void submit();
			}}
		>
			<FormErrorSummary
				errors={errors}
				form={form}
				revealField={(path) => {
					const match = /^skills\[(\d+)\]/.exec(path);
					if (match) openSkill.current?.(Number(match[1]));
				}}
			/>
			<div data-schema-field="__name">
				<TextField
					label="Name"
					placeholder="prod"
					value={name}
					onChange={setName}
					error={errors.__name}
				/>
			</div>
			{kind.kind === 'iceberg_rest' && (
				<SqlReadinessChecklist
					checks={readinessQuery.data}
					isPending={readinessQuery.isPending || readinessConfig !== debouncedReadinessConfig}
					isError={readinessQuery.isError}
				/>
			)}
			<SchemaForm
				schema={schema}
				hints={hints}
				value={config}
				onChange={setConfig}
				errors={errors}
				editing={editing}
				secretSources={kind.secret_sources}
				customFields={
					isAgentContext
						? {
								allow_skill_updates_from_chat: scope !== 'org' && (
									<div key="allow_skill_updates_from_chat" className="flex flex-col gap-1">
										<label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
											<input
												type="checkbox"
												className="size-4 accent-primary"
												aria-labelledby={optInId}
												aria-describedby={`${optInId}-hint`}
												checked={config.allow_skill_updates_from_chat === true}
												onChange={({ target: { checked } }) => {
													setConfig({
														...config,
														allow_skill_updates_from_chat:
															checked === Boolean(initialOptIn) ? initialOptIn : checked,
													});
												}}
											/>
											<span id={optInId}>Allow skill updates from chat</span>
										</label>
										<p id={`${optInId}-hint`} className="pl-6 text-xs text-muted-foreground">
											Every change from chat requires review. You can still edit skills here.
										</p>
									</div>
								),
								skills: skills && (
									<Suspense key="skills" fallback={<Skeleton className="h-24" />}>
										<SkillsEditor
											skills={skills}
											taken={taken}
											ref={openSkill}
											history={
												entryId && version && etag && isSkillList(savedSkills)
													? {
															scope,
															id: entryId,
															version,
															etag,
															config: initialConfig,
															skills: savedSkills,
															dirty,
															onDone,
															checkOwners,
														}
													: undefined
											}
											onChange={(next) => setConfig({ ...config, skills: next })}
										/>
									</Suspense>
								),
							}
						: undefined
				}
			/>
			{exportsAmbientEnv(schema, config) && (
				<p className="text-sm text-muted-foreground">
					If other connections export the same variables: {AMBIENT_ENV_CONFLICT_HELP}{' '}
					{INTEGRATION_TEST_HELP}
				</p>
			)}
			{checking &&
				(owners.isError ? (
					<div role="alert" className="flex items-center gap-2 text-sm text-destructive">
						Could not check for conflicting skill names.
						<Button type="button" size="sm" onPress={() => void owners.refetch()}>
							Retry
						</Button>
					</div>
				) : (
					<output className="text-sm text-muted-foreground">Checking skill names…</output>
				))}
			{conflict && (
				<p role="alert" className="text-sm text-destructive">
					This integration changed while you were editing. Copy your unsaved changes, then reopen
					the integration to review the latest version.
				</p>
			)}
			<div className="flex justify-end gap-2 border-t pt-4">
				{kind.supports_test && (
					<Button
						type="button"
						variant="ghost"
						isDisabled={testIntegration.isPending}
						onPress={() => void handleTest()}
					>
						<FlaskConical className="size-4" aria-hidden />
						{testIntegration.isPending ? 'Testing…' : 'Test connection'}
					</Button>
				)}
				<Button type="submit" variant="primary" isDisabled={saveDisabled}>
					{isPending ? 'Saving…' : editing ? 'Save changes' : 'Add integration'}
				</Button>
			</div>
		</form>
	);
}
