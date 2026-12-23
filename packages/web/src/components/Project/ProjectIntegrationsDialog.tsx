import { OrgIntegrationImpact, useOrgImpact } from './OrgIntegrationImpact';
import type { OrgImpact } from './OrgIntegrationImpact';
import { isApiErrorCode } from '@/api/request';
import { IntegrationEditor, SkillsEditor } from './IntegrationEditor';
import {
	INTEGRATION_NAME_RE,
	blocksIntegrationEditor,
	integrationTiming,
} from './integrationEditorUtils';
import { hasInheritedSettings } from '@marimo-hub/core/ports/integrations';
import {
	IntegrationEditorGuard,
	useIntegrationGuard,
	useIntegrationDirty,
} from './IntegrationEditorGuard';
import { Suspense, useState } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { NotebookSnippet } from '@/components/DataBrowser/NotebookActions';
import { DOCS_BASE } from '@/lib/links';
import { supportsDataOperation as supports } from '@/lib/integrationBrowse';
import { integrationNotebookInfo, supportsIntegrationDataPage } from '@/lib/integrationNotebook';
import { validateIntegrations } from '@marimo-hub/core/integration-validation';
import { toast } from 'sonner';
import {
	ArrowLeft,
	Braces,
	Database,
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
	useCapabilitiesQuery,
	useUserQuery,
	useDeleteIntegration,
	useCopyIntegration,
	useInheritedSettingsQuery,
	useIntegrationKindsQuery,
	useIntegrationsQuery,
	useProjectPickerQuery,
	useProjectRoleQuery,
	useUpdateIntegration,
} from '@/api/hooks';
import type { IntegrationsScope } from '@/api/hooks';
import { BRAND_ICONS } from './brandIcons';
import { useDisclosure } from '@/hooks/useDisclosure';
import { useScopedGeneration } from '@/hooks/useGeneration';
import { useDialogTarget } from '@/hooks/useDialogTarget';
import { canEditProject, canManageProject } from '@/lib/roles';
import { filterBySearch } from '@/lib/search';
import type { IntegrationEntry, IntegrationKind, ProjectDetail } from '@/types';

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

type View =
	| { mode: 'list' }
	| { mode: 'data'; path: string }
	| { mode: 'closeTarget' }
	| { mode: 'catalog' }
	| { mode: 'copy' }
	| { mode: 'create'; kind: IntegrationKind }
	| { mode: 'edit'; entry: IntegrationEntry };

const ROW_LINK_CLASS = 'w-fit text-xs text-primary underline underline-offset-2';

function canOpenInData(kind: IntegrationKind | undefined, entry?: IntegrationEntry) {
	return supportsIntegrationDataPage(kind) && (!entry || (entry.enabled && !entry.shadowed));
}

function dataPath(pid: string, iid: string) {
	return `/projects/${encodeURIComponent(pid)}/data/${encodeURIComponent(iid)}`;
}

export function ProjectIntegrationsPanel({
	project,
	modalEditor = false,
}: {
	project: ProjectDetail;
	modalEditor?: boolean;
}) {
	const [params] = useSearchParams();
	const targetId = params.get('iid') || undefined;
	const capabilities = useCapabilitiesQuery();
	const user = useUserQuery();
	const orgSettings = useDialogTarget<string>();
	const dataAvailable = canEditProject(project.your_role)
		? capabilities.data?.data_browser?.available
		: undefined;
	return (
		<IntegrationEditorGuard>
			<IntegrationsContent
				key={targetId}
				scope={{ pid: project.id }}
				canManage={canManageProject(project.your_role)}
				modalEditor={modalEditor}
				targetId={targetId}
				openOrg={user.data?.is_super_admin ? orgSettings.open : undefined}
				dataAvailable={dataAvailable}
			/>
			{orgSettings.isOpen && user.data?.is_super_admin && (
				<OrgIntegrationsDialog
					isOpen
					onClose={orgSettings.close}
					targetId={orgSettings.target ?? undefined}
				/>
			)}
		</IntegrationEditorGuard>
	);
}

export interface OrgIntegrationsDialogProps {
	isOpen: boolean;
	targetId?: string;
	onClose: () => void;
}

export function OrgIntegrationsDialog(props: OrgIntegrationsDialogProps) {
	return (
		<IntegrationEditorGuard>
			<IntegrationsDialog {...props} />
		</IntegrationEditorGuard>
	);
}

function IntegrationsDialog({ isOpen, onClose, targetId }: OrgIntegrationsDialogProps) {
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
			title="Org defaults"
			width="xl"
		>
			<IntegrationsContent
				key={String(isOpen)}
				scope="org"
				canManage
				enabled={isOpen}
				targetId={targetId}
			/>
		</DialogModal>
	);
}

interface IntegrationLinks {
	dataAvailable?: boolean;
	targetId?: string;
	openOrg?: (iid: string) => void;
}

function CloseIntegrationTarget() {
	const { pathname, search, hash } = useLocation();
	const params = new URLSearchParams(search);
	params.delete('iid');
	return <Navigate replace to={{ pathname, search: params.toString(), hash }} />;
}

function IntegrationsContent({
	targetId,
	openOrg,
	dataAvailable,
	scope,
	canManage,
	enabled = true,
	modalEditor = false,
}: IntegrationLinks & {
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
	if (view.mode === 'data') return <Navigate to={view.path} />;
	if (view.mode === 'closeTarget') return <CloseIntegrationTarget />;

	const target =
		view.mode === 'list' && scope !== 'org' && targetId
			? entries?.find((entry) => entry.id === targetId)
			: undefined;
	const linkedEditor = scope !== 'org' && view.mode === 'edit' && view.entry.id === targetId;
	if (linkedEditor && !canManage) setView({ mode: 'list' });

	const closeEditor = () => {
		guard.reset();
		// Navigate after the dirty editor's route blocker has unmounted.
		setView({ mode: linkedEditor || target ? 'closeTarget' : 'list' });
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
							? 'Org defaults'
							: 'Integrations';

	const header = view.mode !== 'list' &&
		(!modalEditor || view.mode === 'create' || view.mode === 'copy') && (
			<div className="flex items-center gap-3">
				<button
					type="button"
					className="flex w-fit items-center gap-1 rounded-sm text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					onClick={() =>
						guard.requestLeave(() => {
							if (view.mode === 'create' || view.mode === 'copy') {
								guard.reset();
								setView({ mode: 'catalog' });
							} else closeEditor();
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

	// Keep the opened entry even if a list refresh removes it while the form is dirty.
	if (target?.scope === 'project' && canManage) {
		setView({ mode: 'edit', entry: target });
		return null;
	}

	const editing = view.mode === 'edit' ? view.entry : undefined;
	const editorKind =
		view.mode === 'create' ? view.kind : kinds.find((kind) => kind.kind === editing?.kind);
	const afterSave =
		scope !== 'org' && dataAvailable && canOpenInData(editorKind, editing)
			? (iid: string) => {
					guard.reset();
					setView({ mode: 'data', path: dataPath(scope.pid, iid) });
				}
			: undefined;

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
			) : (
				<IntegrationEditor
					key={editing?.id ?? editorKind?.kind}
					scope={scope}
					kind={editorKind}
					entry={editing}
					onDone={closeEditor}
					onOpenData={afterSave}
				/>
			)}
		</div>
	);

	return (
		<div className="flex flex-col gap-4 text-sm">
			{!modalEditor && editor}
			{(modalEditor || !editor) && (
				<ListView
					key={targetId}
					targetId={targetId}
					readOnlyTarget={target}
					onCloseTarget={closeEditor}
					openOrg={openOrg}
					dataAvailable={dataAvailable}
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
				Super admins manage this entry in Org defaults. To override it, add a project integration
				with the same name.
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

function revealRow(row: HTMLLIElement | null) {
	row?.focus({ preventScroll: true });
	row?.scrollIntoView?.({ block: 'nearest' });
}

function NotebookSetup({ entry, kind }: { entry: IntegrationEntry; kind: IntegrationKind }) {
	const setup = useDisclosure();
	const notebook = entry.capabilities?.notebook;
	if (
		!entry.enabled ||
		entry.shadowed ||
		!notebook ||
		notebook.status === 'unavailable' ||
		(notebook.status === 'check_required' && notebook.next_action !== 'open_editor')
	)
		return null;

	const title = `Notebook setup for ${entry.name}`;
	const needsSignInCheck = notebook.status === 'check_required';
	const needsDriver = kind.kind === 'sqlserver';
	const info =
		setup.isOpen && !needsSignInCheck && !needsDriver
			? integrationNotebookInfo(entry, kind)
			: undefined;
	const packages = info?.requirements ?? kind.requirements;
	return (
		<>
			<button
				type="button"
				className={ROW_LINK_CLASS}
				aria-haspopup="dialog"
				aria-label={title}
				onClick={setup.open}
			>
				Notebook setup
			</button>
			{setup.isOpen && (
				<DialogModal isOpen onClose={setup.close} title={title} width={info ? 'xl' : 'form'}>
					<div className="flex min-w-0 flex-col gap-4 text-sm">
						{needsSignInCheck ? (
							<p>
								Open an exclusive notebook editor to check whether this connection requires personal
								sign-in.
							</p>
						) : needsDriver ? (
							<p>
								Ask the integration owner which SQL Server driver to use. Install SQLAlchemy and the
								matching driver in your notebook environment.
							</p>
						) : (
							packages.length > 0 && (
								<div className="space-y-2">
									<p>
										Add any missing packages to <code>project.dependencies</code> in{' '}
										<code>pyproject.toml</code>.
									</p>
									<ul className="list-inside list-disc font-mono text-xs wrap-anywhere">
										{packages.map((pkg) => (
											<li key={pkg}>{pkg}</li>
										))}
									</ul>
								</div>
							)
						)}
						<p>Restart running notebook sessions to apply changes.</p>
						{info ? (
							<>
								<p>Paste the snippet into a Python cell. {info.description}</p>
								<NotebookSnippet snippet={info.snippet} />
							</>
						) : (
							<a className={ROW_LINK_CLASS} href={`${DOCS_BASE}/integrations`}>
								Read the integrations guide
							</a>
						)}
					</div>
				</DialogModal>
			)}
		</>
	);
}

interface IntegrationAction {
	entry: IntegrationEntry;
	action: 'Delete' | 'Disable' | 'Enable';
}

function useToggleIntegration(scope: IntegrationsScope) {
	const { mutate, isPending, error } = useUpdateIntegration(scope);
	const toggle = (entry: IntegrationEntry, done?: () => void) => {
		mutate(
			{ id: entry.id, enabled: !entry.enabled, etag: JSON.stringify(entry.updated_at) },
			{
				onSuccess: () => {
					toast.success(entry.enabled ? `${entry.name} disabled` : `${entry.name} enabled`);
					done?.();
				},
			},
		);
	};
	return { toggle, isPending, error };
}

function ListView({
	readOnlyTarget,
	onCloseTarget,
	targetId,
	openOrg,
	dataAvailable,
	scope,
	entries,
	kinds,
	canManage,
	onAdd,
	onEdit,
}: IntegrationLinks & {
	scope: IntegrationsScope;
	entries: IntegrationEntry[];
	kinds: IntegrationKind[];
	canManage: boolean;
	readOnlyTarget?: IntegrationEntry;
	onCloseTarget: () => void;
	onAdd: () => void;
	onEdit: (entry: IntegrationEntry) => void;
}) {
	const [query, setQuery] = useState('');
	const { toggle } = useToggleIntegration(scope);
	const confirm = useDialogTarget<IntegrationAction>();
	const overridesDefault = (entry: IntegrationEntry) =>
		scope !== 'org' && entries.some((peer) => peer.scope === 'org' && peer.name === entry.name);
	const settings = useDialogTarget<string>();
	const isInherited = (entry: IntegrationEntry) => scope !== 'org' && entry.scope === 'org';
	const canView = (entry: IntegrationEntry) =>
		canManage && isInherited(entry) && hasInheritedSettings(entry);
	const selected =
		readOnlyTarget ?? entries.find((entry) => entry.id === settings.target && canView(entry));
	const kindsByName = new Map(kinds.map((kind) => [kind.kind, kind]));
	const showInheritedSettings = selected && canView(selected);
	const openDataLink = (entry: IntegrationEntry) =>
		scope !== 'org' &&
		dataAvailable &&
		canOpenInData(kindsByName.get(entry.kind), entry) && (
			<Link
				to={dataPath(scope.pid, entry.id)}
				className={ROW_LINK_CLASS}
				aria-label={`Open ${entry.name} in Data`}
			>
				Open in Data
			</Link>
		);
	const validationResults = validateIntegrations(entries, kinds);
	const visibleEntries = filterBySearch(entries, query, (entry) => {
		const kind = kindsByName.get(entry.kind);
		return `${entry.name} ${entry.kind} ${kind?.title ?? ''} ${kind?.category ?? ''}`;
	});

	const toggleEnabled = (entry: IntegrationEntry) => {
		if (scope === 'org' || (entry.enabled && overridesDefault(entry))) {
			confirm.open({ entry, action: entry.enabled ? 'Disable' : 'Enable' });
			return;
		}
		toggle(entry);
	};

	return (
		<>
			<div className="flex flex-col gap-3 border-b pb-4">
				<div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
					<p className="max-w-3xl text-muted-foreground">
						{scope === 'org'
							? 'Projects inherit enabled defaults unless they have an integration with the same name.'
							: 'Connections, tools, and shared configuration for this project. A project integration overrides any org default with the same name.'}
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

			{targetId && !entries.some((entry) => entry.id === targetId) && (
				<output>This integration is unavailable. Showing all integrations.</output>
			)}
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
						const current = entry.id === targetId;
						return (
							<li
								key={entry.id}
								data-testid="integration-row"
								ref={current ? revealRow : undefined}
								tabIndex={current ? -1 : undefined}
								aria-current={current ? 'true' : undefined}
								className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-3.5 shadow-xs aria-[current=true]:ring-2 aria-[current=true]:ring-primary sm:flex-row sm:items-center sm:justify-between"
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
													title="Managed by your org's super admins. A same-name project integration takes precedence."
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
										{openDataLink(entry)}
										{dataAvailable === false && kind && <NotebookSetup entry={entry} kind={kind} />}
										{isInherited(entry) &&
											(openOrg ? (
												<button
													type="button"
													className={ROW_LINK_CLASS}
													onClick={() => openOrg(entry.id)}
												>
													Manage in Org defaults
												</button>
											) : (
												<span className="text-xs text-muted-foreground">
													Ask a super admin to change this in Org defaults.
												</span>
											))}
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
											onPress={() => confirm.open({ entry, action: 'Delete' })}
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
				<DialogModal
					isOpen
					onClose={readOnlyTarget ? onCloseTarget : settings.close}
					title={selected.name}
					width={showInheritedSettings ? 'xl' : 'md'}
				>
					{showInheritedSettings ? (
						<InheritedSettings pid={scope.pid} iid={selected.id} />
					) : (
						<div className="space-y-3 text-sm">
							<p>
								{kindsByName.get(selected.kind)?.title ?? selected.kind} ·{' '}
								{isInherited(selected) ? 'Organization default' : 'Project integration'} · v
								{selected.current_version}
							</p>
							<p>
								{selected.shadowed
									? 'A project integration overrides this shared integration.'
									: selected.enabled
										? 'Enabled'
										: 'Disabled'}
							</p>
							<p className="text-muted-foreground">
								{isInherited(selected)
									? 'A super admin can change this integration in Org defaults.'
									: 'Ask a project manager to change these settings.'}
							</p>
							{openDataLink(selected)}
						</div>
					)}
				</DialogModal>
			)}
			{confirm.target && (
				<IntegrationConfirmation scope={scope} {...confirm.target} onClose={confirm.close} />
			)}
		</>
	);
}

function IntegrationConfirmation({
	scope,
	entry,
	action,
	onClose,
}: IntegrationAction & {
	scope: IntegrationsScope;
	onClose: () => void;
}) {
	const impact = useOrgImpact(scope === 'org' ? entry : undefined);
	const remove = useDeleteIntegration(scope);
	const update = useToggleIntegration(scope);
	const conflict = isApiErrorCode(remove.error ?? update.error, 'PRECONDITION_FAILED');
	const [reviewing, setReviewing] = useState(false);
	const emergency = action === 'Disable' && impact?.canReviewDisable && !update.error;
	if (reviewing && impact) {
		return <EmergencyDisable impact={impact} onClose={onClose} />;
	}
	const deleting = action === 'Delete';
	const isPending = remove.isPending || update.isPending;
	const handleConfirm = () => {
		if (emergency) return setReviewing(true);
		if (!deleting) return update.toggle(entry, onClose);
		remove.mutate(entry, {
			onSuccess: () => {
				toast.success('Integration deleted');
				onClose();
			},
		});
	};

	return (
		<ConfirmDialog
			isOpen
			onClose={onClose}
			title={`${action} integration`}
			description={`${action} "${entry.name}"? ${deleting ? 'Deletion permanently removes all revision history. ' : ''}${
				scope === 'org'
					? 'Same-name project overrides are unaffected.'
					: 'Disabling this integration blocks inheritance. Deleting it restores inheritance if an enabled org default has the same name.'
			}`}
			confirmLabel={emergency ? 'Review emergency disable' : action}
			variant={emergency ? 'default' : action === 'Enable' ? 'primary' : 'danger'}
			pendingLabel={deleting ? 'Deleting...' : 'Updating...'}
			isPending={isPending}
			confirmDisabled={conflict || (!emergency && impact?.blocked)}
			onConfirm={handleConfirm}
		>
			{conflict ? (
				<p role="alert">
					This integration changed. Close this dialog and review the latest version.
				</p>
			) : (
				impact && <OrgIntegrationImpact impact={impact} />
			)}
		</ConfirmDialog>
	);
}

function EmergencyDisable({ impact, onClose }: { impact: OrgImpact; onClose: () => void }) {
	const { entry } = impact;
	const consequence = integrationTiming(
		entry.kind,
		'New sessions and job runs in those projects will lose this default.',
	).text;
	// Recheck the org head independently of project inventory. Never adopt a newer revision.
	const org = useIntegrationsQuery('org');
	const update = useToggleIntegration('org');
	const [name, setName] = useState('');
	const checking = !org.isFetchedAfterMount || org.fetchStatus !== 'idle' || impact.loading;
	const current = org.data?.find((item) => item.id === entry.id);
	const verified =
		org.isSuccess &&
		current?.enabled &&
		current.name === entry.name &&
		current.updated_at === entry.updated_at;
	return (
		<ConfirmDialog
			isOpen
			title="Emergency disable"
			description={`Disable "${entry.name}" without knowing which projects inherit it? ${consequence} Project overrides stay in place.`}
			confirmLabel="Disable anyway"
			confirmDisabled={
				checking || !verified || !impact.canReviewDisable || !!update.error || name !== entry.name
			}
			isPending={update.isPending}
			pendingLabel="Disabling..."
			onClose={onClose}
			onConfirm={() => update.toggle(entry, onClose)}
		>
			<TextField label={`Type ${entry.name} to confirm`} value={name} onChange={setName} />
			{checking ? (
				<output>Checking org default…</output>
			) : !verified || update.error || impact.stale ? (
				<Callout variant="error">
					Could not confirm the original version and access. Reopen Org defaults to review the
					latest settings.
				</Callout>
			) : !impact.canReviewDisable ? (
				<Callout variant="warning">
					Inventory status changed. Cancel and review the project impact again.
				</Callout>
			) : null}
		</ConfirmDialog>
	);
}

const CAPABILITY_LABELS = {
	tables: 'Browse tables',
	table_preview: 'Preview rows',
	objects: 'Browse objects',
	sql: 'Run SQL',
	notebook: 'Notebook',
	personal_sign_in: 'Personal sign-in',
} satisfies Record<keyof NonNullable<IntegrationKind['data_support']>, string>;

type Capability = keyof typeof CAPABILITY_LABELS;
const CAPABILITIES = Object.keys(CAPABILITY_LABELS).filter((key): key is Capability =>
	Object.hasOwn(CAPABILITY_LABELS, key),
);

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
	const [filters, setFilters] = useState<Capability[]>([]);
	const selected = new Set(filters);
	const capabilities = CAPABILITIES.filter((key) => kinds.some((kind) => supports(kind, key)));
	const matchingKinds = kinds.filter((kind) => filters.every((filter) => supports(kind, filter)));
	const categoryCounts = new Map<IntegrationCategory, number>();
	for (const kind of matchingKinds) {
		categoryCounts.set(kind.category, (categoryCounts.get(kind.category) ?? 0) + 1);
	}
	const categories = CATEGORY_ORDER.filter(
		(value) => categoryCounts.has(value) || category === value,
	);
	const searchedKinds = filterBySearch(
		matchingKinds,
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
						All <span className="tabular-nums opacity-70">{matchingKinds.length}</span>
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
								<span className="tabular-nums opacity-70">{categoryCounts.get(value) ?? 0}</span>
							</button>
						);
					})}
				</fieldset>
				{capabilities.length > 0 && (
					<fieldset className="flex flex-wrap gap-x-4 gap-y-2 text-xs">
						<legend className="mb-2 font-medium">Capabilities</legend>
						{capabilities.map((key) => (
							<label key={key} className="flex cursor-pointer items-center gap-1.5">
								<input
									type="checkbox"
									aria-label={CAPABILITY_LABELS[key]}
									className="accent-primary"
									checked={selected.has(key)}
									onChange={(event) =>
										setFilters(
											event.target.checked
												? [...filters, key]
												: filters.filter((value) => value !== key),
										)
									}
								/>
								{CAPABILITY_LABELS[key]}
							</label>
						))}
						<p className="w-full text-muted-foreground">
							Matches all selected capabilities. Availability depends on deployment settings,
							credentials and permissions.
						</p>
					</fieldset>
				)}
			</div>

			{visibleKinds.length === 0 ? (
				<div className="flex flex-col items-center gap-3 rounded-xl border border-dashed bg-muted/20 px-6 py-12 text-center">
					<SearchX className="size-5 text-muted-foreground" aria-hidden />
					<div>
						<p className="font-medium">No matching integration types</p>
						<p className="mt-1 text-xs text-muted-foreground">
							Try another search or remove a filter.
						</p>
					</div>
					<Button
						variant="ghost"
						size="sm"
						onPress={() => {
							setQuery('');
							setCategory('all');
							setFilters([]);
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
	const draft = useScopedGeneration(JSON.stringify([sourcePid, sourceEntry?.id, name]));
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

	const canCopy =
		canManageSource &&
		!sourceProject.isError &&
		!entriesQuery.isError &&
		entries.some((entry) => entry.id === sourceEntry?.id);
	const submit = () => {
		if (!sourcePid || !sourceEntry || !canCopy || copyIntegration.isPending) return;
		const trimmed = name.trim();
		if (!INTEGRATION_NAME_RE.test(trimmed)) {
			setNameError('Lowercase letters, digits, and hyphens; starting with a letter.');
			return;
		}
		setNameError(undefined);
		const generation = draft.current();
		copyIntegration.mutate(
			{ source_project_id: sourcePid, source_integration_id: sourceEntry.id, name: trimmed },
			{
				onSuccess() {
					toast.success(`Copied ${trimmed}`);
					if (draft.isCurrent(generation)) onDone();
				},
			},
		);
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

			{canCopy && (
				<form
					className="flex flex-col gap-4 border-t pt-4"
					onSubmit={(e) => {
						e.preventDefault();
						submit();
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

interface FocusedEditorProps {
	isDisabled?: boolean;
	scope: IntegrationsScope;
	kind: string;
	entryId?: string;
	onClose: () => void;
}

export function FocusedIntegrationEditor(props: FocusedEditorProps) {
	return (
		<IntegrationEditorGuard>
			<FocusedEditorDialog {...props} />
		</IntegrationEditorGuard>
	);
}

function FocusedEditorDialog({ scope, kind, entryId, onClose, isDisabled }: FocusedEditorProps) {
	const guard = useIntegrationGuard();
	const kinds = useIntegrationKindsQuery(true);
	const entries = useIntegrationsQuery(scope, !!entryId);
	const descriptor = kinds.data?.find((k) => k.kind === kind);
	const entry = entries.data?.find(
		(e) => e.id === entryId && e.kind === kind && (scope === 'org' || e.scope !== 'org'),
	);
	const close = () => {
		guard.reset();
		onClose();
	};
	const pending = kinds.isPending || (entryId && entries.isPending);
	const unavailable =
		blocksIntegrationEditor(kinds) ||
		!descriptor ||
		(entryId && (blocksIntegrationEditor(entries) || !entry));
	return (
		<DialogModal
			isOpen
			title={
				entryId
					? `Edit ${entry?.name ?? 'integration'}`
					: `Add ${descriptor?.title ?? 'integration'}`
			}
			width="xl"
			onClose={() => guard.requestLeave(close)}
		>
			{pending ? (
				<Skeleton className="h-24" />
			) : unavailable ? (
				<p role="alert">This integration is unavailable.</p>
			) : (
				<div className="text-sm" inert={isDisabled}>
					<IntegrationEditor scope={scope} kind={descriptor} entry={entry} onDone={close} />
				</div>
			)}
		</DialogModal>
	);
}
