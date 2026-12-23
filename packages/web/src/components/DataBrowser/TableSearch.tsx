import { useState } from 'react';
import { quoteSqlIdentifier } from '@marimo-hub/core/data-query-sql';
import { useTableSearch } from '@/api/tableSearch';
import { Button, SearchField } from '@/components/ui';
import { NAMESPACE_JOINER } from '@/lib/integrationBrowse';
import { errorMessage } from '@/lib/errors';

const MAX_QUERY_LENGTH = 256;
const incompleteReasons = {
	timeout: 'Search timed out.',
	budget: 'Search budget reached.',
	bytes: 'Some matches exceeded the response size limit.',
	limit: 'More tables matched than can be shown.',
	cycle: 'The source repeated a page.',
};

interface Source {
	pid: string;
	iid: string;
	name: string;
	query: string;
	expanded: string[];
	onSelect: (namespace: string[], table: string) => void;
}

export function TableSearch({
	onChange,
	...source
}: Source & { onChange: (value: string) => void }) {
	const [submitted, setSubmitted] = useState<string>();
	const { query, name } = source;
	const tooLong = query.length > MAX_QUERY_LENGTH;
	const valid = !tooLong && query.trim().length > 0;
	const search = () => {
		if (valid) setSubmitted(query);
	};
	return (
		<>
			<SearchField
				aria-label="Filter loaded tables"
				placeholder="Filter loaded tables…"
				value={query}
				onChange={(value) => {
					setSubmitted(undefined);
					onChange(value);
				}}
				onSubmit={search}
			/>
			{tooLong && (
				<p className="text-xs">Use {MAX_QUERY_LENGTH} characters or fewer to search this source.</p>
			)}
			{valid &&
				(submitted === query ? (
					<SearchResults {...source} close={() => setSubmitted(undefined)} />
				) : (
					<Button size="sm" onPress={search}>
						Search source{' '}
						<span className="truncate" title={name}>
							{name}
						</span>
					</Button>
				))}
		</>
	);
}

function SearchResults({
	pid,
	iid,
	query,
	name,
	expanded,
	onSelect,
	close,
}: Source & { close: () => void }) {
	const [namespace, setNamespace] = useState<string>();
	const search = useTableSearch(pid, iid, query, namespace?.split(NAMESPACE_JOINER));
	const { data, error } = search;
	const pending = search.isFetching || search.isPending;
	const items = data?.items.filter((item) => item.integration_id === iid) ?? [];
	const reason = data?.coverage.reason;
	const summary = !data?.coverage.partial
		? `${items.length} ${items.length === 1 ? 'result' : 'results'} from`
		: 'Results from';
	return (
		<section
			aria-label="Source search results"
			className="max-h-[40vh] overflow-y-auto border-b pb-2 text-xs max-lg:max-h-[22vh]"
		>
			<div className="sticky top-0 flex items-center justify-between gap-2 bg-card">
				<span aria-live="polite" className="min-w-0 break-words font-medium">
					{pending ? 'Searching' : error ? 'Search failed for' : summary} {name}
				</span>
				<Button size="sm" variant="ghost" onPress={close}>
					{pending ? 'Cancel' : 'Close results'}
				</Button>
			</div>
			{namespace && <p className="break-all">{qualified(namespace.split(NAMESPACE_JOINER))}</p>}
			{!pending && error && (
				<p role="alert" className="break-words text-destructive">
					{errorMessage(error)}
				</p>
			)}
			{!pending && !error && data && (
				<>
					{data.coverage.partial && (
						<div className="my-1 space-y-1 rounded-md bg-muted p-2">
							<p aria-live="polite">
								Incomplete results.{' '}
								{(reason && incompleteReasons[reason]) ?? 'Search stopped early.'} Try a more
								specific table name{!namespace && ' or search one expanded namespace'}.
							</p>
							{!namespace && expanded.length > 0 && (
								<select
									aria-label="Search one namespace"
									className="w-full rounded border bg-card p-1"
									value=""
									onChange={(event) => setNamespace(event.target.value)}
								>
									<option value="" disabled>
										Search one namespace…
									</option>
									{expanded.map((value) => (
										<option key={value} value={value}>
											{qualified(value.split(NAMESPACE_JOINER))}
										</option>
									))}
								</select>
							)}
						</div>
					)}
					{items.length === 0 && !data.coverage.partial && <p>No matching tables.</p>}
					{items.map((item) => (
						<button
							key={JSON.stringify([item.namespace, item.table])}
							type="button"
							className="block w-full rounded-md px-2 py-1.5 text-left break-all whitespace-pre-wrap hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
							onClick={() => {
								close();
								onSelect(item.namespace, item.table);
							}}
						>
							<span className="block text-sm font-medium">{item.table}</span>
							<span className="text-muted-foreground">{qualified(item.namespace)}</span>
						</button>
					))}
				</>
			)}
		</section>
	);
}

function qualified(parts: string[]) {
	return parts.map(quoteSqlIdentifier).join('.');
}
