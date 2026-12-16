import { useMemo } from 'react';
import { toast } from 'sonner';
import { useUpdateNotebook } from '@/api/hooks';
import { FormDialog, useAppForm, useSeedOnOpen } from '@/components/form';
import { TagsField } from '@/components/form/fields/TagsField';
import { TagFieldValue } from '@/lib/tagFieldValue';

interface EditNotebookTagsDialogProps {
	isOpen: boolean;
	onClose: () => void;
	projectId: string;
	notebook: { id: string; tags: string[] };
}

export function EditNotebookTagsDialog({
	isOpen,
	onClose,
	projectId,
	notebook,
}: EditNotebookTagsDialogProps) {
	const updateNotebook = useUpdateNotebook(projectId);
	const defaultValues = useMemo(
		() => ({ tags: TagFieldValue.fromTags(notebook.tags) }),
		[notebook.tags],
	);
	const form = useAppForm({
		defaultValues,
		onSubmit: ({ value }) => {
			updateNotebook.mutate(
				{ notebookId: notebook.id, tags: value.tags.tags },
				{
					onSuccess: () => {
						toast.success('Notebook tags updated');
						onClose();
					},
				},
			);
		},
	});
	useSeedOnOpen(form, isOpen, defaultValues);

	return (
		<FormDialog
			form={form}
			isPending={updateNotebook.isPending}
			isOpen={isOpen}
			onClose={onClose}
			title="Edit notebook tags"
			submitLabel="Save"
			pendingLabel="Saving..."
			requireDirty
		>
			<form.AppField name="tags">{() => <TagsField />}</form.AppField>
		</FormDialog>
	);
}
