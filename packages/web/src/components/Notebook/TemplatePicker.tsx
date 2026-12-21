import {
	ArrowLeftRight,
	ChevronRight,
	FileCode2,
	Folder,
	LayoutTemplate,
	SearchX,
} from 'lucide-react';
import type { useTemplatePreview } from '@/api/hooks';
import { useNotebookTemplates } from '@/api/hooks';
import { Button, SearchField } from '@/components/ui';
import { EmptyState } from '@/components/ui/EmptyState';
import { Callout } from '@/components/ui/Callout';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useSearchField } from '@/hooks/useSearchField';
import type { NotebookTemplate } from '@/types';
import { ThumbnailImage } from './Thumbnail';

const PREVIEW_LIMIT = 6000;

function RetryCallout({
	message,
	retry,
	label = 'Retry',
}: {
	message: string;
	retry: () => Promise<unknown>;
	label?: string;
}) {
	return (
		<Callout variant="error">
			{message}{' '}
			<Button size="sm" onPress={() => void retry()}>
				{label}
			</Button>
		</Callout>
	);
}

function TemplateSummary({ template }: { template: NotebookTemplate }) {
	return (
		<>
			<span className="flex aspect-video w-20 max-[380px]:w-16 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted/60 sm:w-28">
				<ThumbnailImage
					projectId={template.project_id}
					notebookId={template.id}
					revision={template.thumbnail_revision}
				>
					<LayoutTemplate className="size-6 text-muted-foreground/60" />
				</ThumbnailImage>
			</span>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left sm:gap-1">
				<span className="line-clamp-2 text-sm font-semibold wrap-anywhere" title={template.title}>
					{template.title}
				</span>
				<span className="flex items-center gap-1 text-xs text-muted-foreground">
					<Folder className="size-3 shrink-0" />
					<span className="truncate" title={template.project_name}>
						{template.project_name}
					</span>
				</span>
				{template.description && template.description !== template.title && (
					<span className="line-clamp-2 text-xs text-muted-foreground wrap-anywhere">
						{template.description}
					</span>
				)}
			</span>
		</>
	);
}

type Preview = ReturnType<typeof useTemplatePreview>;

function TemplatePreview({ preview }: { preview: Preview }) {
	if (preview.isPending) return <output>Loading preview…</output>;
	if (preview.isError)
		return (
			<RetryCallout message={preview.error.message} retry={preview.refetch} label="Retry preview" />
		);
	return (
		<div className="overflow-hidden rounded-lg border">
			<div className="flex items-center gap-1.5 border-b bg-muted/60 px-3 py-2 text-xs font-medium text-muted-foreground">
				<FileCode2 className="size-3.5" />
				Saved code
			</div>
			<pre
				aria-label="Saved code preview"
				className="max-h-[clamp(5rem,calc(100dvh-36rem),10.75rem)] overflow-auto bg-muted/20 p-3 text-xs leading-5"
			>
				{preview.data.code.slice(0, PREVIEW_LIMIT)}
				{preview.data.code.length > PREVIEW_LIMIT && '\n…'}
			</pre>
		</div>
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
	const { query: search, setQuery: setSearch, inputRef } = useSearchField();
	const query = useDebouncedValue(search.trim());
	const templates = useNotebookTemplates(query, !selected);
	const items = templates.data?.pages.flatMap((page) => page.items) ?? [];
	if (selected)
		return (
			<>
				<div className="flex items-center gap-3 max-sm:gap-2">
					<TemplateSummary template={selected} />
					<Button
						variant="ghost"
						className="max-sm:px-2"
						size="sm"
						onPress={() => onSelect(null)}
						isDisabled={isPending}
					>
						<ArrowLeftRight className="size-4 sm:hidden" />
						<span className="max-sm:sr-only">Change template</span>
					</Button>
				</div>
				<TemplatePreview preview={preview} />
				<p className="text-xs text-muted-foreground">
					Only saved code is copied. Your notebook will use this project’s defaults.
				</p>
				{error && <Callout variant="error">{error.message}</Callout>}
			</>
		);
	return (
		<>
			<SearchField
				aria-label="Search templates"
				placeholder="Search templates"
				inputRef={inputRef}
				value={search}
				onChange={setSearch}
				onKeyDown={(event) => {
					if (event.key === 'Enter') event.preventDefault();
				}}
			/>
			<div className="h-[clamp(10rem,calc(100dvh-24rem),24rem)] overflow-y-auto overscroll-contain sm:max-h-92">
				{templates.isPending || templates.isRefetching || query !== search.trim() ? (
					<output className="text-sm text-muted-foreground">Loading templates…</output>
				) : templates.isError && !templates.isFetchNextPageError ? (
					<RetryCallout message="Could not load templates." retry={templates.refetch} />
				) : items.length === 0 ? (
					<div className="flex min-h-full flex-col justify-center">
						<EmptyState
							icon={query ? <SearchX /> : <LayoutTemplate />}
							message={query ? 'No matching templates.' : 'No templates available.'}
							description={
								query
									? 'Try a different notebook or project name.'
									: 'Ask a project manager to mark a notebook as a template.'
							}
						/>
					</div>
				) : (
					<div className="space-y-2">
						{items.map((template) => (
							<Button
								key={`${template.project_id}/${template.id}`}
								variant="unstyled"
								className="flex w-full cursor-pointer items-center gap-3 rounded-lg border border-input p-2.5 transition-colors max-sm:gap-2 max-sm:p-2 hover:border-primary/50 hover:bg-primary/5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
								onPress={() => onSelect(template)}
							>
								<TemplateSummary template={template} />
								<ChevronRight className="size-4 shrink-0 text-muted-foreground max-sm:hidden" />
							</Button>
						))}
						{templates.isFetchNextPageError && (
							<RetryCallout
								message="Could not load more templates."
								retry={templates.fetchNextPage}
							/>
						)}
						{templates.hasNextPage && !templates.isFetchNextPageError && (
							<Button
								variant="ghost"
								className="w-full"
								onPress={() => void templates.fetchNextPage()}
								isDisabled={templates.isFetchingNextPage}
							>
								{templates.isFetchingNextPage ? 'Loading…' : 'Load more templates'}
							</Button>
						)}
					</div>
				)}
			</div>
		</>
	);
}
