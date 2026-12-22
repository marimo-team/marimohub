import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { browseKeys } from '@/api/queryKeys';
import {
	isBrowseAccessError,
	useBrowseTablesQuery,
	useBrowseTableSchemaQuery,
	useBrowseTablePreview,
} from '@/api/hooks';
import { Button } from '@/components/ui';
import { errorMessage } from '@/lib/errors';
import type { IntegrationEntry } from '@/types';
import { NotebookSnippet, OpenInNotebookButton } from './NotebookActions';
import { TabularPreviewGrid } from './TabularPreviewGrid';

const namespace = ['tabs'];

interface Props {
	projectId: string;
	integration: IntegrationEntry;
	notebookAvailable: boolean;
	previewAvailable: boolean;
	requirements: string[];
}

function SheetError({ error }: { error: unknown }) {
	return (
		<p
			role="alert"
			className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive"
		>
			{errorMessage(error)}
		</p>
	);
}

interface BrowserProps extends Props {
	tab?: string;
	onSelect: (namespace: string[], table: string) => void;
}

export function GoogleSheetsBrowser({ tab, onSelect, ...props }: BrowserProps) {
	const { projectId, integration } = props;
	const client = useQueryClient();
	const [denial, setDenial] = useState<Error>();

	function clearQueries(queryKey: readonly unknown[]) {
		void client.cancelQueries({ queryKey });
		client.setQueriesData({ queryKey }, null, { updatedAt: 0 });
	}

	function forgetCatalog(error: Error) {
		// History can reopen inactive starters from other tabs.
		clearQueries(browseKeys.catalog(projectId, integration));
		setDenial(error);
	}

	function handleTabError(error: Error) {
		if (!isBrowseAccessError(error)) return;
		if (error.status !== 422 || !tab) return forgetCatalog(error);
		clearQueries(browseKeys.schema(projectId, integration, namespace, tab));
		void client.invalidateQueries({
			queryKey: browseKeys.tables(projectId, integration, namespace),
		});
	}

	const tabs = useBrowseTablesQuery(projectId, integration, namespace, true, forgetCatalog);
	const titles = [...new Set(tabs.data?.pages.flatMap((page) => page.items))];
	const missing = !!tab && !titles.includes(tab) && !tabs.hasNextPage;
	const schema = useBrowseTableSchemaQuery(
		projectId,
		integration,
		namespace,
		tab ?? '',
		!!tabs.data && !!tab && !missing,
		handleTabError,
	);
	if (tabs.error) return <SheetError error={tabs.error} />;
	if (!tabs.data) return denial ? <SheetError error={denial} /> : <p>Loading tabs…</p>;
	return (
		<section className="flex min-w-0 flex-col gap-4">
			<div className="flex flex-wrap items-center gap-3">
				<label className="flex min-w-0 items-center gap-2 font-medium">
					Tab
					<select
						className="h-9 min-w-0 rounded-md border border-input bg-background px-2"
						value={missing ? '' : (tab ?? '')}
						onChange={(event) => onSelect(namespace, event.target.value)}
						disabled={titles.length === 0}
					>
						<option disabled value="">
							{titles.length > 0 ? 'Choose a tab' : 'No grid tabs'}
						</option>
						{tab && !missing && !titles.includes(tab) && (
							<option disabled value={tab}>
								{tab}
							</option>
						)}
						{titles.map((title) => (
							<option key={title} value={title}>
								{title}
							</option>
						))}
					</select>
				</label>
				{tabs.hasNextPage && (
					<Button isDisabled={tabs.isFetchingNextPage} onPress={() => void tabs.fetchNextPage()}>
						Load more tabs
					</Button>
				)}
			</div>
			{missing ? (
				<p role="alert">This tab is no longer available. Choose another tab.</p>
			) : schema.error ? (
				<SheetError error={schema.error} />
			) : tab && !schema.isFetching && !schema.data ? (
				<p role="alert">Refresh to check this tab again.</p>
			) : (
				tab &&
				(schema.data ? (
					<SheetRange
						key={JSON.stringify([tab, tabs.dataUpdatedAt])}
						onPreviewError={handleTabError}
						tab={tab}
						snippet={schema.data.snippet}
						{...props}
					/>
				) : (
					<p>Checking tab…</p>
				))
			)}
		</section>
	);
}

function SheetRange({
	onPreviewError,
	projectId,
	integration,
	tab,
	notebookAvailable,
	previewAvailable,
	requirements,
	snippet,
}: Props & {
	tab: string;
	snippet?: string;
	onPreviewError: (error: Error) => void;
}) {
	const preview = useBrowseTablePreview(projectId, integration.id);
	const [limit, setLimit] = useState(20);
	return (
		<>
			{previewAvailable ? (
				<>
					<div className="flex flex-wrap items-center gap-2">
						<label className="flex items-center gap-2">
							Range
							<select
								className="h-9 rounded-md border border-input bg-background px-2"
								value={limit}
								onChange={(event) => {
									setLimit(Number(event.target.value));
									preview.reset();
								}}
								disabled={preview.isPending}
							>
								{[10, 20, 50, 100].map((rows) => (
									<option key={rows} value={rows}>
										A1:Z{rows + 1}
									</option>
								))}
							</select>
						</label>
						<Button
							isDisabled={preview.isPending}
							onPress={() =>
								preview.mutate({ namespace, table: tab, limit }, { onError: onPreviewError })
							}
						>
							{preview.isPending ? 'Loading…' : 'Preview range'}
						</Button>
					</div>
					<p className="text-xs text-muted-foreground">
						Row 1 supplies the headers. Values appear as formatted in Google Sheets.
					</p>
					{preview.error && <SheetError error={preview.error} />}
					{preview.data &&
						'rows' in preview.data &&
						(preview.data.rows.length === 0 && preview.data.columns.length > 0 ? (
							<div className="overflow-x-auto whitespace-pre font-mono">
								{preview.data.columns.join('\t')}
							</div>
						) : (
							<TabularPreviewGrid
								columns={preview.data.columns}
								rows={preview.data.rows}
								emptyMessage="This range is empty."
							/>
						))}
				</>
			) : (
				<p>Range preview requires full data browsing.</p>
			)}
			{notebookAvailable && snippet && (
				<>
					<OpenInNotebookButton
						className="self-start"
						projectId={projectId}
						notebook={{
							title: `explore_${integration.name}`,
							heading: integration.name,
							description: `Read ${tab} from ${integration.name}`,
							snippet,
							requirements,
						}}
					/>
					<NotebookSnippet
						snippet={snippet}
						requirements={requirements}
						title="Load A1:Z101 in a notebook"
					/>
				</>
			)}
		</>
	);
}
