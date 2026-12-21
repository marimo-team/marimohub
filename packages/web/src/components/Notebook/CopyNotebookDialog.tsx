import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { z } from 'zod';
import { useCopyNotebook, useProjectsQuery } from '@/api/hooks';
import { FormDialog, requiredText, schemaValidators, useAppForm } from '@/components/form';
import { Callout } from '@/components/ui/Callout';

const schema = z.object({
	title: requiredText('Notebook name'),
	destination: requiredText('Destination project'),
});

export function CopyNotebookDialog({
	onClose,
	projectId,
	notebook,
}: {
	onClose: () => void;
	projectId: string;
	notebook: { id: string; title: string };
}) {
	const navigate = useNavigate();
	const projects = useProjectsQuery(
		{ editable_only: 'true', status: 'active' },
		{ throwOnError: false },
	);
	const destinations = projects.data?.filter((project) => project.id !== projectId) ?? [];
	const nameCounts = new Map<string, number>();
	for (const { name } of destinations) {
		nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
	}
	const copy = useCopyNotebook(projectId);
	const form = useAppForm({
		defaultValues: { title: notebook.title, destination: '' },
		validators: schemaValidators(schema),
		onSubmit: ({ value }) => {
			copy.mutate(
				{ notebookId: notebook.id, destination: value.destination, title: value.title.trim() },
				{
					onSuccess: (created) => {
						toast.success(`Created “${created.title}”`);
						onClose();
						void navigate(`/projects/${created.project_id}`);
					},
				},
			);
		},
	});
	return (
		<FormDialog
			form={form}
			isOpen
			onClose={onClose}
			isPending={copy.isPending}
			title="Copy to project"
			submitLabel="Copy"
			pendingLabel="Copying…"
			submitDisabled={projects.isError || destinations.length === 0}
		>
			<p className="text-sm">
				Only the saved notebook code will be copied. The new notebook will use the destination
				project’s defaults and won’t include workspace files, history, or a Git connection.
			</p>
			{projects.isPending ? (
				<p>Loading projects…</p>
			) : projects.isError ? (
				<p role="alert">Could not load destination projects.</p>
			) : destinations.length === 0 ? (
				<p>You need editor access in another active project to copy this notebook.</p>
			) : (
				<>
					<form.AppField name="title">
						{(field) => (
							<field.TextField label="Notebook name" autoFocus isDisabled={copy.isPending} />
						)}
					</form.AppField>
					<div className="max-h-64 overflow-y-auto">
						<form.AppField name="destination">
							{(field) => (
								<field.RadioGroupField
									label="Destination project"
									isDisabled={copy.isPending}
									options={destinations.map((project) => ({
										value: project.id,
										label: project.name,
										description: nameCounts.get(project.name) === 1 ? undefined : project.id,
									}))}
								/>
							)}
						</form.AppField>
					</div>
				</>
			)}
			{copy.error && <Callout variant="error">{copy.error.message}</Callout>}
		</FormDialog>
	);
}
