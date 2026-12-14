import { useState } from 'react';
import { useNotebookHtmlQuery, useNotebookVersionQuery } from '@/api/hooks';
import { Button } from '@/components/ui/Button';
import { StaticNotebookContent } from './StaticNotebookView';

export function LazyNotebookPreview({
	projectId,
	notebookId,
	title,
	versionId,
	onStart,
}: {
	projectId: string;
	notebookId: string;
	title: string;
	versionId?: string;
	onStart?: () => void;
}) {
	const [view, setView] = useState<'outputs' | 'source'>();
	const outputs = useNotebookHtmlQuery(projectId, notebookId);
	const showCode =
		view === 'source' || (view === undefined && !!versionId && !outputs.isPending && !outputs.data);
	const source = useNotebookVersionQuery(
		projectId,
		notebookId,
		showCode ? (versionId ?? null) : null,
	);
	return (
		<>
			<div className="flex items-center gap-2 border-b px-4 py-2">
				<Button
					size="sm"
					variant="ghost"
					aria-pressed={!showCode}
					onPress={() => setView('outputs')}
				>
					Outputs
				</Button>
				<Button
					size="sm"
					variant="ghost"
					aria-pressed={showCode}
					isDisabled={!versionId}
					onPress={() => setView('source')}
				>
					Source
				</Button>
				{onStart ? (
					<Button className="ml-auto" variant="primary" onPress={onStart}>
						Start editor
					</Button>
				) : (
					<output className="ml-auto text-sm text-muted-foreground">Starting editor…</output>
				)}
			</div>
			{showCode ? (
				<div className="flex-1 overflow-auto p-4">
					{source.data ? (
						<pre className="font-mono text-sm leading-6">{source.data.code}</pre>
					) : (
						<output>
							{source.isError ? 'Could not load the saved source.' : 'Loading saved source…'}
						</output>
					)}
				</div>
			) : (
				<StaticNotebookContent
					outputs={outputs}
					projectId={projectId}
					notebookId={notebookId}
					title={title}
					variant="standalone"
					headVersionId={versionId}
				/>
			)}
		</>
	);
}
