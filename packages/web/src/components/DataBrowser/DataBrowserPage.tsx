import { connectionAccess, connectionOperations, operationHint } from './connectionAccess';
import { GoogleSheetsBrowser } from './GoogleSheetsBrowser';
import { TableSearch } from './TableSearch';
import { S3FilePicker } from './S3FilePicker';
import { formatBytes } from '@/lib/formatBytes';
import { canReadProjectSource, canManageProject } from '@/lib/roles';
/* oxlint-disable jsx-a11y/prefer-tag-over-role -- output cannot contain this status's paragraphs */
import { lazy, Suspense, useEffect, useEffectEvent, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Tab, TabList, TabPanel, Tabs } from 'react-aria-components';
import { ChevronDown, ChevronRight, Database, Folder, RefreshCw, Table2 } from 'lucide-react';
import { Button, Chip, EmptyState, Page, Skeleton, TextField } from '@/components/ui';
import {
	refreshBrowseQueries,
	useBrowseCapabilityQuery,
	useBrowseNamespacesQuery,
	useBrowseTableSchemaQuery,
	useBrowseTablePreview,
	useBrowseTablesQuery,
	useCapabilitiesQuery,
	useIntegrationKindsQuery,
	useIntegrationsQuery,
	useProjectQuery,
	useUserQuery,
} from '@/api/hooks';
import { BRAND_ICONS } from '@/components/Project/brandIcons';
import {
	NAMESPACE_JOINER as NS_JOIN,
	objectBrowseCapability,
	supportsObjectBrowse,
	supportsTableBrowse,
	tableBrowseCapability,
} from '@/lib/integrationBrowse';
import { integrationNotebookInfo, supportsIntegrationDataPage } from '@/lib/integrationNotebook';
import { formatRelative } from '@/lib/time';
import { errorMessage } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { ApiRequestError } from '@/api/client';
import { useTableSearchRevalidation } from '@/api/tableSearch';
import type { IntegrationEntry, IntegrationKind } from '@/types';
import { tableSnippetExport } from './notebookSeed';
import { NotebookSnippet, OpenInNotebookButton } from './NotebookActions';
import { sqlWorkspaceKey } from './sqlWorkspaceUtils';
import type { S3SqlFile } from './s3Sql';
import { ConnectionOverview } from './ConnectionOverview';
import { ObjectBrowser } from './ObjectBrowser';
import { TabularPreviewGrid } from './TabularPreviewGrid';

const SqlWorkspace = lazy(() => import('./SqlWorkspace'));
const loadingPanel = <Skeleton className="h-full min-h-96 w-full" />;

const surfaceLabels = {
	overview: 'Overview',
	tables: 'Tables',
	objects: 'Objects',
	query: 'Query',
};
type BrowseSurface = keyof typeof surfaceLabels;

const MAX_NAMESPACE_DEPTH = 64;

function splitNs(value: string | null): string[] {
	if (!value) return [];
	// Expanding every ancestor uses quadratic space for a deeply nested URL.
	const parts = value.split(NS_JOIN, MAX_NAMESPACE_DEPTH + 1);
	return parts.length > MAX_NAMESPACE_DEPTH || parts.includes('') ? [] : parts;
}

const countFormatter = new Intl.NumberFormat();

interface Selection {
	namespace: string[];
	table: string;
}

function expandedWithAncestry(
	prev: Set<string>,
	treePrefix: string,
	ns: string | null,
): Set<string> {
	const parts = splitNs(ns);
	if (parts.length === 0) return prev;
	const next = new Set(prev);
	for (let i = 1; i <= parts.length; i++) {
		next.add(treePrefix + parts.slice(0, i).join(NS_JOIN));
	}
	return next;
}

function useDataBrowserPageState() {
	const { pid, iid } = useParams<{ pid: string; iid?: string }>();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [searchParams, setSearchParams] = useSearchParams();
	const [refreshing, setRefreshing] = useState(false);

	const { data: project, error: projectError, refetch: refetchProject } = useProjectQuery(pid!);
	const deployment = useCapabilitiesQuery();
	const capabilities = deployment.data;
	const available =
		!!capabilities?.data_browser?.available &&
		canReadProjectSource(project.your_role) &&
		!projectError &&
		!deployment.error;
	const kinds = useIntegrationKindsQuery(available);
	const entries = useIntegrationsQuery({ pid: pid! }, available);
	const listError =
		projectError ?? deployment.error ?? (available ? (kinds.error ?? entries.error) : null);
	const loading = deployment.isPending || (available && (entries.isPending || kinds.isPending));
	const kindsByName = useMemo(
		() => new Map((kinds.data ?? []).map((k) => [k.kind, k])),
		[kinds.data],
	);
	const dataIntegrations = (entries.data ?? []).filter((entry) =>
		supportsIntegrationDataPage(kindsByName.get(entry.kind)),
	);

	const selected =
		available && !listError ? dataIntegrations.find((entry) => entry.id === iid) : undefined;
	const selectedKind = selected ? kindsByName.get(selected.kind) : undefined;
	const requestedSurface = searchParams.get('surface');
	const tableLink =
		supportsTableBrowse(selectedKind) &&
		(!requestedSurface || requestedSurface === 'tables' || requestedSurface === 'query');
	const nsParam = tableLink ? searchParams.get('ns') : null;
	const query = searchParams.get('q') ?? '';
	const selection: Selection | null = useMemo(() => {
		const table = searchParams.get('table');
		const ns = splitNs(nsParam);
		return table && ns.length > 0 ? { namespace: ns, table } : null;
	}, [nsParam, searchParams]);

	const revision = JSON.stringify([selected?.current_version, selected?.updated_at]);
	const treePrefix = `${pid}:${iid}:${revision}:`;
	const [expanded, setExpanded] = useState<Set<string>>(() =>
		expandedWithAncestry(new Set(), treePrefix, nsParam),
	);
	const expandPath = (ns: string | null) => {
		setExpanded((prev) => expandedWithAncestry(prev, treePrefix, ns));
	};
	// Restore URL navigation, but don't replay an unchanged link against a replacement catalog.
	const restoreLink = useEffectEvent(expandPath);
	useEffect(() => {
		restoreLink(nsParam);
	}, [pid, iid, nsParam]);

	const expandedNamespaces = useMemo(() => {
		const namespaces: string[] = [];
		for (const key of expanded) {
			if (key.startsWith(treePrefix)) namespaces.push(key.slice(treePrefix.length));
		}
		return namespaces;
	}, [expanded, treePrefix]);
	const isExpanded = (namespace: string[]) => expanded.has(treePrefix + namespace.join(NS_JOIN));
	const toggleExpanded = (namespace: string[]) => {
		const key = treePrefix + namespace.join(NS_JOIN);
		setExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const setQuery = (value: string) => {
		setSearchParams(
			(prev) => {
				const next = new URLSearchParams(prev);
				if (value) next.set('q', value);
				else next.delete('q');
				return next;
			},
			{ replace: true },
		);
	};

	const selectTable = (namespace: string[], table: string, fromSearch = false) => {
		const ns = namespace.join(NS_JOIN);
		if (fromSearch && ns === nsParam) expandPath(ns);
		setSearchParams((prev) => {
			const next = new URLSearchParams(prev);
			if (!tableLink || (fromSearch && requestedSurface !== 'query')) next.set('surface', 'tables');
			if (fromSearch) next.delete('q');
			next.set('ns', ns);
			next.set('table', table);
			return next;
		});
	};

	const selectIntegration = (entry: IntegrationEntry) => {
		void navigate(`/projects/${pid}/data/${entry.id}`);
	};

	const refresh = async () => {
		setRefreshing(true);
		try {
			const [projectResult, list, kindsResult] = await Promise.all([
				refetchProject(),
				entries.refetch(),
				kinds.refetch(),
			]);
			if (!projectResult.data || projectResult.error || list.error || kindsResult.error) return;
			// Old observers can still be mounted while React applies a role change.
			const role = projectResult.data.your_role;
			if (role !== project.your_role) return;
			const entry = list.data?.find((item) => item.id === iid);
			if (connectionAccess(entry, role).check) await refreshBrowseQueries(queryClient);
		} finally {
			setRefreshing(false);
		}
	};

	const { summary, check } = connectionAccess(selected, project.your_role);
	const accessRefresh = useTableSearchRevalidation(pid!, iid ?? '');
	const canCheck = check && !accessRefresh.isFetching;
	const selectedCapability = useBrowseCapabilityQuery(pid!, iid ?? '', canCheck);
	const live = canCheck ? (selectedCapability.data ?? undefined) : undefined;
	const waitingForCheck = check && !live;
	const operations =
		selected && !summary && !waitingForCheck ? connectionOperations(selected, live) : undefined;
	const notebookAvailable =
		!!operations?.notebook && selectedKind?.data_support?.notebook !== false;
	const notebookSurfaces =
		selected?.kind === 'sqlserver' && (selectedCapability.isFetching || selectedCapability.isError)
			? undefined
			: live?.surfaces;
	const selectedNotebookInfo =
		selected && notebookAvailable
			? integrationNotebookInfo(selected, selectedKind, notebookSurfaces)
			: undefined;
	const operationStatus = live?.capabilities ?? selected?.capabilities;
	const querySurface = live?.surfaces.query;
	const isS3 = selected?.kind === 's3';
	const showQuerySurface =
		!!operations &&
		canManageProject(project.your_role) &&
		(querySurface !== undefined ||
			selectedKind?.data_support?.sql === true ||
			selectedKind?.supports_sql === true);
	const querySurfaceAvailable =
		showQuerySurface &&
		operations.sql &&
		!!capabilities?.data_browser?.query &&
		!!querySurface?.available;
	const canOpenQuery = querySurfaceAvailable || (isS3 && showQuerySurface && !!live);
	const tables = tableBrowseCapability(live);
	const objects = objectBrowseCapability(live);
	const selectedTableCapability =
		supportsTableBrowse(selectedKind) && tables
			? {
					...tables,
					available: tables.available && !!operations?.tables,
					preview: tables.preview && !!operations?.tablePreview,
				}
			: undefined;
	const selectedObjectCapability =
		supportsObjectBrowse(selectedKind) && objects
			? {
					...objects,
					available: objects.available && !!operations?.objects,
					preview: objects.preview && !!operations?.objectPreview,
					download: objects.download && !!operations?.download,
					write: objects.write && !!operations?.write,
				}
			: undefined;
	const objectLink =
		requestedSurface === 'objects' ||
		(!requestedSurface && ['bucket', 'key', 'prefix', 'q'].some((key) => searchParams.has(key)));
	let selectedSurface: BrowseSurface = 'overview';
	if (requestedSurface === 'query' && canOpenQuery) selectedSurface = 'query';
	else if (selectedObjectCapability?.available && (objectLink || requestedSurface === 'query'))
		selectedSurface = 'objects';
	else if (selectedTableCapability?.available) selectedSurface = 'tables';
	const selectSurface = (surface: BrowseSurface, chooseFile = false) => {
		if (surface === 'overview') {
			setSearchParams({});
			return;
		}
		setSearchParams((current) => {
			const next = new URLSearchParams(current);
			next.set('surface', surface);
			if (surface === 'objects' || isS3) {
				next.delete('ns');
				next.delete('table');
			} else {
				for (const name of ['bucket', 'prefix', 'key', 'version']) next.delete(name);
			}
			if (chooseFile) {
				next.delete('key');
				next.delete('version');
			}
			if (!isS3 && (surface === 'objects' || !selectedTableCapability)) next.delete('q');
			return next;
		});
	};
	return {
		available,
		// A fast recheck can finish before React unmounts the editor with the old schema.
		accessRefreshedAt: accessRefresh.dataUpdatedAt,
		capabilities,
		canOpenQuery,
		hasTableMetadata: selectedTableCapability?.available === true,
		waitingForCheck,
		refreshError: live && selectedCapability.error,
		listError,
		loading,
		summary,
		operationStatus,
		notebookAvailable,
		dataIntegrations,
		iid,
		isS3,
		expandedNamespaces,
		isExpanded,
		kindsByName,
		pid: pid!,
		project,
		query,
		querySurface,
		querySurfaceAvailable,
		refresh,
		refreshing,
		revision,
		selected,
		selectedCapability,
		selectedKind,
		selectedNotebookInfo,
		selectedObjectCapability,
		selectedSurface,
		selectedTableCapability,
		selection,
		selectIntegration,
		selectSurface,
		selectTable,
		setQuery,
		showQuerySurface,
		toggleExpanded,
	};
}

type DataBrowserState = ReturnType<typeof useDataBrowserPageState>;
type OpenSql = (file: S3SqlFile) => void;

export default function DataBrowserPage() {
	const state = useDataBrowserPageState();
	const {
		available,
		capabilities,
		canOpenQuery,
		refreshError,
		listError,
		loading,
		operationStatus,
		dataIntegrations,
		iid,
		isS3,
		pid,
		project,
		querySurface,
		querySurfaceAvailable,
		refresh,
		refreshing,
		selected,
		selectedCapability,
		selectedObjectCapability,
		selectedSurface,
		hasTableMetadata,
		selection,
		selectSurface,
		showQuerySurface,
	} = state;
	const { data: user, error: userError } = useUserQuery();
	const storageKey = sqlWorkspaceKey(user?.id ?? 'unknown', pid, iid ?? '');
	const scope = isS3
		? JSON.stringify([
				storageKey,
				state.revision,
				selectedObjectCapability?.available,
				selectedCapability.isError,
			])
		: storageKey;
	const [pending, setPending] = useState<{ scope: string; file: S3SqlFile }>();
	// The URL restores Objects on return. Only an explicit click carries a file into SQL.
	useEffect(() => {
		setPending((current) =>
			selectedSurface === 'query' && querySurfaceAvailable && current?.scope === scope
				? current
				: undefined,
		);
	}, [selectedSurface, querySurfaceAvailable, scope]);
	const openSql =
		isS3 && querySurfaceAvailable && user && !userError && !selectedCapability.isError
			? (file: S3SqlFile) => {
					setPending({ scope, file });
					if (selectedSurface !== 'query') selectSurface('query');
				}
			: undefined;
	const settingsId = selected?.id ?? (!available ? iid : undefined);
	const settingsPath = `/projects/${pid}/integrations${settingsId ? `?iid=${encodeURIComponent(settingsId)}` : ''}`;
	const querySettings =
		selected?.scope === 'org' ? (
			'Ask an organization administrator to edit this shared integration and review Run SQL readiness.'
		) : (
			<>
				<Link to={settingsPath} className="underline underline-offset-2">
					Open integration settings
				</Link>{' '}
				and review Run SQL readiness for {selected?.name}.
			</>
		);
	const s3Query = isS3
		? {
				settings: querySettings,
				dismissFile: () => setPending(undefined),
				chooseFile: selectedObjectCapability?.available
					? () => selectSurface('objects', true)
					: undefined,
				file: pending?.scope === scope ? pending.file : undefined,
			}
		: undefined;

	const queryNotice = showQuerySurface && !querySurfaceAvailable && (
		<div
			role="status"
			id="query-surface-unavailable"
			className="block rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-sm"
		>
			<p>
				<span className="font-medium">Run SQL unavailable.</span>{' '}
				<span className="text-muted-foreground">
					{querySurface?.reason ??
						operationHint(operationStatus?.sql) ??
						'This integration is not SQL-ready.'}
				</span>
			</p>
			<p className="mt-1 text-xs text-muted-foreground">{querySettings}</p>
		</div>
	);
	let queryFallback: ReactNode = queryNotice || null;
	if (querySurfaceAvailable && (!user || userError)) {
		queryFallback = userError ? (
			<p className="text-destructive">{errorMessage(userError)}</p>
		) : (
			loadingPanel
		);
	}

	const capabilityStatus = (
		<LoadState
			depth={0}
			error={selectedCapability.error}
			onRetry={() => void selectedCapability.refetch()}
			pending={selectedCapability.isFetching}
			retryLabel={refreshError ? 'Retry refreshing capability' : undefined}
		/>
	);
	return (
		<Page
			title="Data"
			context={project.name}
			width="full"
			scroll="panels"
			mobileActions="inline"
			titleActions={
				<BrowseSurfaceSwitcher
					tables={hasTableMetadata}
					objects={!!selectedObjectCapability?.available}
					selected={selectedSurface}
					showQuery={showQuerySurface}
					canOpenQuery={canOpenQuery}
					onSelect={selectSurface}
				/>
			}
			actions={
				<div className="flex items-center gap-3">
					{canReadProjectSource(project.your_role) && !listError && (
						<Link className="text-sm underline underline-offset-2" to={settingsPath}>
							{selected ? 'Integration settings' : 'Integrations'}
						</Link>
					)}
					{available && (
						<Button variant="default" onPress={() => void refresh()} isDisabled={refreshing}>
							<RefreshCw className={cn('size-4', refreshing && 'animate-spin')} />
							<span className="max-sm:sr-only">Refresh</span>
						</Button>
					)}
				</div>
			}
		>
			{!isS3 && queryNotice}
			{refreshError && capabilityStatus}
			{listError ? (
				<EmptyState
					icon={<Database />}
					message="Could not load connections"
					description={errorMessage(listError)}
				/>
			) : loading ? (
				loadingPanel
			) : !available ? (
				<EmptyState
					icon={<Database />}
					message="Data browsing is not available"
					description="When browsing is off, open Integrations for connection setup help."
				/>
			) : dataIntegrations.length === 0 ? (
				<EmptyState
					icon={<Database />}
					message="No data integrations"
					description="This project has no data connections. A project manager can add one in Integrations."
				/>
			) : (
				<div
					className={cn(
						'grid min-h-0 flex-1 gap-4 text-sm max-lg:grid-cols-1 max-lg:overflow-y-auto',
						isS3
							? 'lg:grid-cols-[clamp(12rem,18vw,16rem)_minmax(0,1fr)] max-lg:grid-rows-[auto_1fr] max-md:gap-2'
							: 'lg:grid-cols-[minmax(18rem,1fr)_minmax(0,2fr)]',
					)}
				>
					<ConnectionList state={state} scope={scope} openSql={openSql} />
					<div
						className={cn(
							'min-h-0 min-w-0',
							selectedSurface === 'tables' &&
								(selection || selected?.kind === 'google_sheets') &&
								'overflow-y-auto rounded-xl border bg-card p-4',
						)}
					>
						{state.waitingForCheck ? (
							capabilityStatus
						) : selected && selectedSurface === 'query' ? (
							(queryFallback ?? (
								<Suspense fallback={loadingPanel}>
									<SqlWorkspace
										key={JSON.stringify([scope, state.accessRefreshedAt])}
										storageKey={storageKey}
										revision={state.revision}
										projectId={pid}
										integrationId={selected.id}
										integrationName={selected.name}
										selection={hasTableMetadata ? selection : null}
										s3={s3Query}
										aiAvailable={
											(hasTableMetadata || isS3) && capabilities?.data_browser?.ai_query === true
										}
										dialect={querySurface?.dialect === 'postgresql' ? 'postgresql' : 'duckdb'}
									/>
								</Suspense>
							))
						) : (
							<ConnectionDetail state={state} openSql={openSql} />
						)}
					</div>
				</div>
			)}
		</Page>
	);
}

function ConnectionList({
	state,
	scope,
	openSql,
}: {
	state: DataBrowserState;
	scope: string;
	openSql?: OpenSql;
}) {
	const { iid, pid, query, selected, selectedObjectCapability, selectedSurface, selection } = state;
	const showTableTree =
		selected?.kind !== 'google_sheets' && state.hasTableMetadata && selectedSurface !== 'objects';
	return (
		<div className="flex min-h-0 flex-col gap-2 overflow-hidden rounded-xl border bg-card p-3 max-lg:max-h-[50vh] max-md:p-1.5">
			{showTableTree && selected && (
				<TableSearch
					key={JSON.stringify([scope, state.revision, state.project.your_role, state.refreshing])}
					pid={pid}
					iid={selected.id}
					name={selected.name}
					query={query}
					expanded={state.expandedNamespaces}
					onChange={state.setQuery}
					onSelect={(namespace, table) => state.selectTable(namespace, table, true)}
				/>
			)}
			<div className="min-h-0 flex-1 overflow-y-auto">
				{selectedSurface === 'query' &&
					openSql &&
					selected &&
					selectedObjectCapability?.available && (
						<S3FilePicker
							key={scope}
							projectId={pid}
							integrationId={selected.id}
							searchAvailable={selectedObjectCapability.search === 'bounded-key-name'}
							onSelect={openSql}
						/>
					)}
				{state.dataIntegrations.map((entry) => (
					<IntegrationSection
						key={entry.id}
						projectId={pid}
						entry={entry}
						kind={state.kindsByName.get(entry.kind)}
						active={entry.id === iid}
						showTree={showTableTree}
						query={query}
						selection={entry.id === iid ? selection : null}
						isExpanded={state.isExpanded}
						toggleExpanded={state.toggleExpanded}
						onActivate={() => state.selectIntegration(entry)}
						onSelectTable={state.selectTable}
					/>
				))}
			</div>
		</div>
	);
}

function ConnectionDetail({ state, openSql }: { state: DataBrowserState; openSql?: OpenSql }) {
	const {
		iid,
		pid,
		selected,
		selectedCapability,
		selectedKind,
		selectedNotebookInfo,
		selectedObjectCapability,
		selectedTableCapability,
		selection,
		notebookAvailable,
	} = state;
	if (!selected || !selectedKind) {
		return (
			<EmptyState
				icon={<Database />}
				message="Select an Integration"
				description={
					iid
						? 'This connection is missing or you no longer have access. Choose another integration.'
						: 'Choose an integration to browse its data or connect from a notebook.'
				}
			/>
		);
	}
	if (state.selectedSurface === 'objects' && selectedObjectCapability) {
		return (
			<ObjectBrowser
				onOpenSql={openSql}
				projectId={pid}
				integration={selected}
				notebookAvailable={notebookAvailable}
				writeAvailable={selectedObjectCapability.write}
				previewAvailable={selectedObjectCapability.preview}
				downloadAvailable={selectedObjectCapability.download}
				searchAvailable={selectedObjectCapability.search === 'bounded-key-name'}
				versionsAvailable={selectedObjectCapability.versions}
				rootKind={selectedObjectCapability.root_kind}
				uriScheme={selectedObjectCapability.uri_scheme}
			/>
		);
	}
	if (selected.kind === 'google_sheets' && selectedTableCapability?.available) {
		return (
			<GoogleSheetsBrowser
				key={JSON.stringify([pid, selected.id, state.revision])}
				projectId={pid}
				integration={selected}
				tab={selection?.table}
				onSelect={state.selectTable}
				notebookAvailable={notebookAvailable}
				previewAvailable={selectedTableCapability.preview}
				requirements={
					selectedCapability.data?.surfaces.notebook_requirements ?? selectedKind.requirements
				}
			/>
		);
	}
	if (selection && selectedTableCapability?.available) {
		return (
			<TableDetail
				// Reset the column filter when switching tables.
				key={[
					selected.id,
					selected.current_version,
					selected.updated_at,
					...selection.namespace,
					selection.table,
				].join(NS_JOIN)}
				projectId={pid}
				integration={selected}
				selection={selection}
				notebookAvailable={notebookAvailable}
				previewAvailable={selectedTableCapability.preview}
				notebookRequirements={
					selectedCapability.data?.surfaces.notebook_requirements ?? selectedKind.requirements
				}
			/>
		);
	}
	if (selectedNotebookInfo) {
		return (
			<NotebookIntegrationDetail
				projectId={pid}
				integration={selected}
				kind={selectedKind}
				info={selectedNotebookInfo}
				capability={selectedCapability}
			/>
		);
	}
	return (
		<ConnectionOverview
			entry={selected}
			kind={selectedKind}
			summary={state.summary}
			notebookHint={operationHint(state.operationStatus?.notebook)}
			notebook={notebookAvailable}
			tables={selectedTableCapability}
			objects={selectedObjectCapability}
			sql={state.querySurfaceAvailable}
			onSelect={state.selectSurface}
		/>
	);
}

function BrowseSurfaceSwitcher({
	tables,
	objects,
	selected,
	showQuery,
	canOpenQuery,
	onSelect,
}: {
	tables: boolean;
	objects: boolean;
	selected: BrowseSurface;
	showQuery: boolean;
	canOpenQuery: boolean;
	onSelect: (surface: BrowseSurface) => void;
}) {
	const surfaces: BrowseSurface[] = [tables ? 'tables' : 'overview'];
	if (objects) surfaces.push('objects');
	if (showQuery) surfaces.push('query');
	if (surfaces.length < 2) return null;

	return (
		<div
			className="flex w-fit rounded-md border border-input p-1"
			role="group"
			aria-label="Browse surface"
		>
			{surfaces.map((surface) => {
				const disabled = surface === 'query' && !canOpenQuery;
				return (
					<Button
						key={surface}
						size="sm"
						aria-pressed={selected === surface}
						variant={selected === surface ? 'primary' : 'ghost'}
						onPress={() => onSelect(surface)}
						isDisabled={disabled}
						aria-describedby={disabled ? 'query-surface-unavailable' : undefined}
					>
						{surfaceLabels[surface]}
					</Button>
				);
			})}
		</div>
	);
}

function NotebookIntegrationDetail({
	capability,
	projectId,
	integration,
	kind,
	info,
}: {
	projectId: string;
	integration: IntegrationEntry;
	kind: IntegrationKind;
	info: NonNullable<ReturnType<typeof integrationNotebookInfo>>;
	capability: ReturnType<typeof useBrowseCapabilityQuery>;
}) {
	const iconSlug = kind.brand.icon;
	const BrandIcon = iconSlug ? BRAND_ICONS[iconSlug] : undefined;
	const requirements = info.requirements ?? kind.requirements;
	const needsDriver = kind.kind === 'sqlserver' && requirements.length === 0;
	const notebook = {
		...info,
		title: `connect_${integration.name.replaceAll('-', '_')}`,
		heading: `${kind.title}: ${integration.name}`,
		description: `Connect to the ${integration.name} ${kind.title} integration.`,
	};

	return (
		<article className="flex h-full flex-col gap-6 overflow-y-auto rounded-xl border bg-card p-5 sm:p-6">
			<header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
				<div className="flex min-w-0 items-center gap-3">
					<div
						className="flex size-11 shrink-0 items-center justify-center rounded-xl border bg-background"
						style={{ color: kind.brand.color }}
					>
						{BrandIcon ? (
							<BrandIcon className="size-6" aria-hidden />
						) : (
							<Database className="size-5" aria-hidden />
						)}
					</div>
					<div className="min-w-0">
						<p className="text-sm text-muted-foreground" translate="no">
							{kind.title}
						</p>
						<h2 className="break-words text-xl font-semibold text-balance" translate="no">
							{integration.name}
						</h2>
					</div>
				</div>
				{needsDriver && !capability.isFetching ? (
					<LoadState
						depth={0}
						error="Could not load SQL Server driver requirements."
						onRetry={() => void capability.refetch()}
					/>
				) : (
					<OpenInNotebookButton
						projectId={projectId}
						notebook={notebook}
						isDisabled={needsDriver}
						label={
							kind.kind === 'pyspark'
								? 'Create PySpark Notebook'
								: kind.kind === 'iceberg_rest'
									? 'Create Iceberg Notebook'
									: undefined
						}
						className="w-full sm:w-auto"
					/>
				)}
			</header>

			<section className="max-w-3xl rounded-lg border border-primary/20 bg-primary/5 p-4">
				<h3 className="font-medium">Connect from a Notebook</h3>
				<p className="mt-1 text-sm text-pretty text-muted-foreground">{info.description}</p>
			</section>

			{needsDriver && capability.isFetching && (
				<p role="status" className="text-sm text-muted-foreground">
					Checking SQL Server driver…
				</p>
			)}
			{requirements.length > 0 && (
				<section className="flex flex-col gap-2">
					<h3 className="text-sm font-medium">Required Packages</h3>
					<div className="flex flex-wrap gap-1.5">
						{requirements.map((requirement) => (
							<Chip key={requirement}>
								<code translate="no">{requirement}</code>
							</Chip>
						))}
					</div>
				</section>
			)}

			<NotebookSnippet
				key={integration.id}
				snippet={info.snippet}
				requirements={info.requirements}
				title="Connection Code"
			/>
		</article>
	);
}

interface TreeHandlers {
	query: string;
	selection: Selection | null;
	isExpanded: (namespace: string[]) => boolean;
	toggleExpanded: (namespace: string[]) => void;
	onSelectTable: (namespace: string[], table: string) => void;
}

function IntegrationSection({
	projectId,
	entry,
	kind,
	active,
	showTree,
	onActivate,
	...handlers
}: {
	projectId: string;
	entry: IntegrationEntry;
	kind: IntegrationKind | undefined;
	active: boolean;
	showTree: boolean;
	onActivate: () => void;
} & TreeHandlers) {
	const iconSlug = kind?.brand.icon;
	const BrandIcon = iconSlug ? BRAND_ICONS[iconSlug] : undefined;

	return (
		<div>
			<button
				type="button"
				data-testid="browse-integration"
				aria-current={active}
				onClick={onActivate}
				className={cn(
					'flex w-full items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
					active && 'bg-primary/10',
				)}
			>
				{BrandIcon ? (
					<BrandIcon className="size-4 shrink-0" style={{ color: kind?.brand.color }} aria-hidden />
				) : (
					<Database className="size-4 shrink-0" style={{ color: kind?.brand.color }} aria-hidden />
				)}
				<span className="truncate font-medium">{entry.name}</span>
				{entry.shadowed ? <Chip>Shadowed</Chip> : !entry.enabled ? <Chip>Disabled</Chip> : null}
				<span className="ml-auto shrink-0 text-xs text-muted-foreground">
					{kind?.title ?? entry.kind}
				</span>
			</button>
			{active && showTree && (
				<NamespaceLevel
					projectId={projectId}
					integration={entry}
					parent={[]}
					depth={1}
					{...handlers}
				/>
			)}
		</div>
	);
}

function LoadState({
	depth,
	error,
	hint,
	onRetry,
	pending,
	retryLabel = 'Retry',
}: {
	depth: number;
	error?: unknown;
	hint?: string;
	onRetry?: () => void;
	pending?: boolean;
	retryLabel?: string;
}) {
	return (
		<div
			className="px-2 py-1.5 text-xs text-muted-foreground"
			style={{ paddingLeft: `${depth * 16 + 8}px` }}
		>
			{error ? (
				<span className="text-destructive">
					<span className="block">{errorMessage(error)}</span>
					{error instanceof ApiRequestError && error.requestId ? (
						<span className="mt-0.5 block font-mono text-[0.6875rem] text-muted-foreground">
							Reference: {error.requestId}
						</span>
					) : null}
				</span>
			) : hint ? (
				<span>{hint}</span>
			) : (
				<Skeleton className="h-4 w-32" />
			)}
			{error && onRetry ? (
				<button
					type="button"
					onClick={onRetry}
					disabled={pending}
					className="mt-1 rounded px-1 py-0.5 text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
				>
					{pending ? 'Retrying…' : retryLabel}
				</button>
			) : null}
		</div>
	);
}

function LoadMore({
	depth,
	pending,
	onPress,
}: {
	depth: number;
	pending: boolean;
	onPress: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onPress}
			disabled={pending}
			className="w-full rounded-md px-2 py-1 text-left text-xs text-primary hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
			style={{ paddingLeft: `${depth * 16 + 26}px` }}
		>
			{pending ? 'Loading…' : 'Load more'}
		</button>
	);
}

function NamespaceLevel({
	projectId,
	integration,
	parent,
	depth,
	...handlers
}: {
	projectId: string;
	integration: IntegrationEntry;
	parent: string[];
	depth: number;
} & TreeHandlers) {
	const namespaces = useBrowseNamespacesQuery(projectId, integration, parent);
	if (!namespaces.data) {
		return (
			<LoadState
				depth={depth}
				error={namespaces.error ?? undefined}
				onRetry={() => void namespaces.refetch()}
				pending={namespaces.isFetching}
				retryLabel="Retry loading namespaces"
			/>
		);
	}
	// Keep collapsed namespaces reachable while filtering their loaded tables.
	const items = namespaces.data.pages.flatMap((page) => page.items);
	return (
		<div>
			{namespaces.error && (
				<LoadState
					depth={depth}
					error={namespaces.error}
					pending={namespaces.isFetching}
					retryLabel={
						namespaces.isFetchNextPageError
							? 'Retry loading more namespaces'
							: 'Retry refreshing namespaces'
					}
					onRetry={() =>
						void (namespaces.isFetchNextPageError
							? namespaces.fetchNextPage()
							: namespaces.refetch())
					}
				/>
			)}
			{parent.length === 0 &&
				items.length === 0 &&
				!namespaces.hasNextPage &&
				!namespaces.error && (
					<LoadState depth={depth} hint="No namespaces are visible to this integration." />
				)}
			{items.map((namespace) => (
				<NamespaceNode
					key={namespace.join(NS_JOIN)}
					projectId={projectId}
					integration={integration}
					namespace={namespace}
					depth={depth}
					{...handlers}
				/>
			))}
			{/* Roots hold no tables in Iceberg; nested levels list theirs beside child namespaces. */}
			{parent.length > 0 && (
				<TableRows
					projectId={projectId}
					integration={integration}
					namespace={parent}
					depth={depth}
					{...handlers}
				/>
			)}
			{namespaces.hasNextPage && !namespaces.isFetchNextPageError && (
				<LoadMore
					depth={depth}
					pending={namespaces.isFetchingNextPage}
					onPress={() => void namespaces.fetchNextPage()}
				/>
			)}
		</div>
	);
}

function NamespaceNode({
	projectId,
	integration,
	namespace,
	depth,
	...handlers
}: {
	projectId: string;
	integration: IntegrationEntry;
	namespace: string[];
	depth: number;
} & TreeHandlers) {
	const open = handlers.isExpanded(namespace);
	return (
		<div>
			<button
				type="button"
				data-testid="browse-namespace"
				aria-expanded={open}
				onClick={() => handlers.toggleExpanded(namespace)}
				className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				style={{ paddingLeft: `${depth * 16 + 8}px` }}
			>
				{open ? (
					<ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
				) : (
					<ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
				)}
				<Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
				<span className="truncate font-medium">{namespace.at(-1)}</span>
			</button>
			{open && (
				<NamespaceLevel
					projectId={projectId}
					integration={integration}
					parent={namespace}
					depth={depth + 1}
					{...handlers}
				/>
			)}
		</div>
	);
}

function TableRows({
	projectId,
	integration,
	namespace,
	depth,
	...handlers
}: {
	projectId: string;
	integration: IntegrationEntry;
	namespace: string[];
	depth: number;
} & TreeHandlers) {
	const tables = useBrowseTablesQuery(projectId, integration, namespace);
	if (!tables.data) {
		return (
			<LoadState
				depth={depth}
				error={tables.error ?? undefined}
				onRetry={() => void tables.refetch()}
				pending={tables.isFetching}
				retryLabel="Retry loading tables"
			/>
		);
	}
	const { query, selection, onSelectTable } = handlers;
	const loaded = tables.data.pages.flatMap((page) => page.items);
	const items = loaded.filter(
		(table) => query === '' || table.toLowerCase().includes(query.toLowerCase()),
	);
	return (
		<div>
			{tables.error && (
				<LoadState
					depth={depth}
					error={tables.error}
					pending={tables.isFetching}
					retryLabel={
						tables.isFetchNextPageError ? 'Retry loading more tables' : 'Retry refreshing tables'
					}
					onRetry={() =>
						void (tables.isFetchNextPageError ? tables.fetchNextPage() : tables.refetch())
					}
				/>
			)}
			{loaded.length > 0 && items.length === 0 && (
				<LoadState depth={depth} hint={`No loaded tables here match "${query}".`} />
			)}
			{items.map((table) => {
				const isSelected =
					selection?.table === table &&
					selection.namespace.join(NS_JOIN) === namespace.join(NS_JOIN);
				return (
					<button
						key={table}
						type="button"
						data-testid="browse-table"
						aria-current={isSelected}
						onClick={() => onSelectTable(namespace, table)}
						className={cn(
							'flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
							isSelected && 'bg-primary/10 text-primary',
						)}
						style={{ paddingLeft: `${depth * 16 + 26}px` }}
					>
						<Table2 className="size-4 shrink-0" aria-hidden />
						<span className="truncate">
							<HighlightMatch text={table} query={query} />
						</span>
					</button>
				);
			})}
			{tables.hasNextPage && !tables.isFetchNextPageError && (
				<LoadMore
					depth={depth}
					pending={tables.isFetchingNextPage}
					onPress={() => void tables.fetchNextPage()}
				/>
			)}
		</div>
	);
}

/** The first case-insensitive occurrence of `query` in `text`, marked. */
function HighlightMatch({ text, query }: { text: string; query: string }) {
	const lowered = text.toLowerCase();
	const loweredQuery = query.toLowerCase();
	// Case folding can change string length (e.g. İ → i̇); offsets in the
	// lowered strings then no longer map back, so render unmarked instead of
	// marking the wrong characters.
	if (query === '' || lowered.length !== text.length || loweredQuery.length !== query.length) {
		return text;
	}
	const start = lowered.indexOf(loweredQuery);
	if (start === -1) return text;
	const end = start + query.length;
	return (
		<>
			{text.slice(0, start)}
			<mark className="rounded-sm bg-amber-200/80 text-inherit dark:bg-amber-500/40">
				{text.slice(start, end)}
			</mark>
			{text.slice(end)}
		</>
	);
}

function TableDetail({
	projectId,
	integration,
	selection,
	notebookAvailable,
	notebookRequirements,
	previewAvailable,
}: {
	projectId: string;
	integration: IntegrationEntry;
	selection: Selection;
	notebookAvailable: boolean;
	notebookRequirements: string[];
	previewAvailable: boolean;
}) {
	const schema = useBrowseTableSchemaQuery(
		projectId,
		integration,
		selection.namespace,
		selection.table,
	);
	const [columnFilter, setColumnFilter] = useState('');
	const qualifiedName = [...selection.namespace, selection.table].join('.');

	if (!schema.data || schema.error) {
		return schema.error ? (
			<p className="text-destructive">
				{schema.error instanceof Error ? schema.error.message : 'Request failed'}
			</p>
		) : (
			<div className="flex flex-col gap-2">
				<Skeleton className="h-5 w-48" />
				<Skeleton className="h-4 w-full" />
				<Skeleton className="h-4 w-full" />
			</div>
		);
	}

	const databricks = integration.kind === 'databricks';
	const previewReason = previewAvailable && schema.data.preview_unavailable_reason;
	const snapshot = schema.data.current_snapshot;
	const columns = schema.data.columns.filter(
		(column) =>
			columnFilter === '' || column.name.toLowerCase().includes(columnFilter.toLowerCase()),
	);
	const schemaContent = (
		<div className="flex flex-col gap-2">
			<TextField
				aria-label="Filter columns"
				placeholder="Filter columns..."
				value={columnFilter}
				onChange={setColumnFilter}
			/>
			<table className="w-full text-left text-xs">
				<thead>
					<tr className="border-b border-input text-muted-foreground">
						<th className="py-1.5 pr-2 font-medium">Column</th>
						<th className="py-1.5 pr-2 font-medium">Type</th>
						<th className="py-1.5 pr-2 font-medium">Nullable</th>
						<th className="py-1.5 font-medium">Comment</th>
					</tr>
				</thead>
				<tbody>
					{columns.map((column) => (
						<tr key={column.name} className="border-b border-input/50">
							<td className="py-1.5 pr-2 font-mono">{column.name}</td>
							<td className="py-1.5 pr-2 font-mono text-muted-foreground">{column.type}</td>
							<td className="py-1.5 pr-2 text-muted-foreground">
								{column.nullable ? 'yes' : 'no'}
							</td>
							<td className="py-1.5 text-muted-foreground">{column.comment ?? ''}</td>
						</tr>
					))}
				</tbody>
			</table>
			{columns.length === 0 && (
				<p className="text-xs text-muted-foreground">
					No columns match &quot;{columnFilter}&quot;.
				</p>
			)}
		</div>
	);

	return (
		<div className="flex flex-col gap-4">
			<div className="flex items-start justify-between gap-3">
				<div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
					<span className="text-sm text-muted-foreground">{integration.name}</span>
					{selection.namespace.map((part, index) => (
						<span
							key={selection.namespace.slice(0, index + 1).join(NS_JOIN)}
							className="flex items-baseline gap-1.5 text-sm text-muted-foreground"
						>
							<span aria-hidden>/</span>
							{part}
						</span>
					))}
					<span className="flex items-baseline gap-1.5 text-base font-semibold">
						<span aria-hidden className="text-sm font-normal text-muted-foreground">
							/
						</span>
						{selection.table}
					</span>
				</div>
				{notebookAvailable && schema.data.snippet && (
					<OpenInNotebookButton
						projectId={projectId}
						notebook={{
							title: `explore_${selection.table}`,
							heading: qualifiedName,
							description: `Explore ${qualifiedName} via the ${integration.name} integration`,
							exportName: tableSnippetExport(integration.kind, schema.data.snippet),
							snippet: schema.data.snippet,
							...(databricks ? { requirements: notebookRequirements } : {}),
						}}
					/>
				)}
			</div>

			{(snapshot || schema.data.format_version !== undefined) && (
				<div className="flex flex-wrap items-center gap-1.5">
					{snapshot?.total_records !== undefined && (
						<Chip>{countFormatter.format(snapshot.total_records)} rows</Chip>
					)}
					{snapshot?.total_data_size_bytes !== undefined && (
						<Chip>{formatBytes(snapshot.total_data_size_bytes)}</Chip>
					)}
					{snapshot?.committed_at && (
						<Chip>
							<time dateTime={snapshot.committed_at} title={snapshot.committed_at}>
								updated {formatRelative(snapshot.committed_at)}
							</time>
						</Chip>
					)}
					{schema.data.format_version !== undefined && (
						<Chip>format v{schema.data.format_version}</Chip>
					)}
				</div>
			)}

			{schema.data.location && (
				<p
					className="truncate font-mono text-xs text-muted-foreground"
					title={schema.data.location}
				>
					{schema.data.location}
				</p>
			)}

			{previewReason && <p className="text-sm text-muted-foreground">{previewReason}</p>}
			{previewAvailable && !previewReason ? (
				<TableDetailTabs
					databricks={databricks}
					projectId={projectId}
					integrationId={integration.id}
					selection={selection}
					schemaContent={schemaContent}
				/>
			) : (
				schemaContent
			)}

			{schema.data.partitioning && schema.data.partitioning.length > 0 && (
				<div className="flex flex-wrap items-center gap-1.5">
					<span className="text-xs text-muted-foreground">Partitioned by</span>
					{schema.data.partitioning.map((field) => (
						<Chip key={field}>{field}</Chip>
					))}
				</div>
			)}

			{notebookAvailable && schema.data.snippet && (
				<NotebookSnippet snippet={schema.data.snippet} title="Load in a Notebook" />
			)}
		</div>
	);
}

function TableDetailTabs({
	databricks,
	projectId,
	integrationId,
	selection,
	schemaContent,
}: {
	projectId: string;
	integrationId: string;
	selection: Selection;
	schemaContent: ReactNode;
	databricks: boolean;
}) {
	const [tab, setTab] = useState<'schema' | 'preview'>('schema');
	const preview = useBrowseTablePreview(projectId, integrationId);
	const loadLabel = databricks
		? 'Accept costs and load preview'
		: preview.data
			? 'Reload preview'
			: 'Load preview';
	return (
		<Tabs
			selectedKey={tab}
			onSelectionChange={(key) => {
				if (key === 'schema' || key === 'preview') setTab(key);
			}}
			className="flex flex-col gap-4"
		>
			<TabList aria-label="Table details" className="flex border-b border-input">
				{(['schema', 'preview'] as const).map((value) => (
					<Tab
						key={value}
						id={value}
						className={({ isSelected, isFocusVisible }) =>
							cn(
								'-mb-px cursor-default border-b-2 px-3 py-2 text-xs font-medium capitalize outline-none',
								isSelected
									? 'border-primary text-foreground'
									: 'border-transparent text-muted-foreground hover:text-foreground',
								isFocusVisible && 'ring-2 ring-ring ring-offset-2',
							)
						}
					>
						{value === 'schema' ? 'Schema' : 'Preview'}
					</Tab>
				))}
			</TabList>
			<TabPanel id="schema" className="outline-none">
				{schemaContent}
			</TabPanel>
			<TabPanel id="preview" className="flex flex-col gap-3 outline-none">
				<p className="text-xs text-muted-foreground">Sample of up to 20 rows.</p>
				{databricks && (
					<p className="text-sm">
						This query can start a stopped Databricks warehouse. Startup can take time and incur
						charges even if the query times out.
					</p>
				)}
				<div>
					<Button
						variant="primary"
						onPress={() =>
							preview.mutate({
								...(databricks ? { allow_warehouse_cost: true } : {}),
								namespace: selection.namespace,
								table: selection.table,
								limit: 20,
							})
						}
						isDisabled={preview.isPending}
					>
						{preview.isPending ? 'Loading…' : loadLabel}
					</Button>
				</div>
				{preview.error && (
					<p className="text-sm text-destructive">
						{preview.error instanceof Error ? preview.error.message : 'Request failed'}
					</p>
				)}
				{preview.data && (
					<TabularPreviewGrid
						columns={preview.data.columns}
						rows={preview.data.rows}
						emptyMessage="This table returned no rows."
					/>
				)}
			</TabPanel>
		</Tabs>
	);
}
