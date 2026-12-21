import { useState } from 'react';
import { ChevronRight, LayoutTemplate } from 'lucide-react';
import type { useTemplatePreview } from '@/api/hooks';
import { useNotebookTemplates } from '@/api/hooks';
import { Button, SearchField } from '@/components/ui';
import { Callout } from '@/components/ui/Callout';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import type { NotebookTemplate } from '@/types';

function TemplateSummary({ template }: { template: NotebookTemplate }) {
	return (
		<span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
			<span className="truncate text-xs text-muted-foreground">{template.project_name}</span>
			<span className="truncate text-sm font-medium">{template.title}</span>
			{template.description && (
				<span className="line-clamp-2 text-xs text-muted-foreground">{template.description}</span>
			)}
		</span>
	);
}

type Preview = ReturnType<typeof useTemplatePreview>;

function TemplatePreview({ preview }: { preview: Preview }) {
	if (preview.isPending) return <output>Loading preview…</output>;
	if (preview.isError)
		return (
			<Callout variant="error">
				{preview.error.message}{' '}
				<Button size="sm" onPress={() => void preview.refetch()}>
					Retry preview
				</Button>
			</Callout>
		);
	return (
		<pre
			aria-label="Saved code preview"
			className="max-h-44 overflow-auto rounded-md border bg-muted/40 p-3 text-xs"
		>
			{preview.data.code.slice(0, 6000)}
			{preview.data.code.length > 6000 && '\n…'}
		</pre>
	);
}

export function TemplatePicker({
	selected,
	preview,
	onSelect,
	error,
	isPending,
}: {
	selected: NotebookTemplate | null;
	preview: Preview;
	onSelect: (template: NotebookTemplate | null) => void;
	error: Error | null;
	isPending: boolean;
}) {
	const [search, setSearch] = useState('');
	const query = useDebouncedValue(search.trim());
	const templates = useNotebookTemplates(query, !selected);
	const items = templates.data?.pages.flatMap((page) => page.items) ?? [];
	if (selected)
		return (
			<>
				<div className="flex items-center gap-2">
					<TemplateSummary template={selected} />
					<Button size="sm" onPress={() => onSelect(null)} isDisabled={isPending}>
						Change template
					</Button>
				</div>
				<TemplatePreview preview={preview} />
				<p className="text-xs text-muted-foreground">
					Creates an independent notebook with the latest saved code and this project’s defaults.
					Workspace files and history stay with the template.
				</p>
				{error && <Callout variant="error">{error.message}</Callout>}
			</>
		);
	return (
		<>
			<SearchField
				aria-label="Search templates"
				placeholder="Search templates or projects"
				value={search}
				onChange={setSearch}
				onKeyDown={(event) => {
					if (event.key === 'Enter') event.preventDefault();
				}}
			/>
			{templates.isPending || templates.isRefetching || query !== search.trim() ? (
				<output className="text-sm text-muted-foreground">Loading templates…</output>
			) : templates.isError && !templates.isFetchNextPageError ? (
				<Callout variant="error">
					Could not load templates.{' '}
					<Button size="sm" onPress={() => void templates.refetch()}>
						Retry
					</Button>
				</Callout>
			) : items.length === 0 ? (
				<p className="py-6 text-center text-sm text-muted-foreground">
					{query
						? 'No matching templates.'
						: 'No templates available. Project managers can mark a notebook as a template from its menu.'}
				</p>
			) : (
				<div className="max-h-72 space-y-2 overflow-y-auto">
					{items.map((template) => (
						<Button
							key={`${template.project_id}/${template.id}`}
							variant="unstyled"
							className="flex w-full cursor-pointer items-center gap-3 rounded-lg border border-input px-3 py-2.5 hover:border-primary/50 hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
							onPress={() => onSelect(template)}
						>
							<LayoutTemplate className="size-4 shrink-0 text-muted-foreground" />
							<TemplateSummary template={template} />
							<ChevronRight className="size-4 shrink-0 text-muted-foreground" />
						</Button>
					))}
					{templates.isFetchNextPageError ? (
						<Callout variant="error">
							Could not load more templates.{' '}
							<Button size="sm" onPress={() => void templates.fetchNextPage()}>
								Retry
							</Button>
						</Callout>
					) : (
						templates.hasNextPage && (
							<Button
								variant="ghost"
								className="w-full"
								onPress={() => void templates.fetchNextPage()}
								isDisabled={templates.isFetchingNextPage}
							>
								{templates.isFetchingNextPage ? 'Loading…' : 'Load more templates'}
							</Button>
						)
					)}
				</div>
			)}
		</>
	);
}
