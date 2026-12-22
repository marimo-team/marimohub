import type { ReactNode } from 'react';
import { Tab, TabList, TabPanel, Tabs } from 'react-aria-components';
import { useTableRequest } from '@/api/tableSearch';
import { useBrowseTablePreview } from '@/api/hooks';
import {
	useTableNotebooks,
	useTableProfile,
	SAMPLE_ROWS,
	NOTEBOOK_MATCH_LIMIT,
} from '@/api/tableDetails';
import type { TableTarget, TableProfile } from '@/api/tableDetails';
import { SearchResult } from '@/components/Search/SearchResult';
import { Button } from '@/components/ui';
import { errorMessage } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { TabularPreviewGrid } from './TabularPreviewGrid';

interface Props extends TableTarget {
	schemaContent: ReactNode;
	databricks: boolean;
	previewAvailable: boolean;
	codeSearch: boolean;
}

export function TableDetailTabs({
	schemaContent,
	databricks,
	previewAvailable,
	codeSearch,
	...target
}: Props) {
	const { projectId, integrationId } = target;
	const checkAccess = useTableRequest(projectId, integrationId, 'details');
	const preview = useBrowseTablePreview(projectId, integrationId, checkAccess);
	const profile = useTableProfile(projectId, integrationId, checkAccess);
	const sampleInput = {
		...target.selection,
		...(databricks ? { allow_warehouse_cost: true } : {}),
	};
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
			{previewAvailable && (
				<TabPanel id="preview" className="flex flex-col gap-3 outline-none">
					<p className="text-xs text-muted-foreground">Sample of up to {SAMPLE_ROWS} rows.</p>
					<SampleAction
						kind="preview"
						databricks={databricks}
						mutation={preview}
						onPress={() => preview.mutate({ ...sampleInput, limit: SAMPLE_ROWS })}
					/>
					{preview.data && (
						<TabularPreviewGrid
							columns={preview.data.columns}
							rows={preview.data.rows}
							emptyMessage="This table returned no rows."
						/>
					)}
				</TabPanel>
			)}
			{previewAvailable && (
				<TabPanel id="profile" className="flex flex-col gap-3 outline-none">
					<p className="text-xs text-muted-foreground">
						Reads up to {SAMPLE_ROWS} rows in provider order. Counts cover only the first 50 columns
						of this nonrandom sample.
					</p>
					<SampleAction
						kind="profile"
						databricks={databricks}
						mutation={profile}
						onPress={() => profile.mutate(sampleInput)}
					/>
					{profile.data && <ProfileResults data={profile.data} />}
				</TabPanel>
			)}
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

function SampleAction({
	kind,
	databricks,
	mutation: { isPending, data, error },
	onPress,
}: {
	kind: 'preview' | 'profile';
	databricks: boolean;
	mutation: { isPending: boolean; data: unknown; error: Error | null };
	onPress: () => void;
}) {
	const action = databricks ? 'Accept costs and load' : data ? 'Reload' : 'Load';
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

function ProfileResults({ data }: { data: TableProfile }) {
	return (
		<>
			<p className="text-sm font-medium">
				{data.rows_sampled} {data.rows_sampled === 1 ? 'row' : 'rows'} sampled
				{data.rows_sampled >= data.sample_limit && ' · Row limit reached'}
			</p>
			{data.truncated && data.columns.length === 50 && (
				<p className="text-xs text-muted-foreground">Showing the first 50 columns.</p>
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
						emptyMessage="This sample returned no columns."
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
