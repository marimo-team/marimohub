import { useScopedGeneration } from '@/hooks/useGeneration';
import { useLocation, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useCreateNotebook } from '@/api/hooks';
import { Check, Copy, NotebookPen } from 'lucide-react';
import { Button } from '@/components/ui';
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard';
import { cn } from '@/lib/utils';
import type { SeededNotebook } from './notebookSeed';
import { seededNotebookCode } from './notebookSeed';

export function OpenInNotebookButton({
	projectId,
	notebook,
	label = 'Open in Notebook',
	isDisabled = false,
	className,
}: {
	projectId: string;
	notebook: SeededNotebook;
	label?: string;
	isDisabled?: boolean;
	className?: string;
}) {
	const { mutateAsync, isPending } = useCreateNotebook(projectId);
	const navigate = useNavigate();
	const selection = useScopedGeneration(useLocation().key);

	async function openNotebook() {
		const { title, description } = notebook;
		const generation = selection.current();
		try {
			const created = await mutateAsync({ title, description, code: seededNotebookCode(notebook) });
			toast.success(`Created "${title}"`);
			if (!selection.isCurrent(generation)) return;
			void navigate(`/projects/${projectId}/notebooks/${created.id}`, { state: { title } });
		} catch {
			// The shared mutation handler reports the failure. Keep the current selection.
		}
	}

	return (
		<Button
			variant="primary"
			className={className}
			onPress={() => void openNotebook()}
			isDisabled={isDisabled || isPending}
		>
			<NotebookPen className="size-4" aria-hidden />
			<span aria-live="polite">{isPending ? 'Creating Notebook…' : label}</span>
		</Button>
	);
}

export function NotebookSnippet({
	snippet,
	title = 'Notebook Code',
	requirements,
	className,
}: {
	snippet: string;
	title?: string;
	requirements?: string[];
	className?: string;
}) {
	const { copied, copy } = useCopyToClipboard();
	return (
		<section className={cn('flex min-w-0 flex-col gap-2', className)}>
			<div className="flex min-h-9 items-center justify-between gap-3">
				<h3 className="text-sm font-medium text-foreground">{title}</h3>
				<Button variant="ghost" size="sm" onPress={() => void copy(snippet)}>
					{copied ? (
						<Check className="size-4 text-primary" aria-hidden />
					) : (
						<Copy className="size-4" aria-hidden />
					)}
					<span aria-live="polite">{copied ? 'Copied' : 'Copy Snippet'}</span>
				</Button>
			</div>
			{requirements && requirements.length > 0 && (
				<p className="text-sm text-muted-foreground">
					New notebooks install packages at startup with PEP 723. For manual setup, add the packages
					to <code>project.dependencies</code> in <code>pyproject.toml</code> and restart the
					sandbox. Paste the snippet into a Python cell.
				</p>
			)}
			<pre
				translate="no"
				className="max-h-96 overflow-auto rounded-lg border border-input bg-muted/40 p-4 font-mono text-xs leading-5"
			>
				<code>{snippet}</code>
			</pre>
		</section>
	);
}
