import { useState } from 'react';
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

function imagePatchValue(current: string, selected: string): string | null | undefined {
	if (selected === current) return undefined;
	return selected === DEFAULT_BASE_IMAGE ? null : selected;
}

export function ChangeBaseImageDialog({
	isOpen,
	onClose,
	projectId,
	notebook,
}: ChangeBaseImageDialogProps) {
	const images = useSandboxImages();
	const detail = useNotebookQuery(projectId, notebook.id);
	const [seed, setSeed] = useState<{ baseImage: string; appBaseImage: string }>();
	// Keep the opening values as the PATCH baseline across background refetches.
	if (isOpen && detail.isSuccess && !seed) {
		setSeed({
			baseImage: detail.data.meta.base_image ?? DEFAULT_BASE_IMAGE,
			appBaseImage: detail.data.meta.app_base_image ?? DEFAULT_BASE_IMAGE,
		});
	} else if (!isOpen && seed) {
		setSeed(undefined);
	}
	const defaultValues = seed ?? { baseImage: DEFAULT_BASE_IMAGE, appBaseImage: DEFAULT_BASE_IMAGE };
	const updateNotebook = useUpdateNotebook(projectId);
	const form = useAppForm({
		defaultValues,
		onSubmit: async ({ value }) => {
			try {
				await updateNotebook.mutateAsync({
					notebookId: notebook.id,
					base_image: imagePatchValue(defaultValues.baseImage, value.baseImage),
					app_base_image: imagePatchValue(defaultValues.appBaseImage, value.appBaseImage),
				});
				toast.success('Sandbox images saved');
				onClose();
			} catch {
				return;
			}
		},
	});
	// A failed detail fetch must not seed defaults over unknown stored choices.
	useSeedOnOpen(form, isOpen && seed !== undefined, defaultValues);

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
