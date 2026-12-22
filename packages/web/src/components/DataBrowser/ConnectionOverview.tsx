import { Button } from '@/components/ui';
import type { IntegrationEntry, IntegrationKind } from '@/types';
import type { connectionOperations } from './connectionAccess';

export function ConnectionOverview({
	entry,
	kind,
	summary,
	notebookHint,
	notebook,
	tables,
	objects,
	sql,
	onSelect,
}: {
	entry: IntegrationEntry;
	kind: IntegrationKind;
	summary?: string;
	notebookHint?: string;
	notebook: boolean;
	tables?: ReturnType<typeof connectionOperations>['tables'];
	objects?: ReturnType<typeof connectionOperations>['objects'];
	sql: boolean;
	onSelect: (surface: 'objects' | 'query') => void;
}) {
	const browse = tables?.available || objects?.available;
	const preview = (tables?.available && tables.preview) || (objects?.available && objects.preview);
	const item = tables?.available ? 'a table' : 'an object';
	const reason = tables?.reason ?? objects?.reason ?? notebookHint;
	return (
		<article className="flex h-full flex-col gap-5 overflow-y-auto rounded-xl border bg-card p-5 sm:p-6">
			<header>
				<p className="text-muted-foreground">
					{kind.title} · {entry.scope === 'org' ? 'Organization' : 'Project'}
				</p>
				<h2 className="break-words text-xl font-semibold" translate="no">
					{entry.name}
				</h2>
			</header>
			{summary ? (
				<p>{summary}</p>
			) : (
				<div className="flex flex-col gap-5">
					{notebook && (
						<section>
							<h3 className="font-medium">Connect</h3>
							<p className="text-muted-foreground">
								{browse
									? `Select ${item} to open it in a notebook.`
									: 'Start a notebook editor to use this connection. See Integration settings for setup instructions.'}
							</p>
							{kind.requirements.length > 0 && (
								<p className="mt-2">
									Install <code>{kind.requirements.join(', ')}</code>
								</p>
							)}
						</section>
					)}
					{browse && (
						<section>
							<h3 className="font-medium">Browse</h3>
							{tables?.available && (
								<p className="text-muted-foreground">
									Choose a table in the catalog to see its schema and statistics.
								</p>
							)}
							{objects?.available && (
								<Button className="mt-2" onPress={() => onSelect('objects')}>
									Browse objects
								</Button>
							)}
						</section>
					)}
					{preview && (
						<section>
							<h3 className="font-medium">Preview</h3>
							<p className="text-muted-foreground">
								Select {item} and open Preview to load a sample.
							</p>
						</section>
					)}
					{sql && (
						<section>
							<h3 className="font-medium">SQL</h3>
							{(entry.kind === 'duckdb_http' || entry.kind === 'ducklake') && (
								<p className="text-muted-foreground">
									Query this read-only catalog using{' '}
									<code translate="no">&quot;{entry.name}&quot;.schema_name.table_name</code>.
								</p>
							)}
							<Button className="mt-2" variant="primary" onPress={() => onSelect('query')}>
								Open SQL editor
							</Button>
						</section>
					)}
					{!browse && (reason || (!sql && !notebook)) && (
						<p className="text-muted-foreground">
							{reason ?? 'No actions are available for this connection with your current access.'}
						</p>
					)}
				</div>
			)}
		</article>
	);
}
