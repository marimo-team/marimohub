import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import { apiClient, apiData } from '@/api/client';
import { useNotebookQuery, useUpdateNotebook } from '@/api/hooks';
import { Button } from '@/components/ui';

export function VersionedFolders({
	projectId,
	notebookId,
}: {
	projectId: string;
	notebookId: string;
}) {
	const { data } = useNotebookQuery(projectId, notebookId, { staleTime: 0 });
	const update = useUpdateNotebook(projectId);
	const [path, setPath] = useState('studio');
	const preview = useMutation({
		mutationFn: (folder: string) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/workspace/version-preview', {
					params: { path: { pid: projectId, nid: notebookId }, query: { path: folder } },
				}),
			),
	});
	if (data?.source.type !== 'local') return null;
	const roots = data.source.versioned_paths ?? [];
	const folder = path.trim().replace(/\/$/, '');
	const pending = preview.isPending || update.isPending;
	const include = () => {
		if (!preview.data) return;
		update.mutate(
			{ notebookId, versioned_paths: [...preview.data.versioned_paths, folder] },
			{
				onSuccess: () => {
					toast.success(`Included ${folder}/ in notebook versions`);
					preview.reset();
					setPath('');
				},
			},
		);
	};
	return (
		<details className="shrink-0 border-b px-4 py-2 text-xs">
			<summary className="cursor-pointer font-medium">
				Versioned folders
				{roots.length > 0 && (
					<span className="ml-2 text-muted-foreground">
						{roots.map((root) => `${root}/`).join(', ')}
					</span>
				)}
			</summary>
			<div className="mt-2 flex flex-wrap items-center gap-2">
				<label className="flex items-center gap-2">
					Workspace folder
					<input
						aria-label="Workspace folder"
						className="h-7 rounded border bg-background px-2"
						placeholder="studio"
						value={path}
						disabled={pending}
						onChange={(event) => {
							setPath(event.target.value);
							preview.reset();
						}}
					/>
				</label>
				<Button size="sm" isDisabled={pending || !folder} onPress={() => preview.mutate(folder)}>
					Preview files
				</Button>
			</div>
			{preview.error && (
				<p role="alert" className="mt-2 text-destructive">
					{preview.error.message}
				</p>
			)}
			{preview.data && (
				<div className="mt-2 space-y-2">
					<p>
						Anyone who can read this notebook can access existing and future files in{' '}
						<strong>{folder}/</strong>, including hidden files. Keep secrets out of this folder. You
						cannot remove the folder from tracking.
					</p>
					{preview.data.files.length > 0 ? (
						<ul className="max-h-28 overflow-auto font-mono">
							{preview.data.files.map((file) => (
								<li key={file}>{file}</li>
							))}
						</ul>
					) : (
						<p>No files yet. New files will be saved with the notebook.</p>
					)}
					<Button size="sm" variant="primary" isDisabled={pending} onPress={include}>
						Include in versions and duplicates
					</Button>
				</div>
			)}
		</details>
	);
}
