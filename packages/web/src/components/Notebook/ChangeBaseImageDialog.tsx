import { toast } from 'sonner';
import { FormDialog, useAppForm, useSeedOnOpen } from '@/components/form';
import { useNotebookQuery, useUpdateNotebook } from '@/api/hooks';
import { baseImageOptions, DEFAULT_BASE_IMAGE, useSandboxImages } from './baseImage';

interface ChangeBaseImageDialogProps {
	isOpen: boolean;
	onClose: () => void;
	projectId: string;
	notebook: { id: string; title: string };
}

export function ChangeBaseImageDialog({
	isOpen,
	onClose,
	projectId,
	notebook,
}: ChangeBaseImageDialogProps) {
	const images = useSandboxImages();
	const detail = useNotebookQuery(projectId, notebook.id);
	const current = detail.data?.meta.base_image ?? DEFAULT_BASE_IMAGE;
	const appCurrent = detail.data?.meta.app_base_image ?? DEFAULT_BASE_IMAGE;
	const updateNotebook = useUpdateNotebook(projectId);
	const form = useAppForm({
		defaultValues: { baseImage: current, appBaseImage: appCurrent },
		onSubmit: async ({ value }) => {
			const choice = value.baseImage;
			try {
				await updateNotebook.mutateAsync({
					notebookId: notebook.id,
					...(choice !== current
						? { base_image: choice === DEFAULT_BASE_IMAGE ? null : choice }
						: {}),
					...(value.appBaseImage !== appCurrent
						? {
								app_base_image:
									value.appBaseImage === DEFAULT_BASE_IMAGE ? null : value.appBaseImage,
							}
						: {}),
				});
				toast.success('Sandbox images saved');
				onClose();
			} catch {
				return;
			}
		},
	});
	// Seed once the current choice is KNOWN. Gating on success (not just
	// !isLoading) keeps a failed detail fetch from seeding "Default" — saving
	// that would silently clear a stored choice the user never saw.
	useSeedOnOpen(form, isOpen && detail.isSuccess, { baseImage: current, appBaseImage: appCurrent });

	return (
		<FormDialog
			form={form}
			isPending={updateNotebook.isPending}
			requireDirty
			submitDisabled={!detail.isSuccess}
			isOpen={isOpen}
			onClose={onClose}
			title="Change Base Image"
			submitLabel="Save"
			pendingLabel="Saving..."
			width="lg"
		>
			<p className="text-xs text-muted-foreground">
				Choose the images for &quot;{notebook.title}&quot;. Changes apply when a new sandbox starts.
			</p>
			<form.AppField name="baseImage">
				{(f) => <f.RadioGroupField label="Base image" options={baseImageOptions(images)} />}
			</form.AppField>
			<form.AppField name="appBaseImage">
				{(f) => <f.RadioGroupField label="App image" options={baseImageOptions(images, true)} />}
			</form.AppField>
		</FormDialog>
	);
}
