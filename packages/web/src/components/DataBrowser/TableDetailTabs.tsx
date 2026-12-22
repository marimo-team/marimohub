import type { ReactNode } from 'react';
import { Tab, TabList, TabPanel, Tabs } from 'react-aria-components';
import { useTableRequest } from '@/api/tableSearch';
import { useBrowseTablePreview } from '@/api/hooks';
import { useTableNotebooks, SAMPLE_ROWS, NOTEBOOK_MATCH_LIMIT } from '@/api/tableDetails';
import type { TableTarget, TableProfile } from '@/api/tableDetails';
import { SearchResult } from '@/components/Search/SearchResult';
import { Button } from '@/components/ui';
import { errorMessage } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { TabularPreviewGrid } from './TabularPreviewGrid';

interface Props extends TableTarget {
	schemaContent: ReactNode;
	sampleKey: string;
	databricks: boolean;
	previewAvailable: boolean;
	codeSearch: boolean;
}

export function TableDetailTabs({
	schemaContent,
	sampleKey,
	databricks,
	previewAvailable,
	codeSearch,
	...target
}: Props) {
	const tabs = [
		['schema', 'Schema'],
		...(previewAvailable
			? [
					['preview', 'Preview'],
					['profile', 'Profile'],
				]
			: []),
		['notebooks', 'Used in notebooks'],
	];
	return (
		<Tabs className="flex flex-col gap-4">
			<TabList aria-label="Table details" className="flex flex-wrap border-b border-input">
				{tabs.map(([id, label]) => (
					<Tab
						key={id}
						id={id}
						className={({ isSelected, isFocusVisible }) =>
							cn(
								'-mb-px cursor-default border-b-2 px-3 py-2 text-xs font-medium outline-none',
								isSelected
									? 'border-primary text-foreground'
									: 'border-transparent text-muted-foreground hover:text-foreground',
								isFocusVisible && 'ring-2 ring-ring ring-offset-2',
							)
						}
					>
						{label}
					</Tab>
				))}
			</TabList>
			<TabPanel id="schema" className="outline-none">
				{schemaContent}
			</TabPanel>
			{previewAvailable && <SamplePanels key={sampleKey} databricks={databricks} {...target} />}
			<TabPanel id="notebooks" className="flex flex-col gap-3 outline-none">
				{codeSearch ? (
					<PossibleReferences {...target} />
				) : (
					<p className="text-sm text-muted-foreground">
						Notebook code search is unavailable on this deployment.
					</p>
				)}
			</TabPanel>
		</Tabs>
	);
}

function SamplePanels({ databricks, ...target }: TableTarget & { databricks: boolean }) {
	const { projectId, integrationId } = target;
	const checkAccess = useTableRequest(projectId, integrationId, 'details');
	const sample = useBrowseTablePreview(projectId, integrationId, checkAccess);
	const preview = sample.data && 'rows' in sample.data ? sample.data : undefined;
	const profile = sample.data?.profile;
	const load = (include_profile: true | 'only') =>
		sample.mutate({
			...target.selection,
			limit: SAMPLE_ROWS,
			include_profile,
			...(databricks ? { allow_warehouse_cost: true } : {}),
		});
	return (
		<>
			<TabPanel id="preview" className="flex flex-col gap-3 outline-none">
				<p className="text-xs text-muted-foreground">Sample of up to {SAMPLE_ROWS} rows.</p>
				<SampleAction
					kind="preview"
					databricks={databricks}
					mutation={sample}
					loaded={!!preview}
					onPress={() => load(true)}
				/>
				{preview && (
					<TabularPreviewGrid
						columns={preview.columns}
						rows={preview.rows}
						emptyMessage="This table returned no rows."
					/>
				)}
			</TabPanel>

			<TabPanel id="profile" className="flex flex-col gap-3 outline-none">
				<p className="text-xs text-muted-foreground">
					Reads up to {SAMPLE_ROWS} rows in provider order. Counts cover up to 50 columns of this
					nonrandom sample.
				</p>
				<SampleAction
					kind="profile"
					databricks={databricks}
					mutation={sample}
					loaded={!!profile}
					onPress={() => load('only')}
				/>
				{profile && <ProfileResults data={profile} totalColumns={preview?.columns.length} />}
			</TabPanel>
		</>
	);
}

function SampleAction({
	kind,
	databricks,
	mutation: { isPending, error },
	loaded,
	onPress,
}: {
	kind: 'preview' | 'profile';
	databricks: boolean;
	mutation: { isPending: boolean; error: Error | null };
	loaded: boolean;
	onPress: () => void;
}) {
	const verb = loaded ? 'Reload' : 'Load';
	const action = databricks ? `Accept costs and ${verb.toLowerCase()}` : verb;
	return (
		<>
			{databricks && (
				<p className="text-sm">
					This query can start a stopped Databricks warehouse. Startup can take time and incur
					charges even if the query times out.
				</p>
			)}
			<div>
				<Button variant="primary" onPress={onPress} isDisabled={isPending}>
					{isPending ? 'Loading…' : `${action} ${kind}`}
				</Button>
			</div>
			{error && <p className="text-sm text-destructive">{errorMessage(error)}</p>}
		</>
	);
}

function ProfileResults({ data, totalColumns }: { data: TableProfile; totalColumns?: number }) {
	const count = data.columns.length;
	const clipped =
		totalColumns === undefined ? data.truncated && count === 50 : count < totalColumns;
	return (
		<>
			<p className="text-sm font-medium">
				{data.rows_sampled} {data.rows_sampled === 1 ? 'row' : 'rows'} sampled
				{data.rows_sampled >= data.sample_limit && ' · Row limit reached'}
			</p>
			{clipped && count > 0 && (
				<p className="text-xs text-muted-foreground">
					Showing statistics for the first {count}
					{totalColumns !== undefined && ` of ${totalColumns}`} columns.
				</p>
			)}
			{data.rows_sampled === 0 ? (
				<p className="text-sm">This sample returned no rows.</p>
			) : (
				<>
					<p className="text-xs text-muted-foreground">
						Distinct counts exclude nulls and unsupported values such as arrays and objects. A dash
						means all non-null values were unsupported.
					</p>
					<TabularPreviewGrid
						columns={['Column', 'Nulls', 'Non-null', 'Distinct', 'Unsupported']}
						rows={data.columns.map((column) => [
							column.name,
							column.null_count,
							column.non_null_count,
							column.unsupported_count > 0 && column.unsupported_count === column.non_null_count
								? '—'
								: column.distinct_count,
							column.unsupported_count,
						])}
						emptyMessage={
							clipped
								? 'No column statistics fit within the 16 KiB profile limit.'
								: 'This sample returned no columns.'
						}
					/>
				</>
			)}
		</>
	);
}

function PossibleReferences(target: TableTarget) {
	const { data, error, isPending } = useTableNotebooks(target);
	return (
		<>
			<h3 className="text-sm font-medium">Possible references</h3>
			<p className="text-xs text-muted-foreground">
				Up to {NOTEBOOK_MATCH_LIMIT} matches in indexed project code. The same table name can appear
				in other namespaces or connections. The index may miss references.
			</p>
			{isPending && <p>Searching notebooks…</p>}
			{error && <p className="text-sm text-destructive">{errorMessage(error)}</p>}
			{data && !error && (
				<>
					{(data.partial || data.coverage.some((entry) => entry.status !== 'complete')) && (
						<p className="text-sm text-muted-foreground">
							Results may be incomplete or out of date. Large results omit lower-ranked matches.
						</p>
					)}
					{data.items.length === 0 ? (
						<p className="text-sm">No possible references found in the available index.</p>
					) : (
						<ul>
							{data.items.map((item) => (
								<SearchResult key={item.id} item={item} />
							))}
						</ul>
					)}
				</>
			)}
		</>
	);
}
