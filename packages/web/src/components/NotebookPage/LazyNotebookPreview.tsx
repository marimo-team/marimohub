import { useState } from 'react';
import { useNotebookVersionQuery } from '@/api/hooks';
import { Button } from '@/components/ui/Button';
import { StaticNotebookView } from './StaticNotebookView';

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
	onStart: () => void;
}) {
	const [showCode, setShowCode] = useState(false);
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
					onPress={() => setShowCode(false)}
				>
					Outputs
				</Button>
				<Button
					size="sm"
					variant="ghost"
					aria-pressed={showCode}
					isDisabled={!versionId}
					onPress={() => setShowCode(true)}
				>
					Source
				</Button>
				<Button className="ml-auto" variant="primary" onPress={onStart}>
					Start editor
				</Button>
			</div>
			{showCode ? (
				<div className="flex-1 overflow-auto p-4">
					{source.data ? (
						<pre className="text-sm">{source.data.code}</pre>
					) : (
						<output>
							{source.isError ? 'Could not load the saved source.' : 'Loading saved source…'}
						</output>
					)}
				</div>
			) : (
				<StaticNotebookView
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
