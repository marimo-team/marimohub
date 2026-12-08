import { Finder, formatFileSize, useFinderStore } from '@marimo-team/react-finder';
import type { FileItem, PreviewContent } from '@marimo-team/react-finder';
import type { EditorView } from '@codemirror/view';
import { useQueryClient } from '@tanstack/react-query';
import { Download, File, Save } from 'lucide-react';
import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { Ref } from 'react';
import { toast } from 'sonner';
import { notebookKeys } from '@/api/queryKeys';
import { Button } from '@/components/ui';
import { triggerDownload } from '@/lib/download';
import { errorMessage } from '@/lib/errors';
import type { WorkspaceAccess } from './workspacePolicy';
import {
	decodeWorkspaceText,
	isWorkspaceTextFile,
	MAX_TEXT_EDITOR_BYTES,
} from './workspacePreview';

function loadEditorRuntime() {
	return Promise.all([
		import('codemirror'),
		import('@codemirror/state'),
		import('@codemirror/view'),
	]);
}

function CodeEditor({
	value,
	readOnly,
	onChange,
	onSave,
}: {
	value: string;
	readOnly: boolean;
	onChange: (value: string) => void;
	onSave: () => void;
}) {
	const host = useRef<HTMLDivElement>(null);
	const [initialValue] = useState(value);
	const saveRef = useRef(onSave);
	const changeRef = useRef(onChange);
	const [loadError, setLoadError] = useState<string | null>(null);
	useEffect(() => {
		saveRef.current = onSave;
		changeRef.current = onChange;
	}, [onChange, onSave]);

	useEffect(() => {
		if (!host.current) return;
		let cancelled = false;
		let view: EditorView | undefined;
		void loadEditorRuntime()
			.then(([{ basicSetup }, { EditorState }, { EditorView, keymap }]) => {
				if (cancelled || !host.current) return;
				view = new EditorView({
					parent: host.current,
					state: EditorState.create({
						doc: initialValue,
						extensions: [
							basicSetup,
							EditorState.readOnly.of(readOnly),
							EditorView.lineWrapping,
							EditorView.updateListener.of((update) => {
								if (update.docChanged) changeRef.current(update.state.doc.toString());
							}),
							keymap.of([
								{
									key: 'Mod-s',
									preventDefault: true,
									run: () => {
										saveRef.current();
										return true;
									},
								},
							]),
							EditorView.theme({
								'&': { height: '100%', fontSize: '13px' },
								'.cm-scroller': { overflow: 'auto' },
							}),
						],
					}),
				});
			})
			.catch((cause: unknown) => {
				if (!cancelled) setLoadError(errorMessage(cause));
			});
		return () => {
			cancelled = true;
			view?.destroy();
		};
	}, [initialValue, readOnly]);

	if (loadError) {
		return (
			<div role="alert" className="border-t p-4 text-sm text-destructive">
				Couldn’t load the text editor: {loadError}
			</div>
		);
	}

	return <div ref={host} className="min-h-0 flex-1 overflow-hidden border-t" />;
}

export interface WorkspaceFilePreviewHandle {
	readonly dirty: boolean;
}

export function WorkspaceFilePreview({
	path,
	access,
	ref,
}: {
	path: string | null;
	access: WorkspaceAccess;
	ref?: Ref<WorkspaceFilePreviewHandle>;
}) {
	return (
		<Finder.Preview path={path ?? undefined} read>
			{({ item, content }) => (
				<FilePreviewContent
					key={item?.path}
					item={item}
					content={content}
					access={access}
					ref={ref}
				/>
			)}
		</Finder.Preview>
	);
}

function FilePreviewContent({
	item,
	content,
	access,
	ref,
}: {
	item: FileItem | null;
	content: PreviewContent;
	access: WorkspaceAccess;
	ref?: Ref<WorkspaceFilePreviewHandle>;
}) {
	const store = useFinderStore();
	const queryClient = useQueryClient();
	const [document, setDocument] = useState<{
		baseline: string;
		draft: string;
		revision: number;
	} | null>(null);
	const dirty = document !== null && document.draft !== document.baseline;
	useImperativeHandle(ref, () => ({ dirty }), [dirty]);
	const writing = useRef(false);
	const [textError, setTextError] = useState(false);
	const [saving, setSaving] = useState(false);
	const blob = content.blob;
	const textLike = item ? isWorkspaceTextFile(item) : false;

	useEffect(() => {
		let cancelled = false;
		if (!blob || !textLike || blob.size > MAX_TEXT_EDITOR_BYTES) return;
		void blob.arrayBuffer().then((buffer) => {
			if (cancelled) return;
			const value = decodeWorkspaceText(buffer);
			if (value === null) {
				setTextError(true);
				return;
			}
			setDocument((current) => {
				if (current && (current.draft !== current.baseline || current.draft === value))
					return { ...current, baseline: value };
				return { draft: value, baseline: value, revision: (current?.revision ?? 0) + 1 };
			});
			setTextError(false);
		});
		return () => {
			cancelled = true;
		};
	}, [blob, textLike]);

	if (!item) {
		return (
			<div className="flex h-full items-center justify-center text-sm text-muted-foreground">
				Select a file to preview it.
			</div>
		);
	}
	if (item.kind === 'directory') {
		return (
			<div className="p-4 text-sm text-muted-foreground">
				Open the folder to browse its contents.
			</div>
		);
	}
	if (content.status === 'loading' && !document) {
		return <div className="p-4 text-sm text-muted-foreground">Loading preview…</div>;
	}
	if (content.status === 'error') {
		return (
			<div className="p-4 text-sm text-destructive">
				{content.error?.message ?? 'Could not load file'}
			</div>
		);
	}
	if (!blob && !document) return null;

	const save = async () => {
		if (!document || !dirty || !access.writable || writing.current) return;
		const saved = document.draft;
		writing.current = true;
		setSaving(true);
		try {
			await store.getState().writeFile(item.path, saved);
			setDocument((current) => current && { ...current, baseline: saved });
			await queryClient.invalidateQueries({ queryKey: notebookKeys.all });
			toast.success(`Saved ${item.name}`);
		} catch {
			// The finder store owns adapter error reporting.
		}
		writing.current = false;
		setSaving(false);
	};

	if (document && textLike && (!blob || blob.size <= MAX_TEXT_EDITOR_BYTES) && !textError) {
		return (
			<div className="flex h-full min-h-0 flex-col">
				<div className="flex items-center justify-between gap-2 p-2">
					<div className="min-w-0">
						<div className="truncate text-sm font-medium">{item.name}</div>
						<div className="text-xs text-muted-foreground">{formatFileSize(item.size)}</div>
					</div>
					<Button
						size="sm"
						variant="primary"
						isDisabled={!dirty || saving || !access.writable}
						onPress={() => void save()}
					>
						<Save className="size-3.5" />
						{saving ? 'Saving…' : 'Save'}
					</Button>
				</div>
				<CodeEditor
					key={document.revision}
					value={document.draft}
					readOnly={!access.writable}
					onChange={(draft) => setDocument((current) => current && { ...current, draft })}
					onSave={() => void save()}
				/>
			</div>
		);
	}

	if (!blob) return null;
	if (item.mimeType?.startsWith('image/') && content.url) {
		return (
			<div className="flex h-full items-center justify-center overflow-auto p-4">
				<img src={content.url} alt={item.name} className="max-h-full max-w-full object-contain" />
			</div>
		);
	}

	return (
		<div className="flex h-full flex-col items-center justify-center gap-3 p-5 text-center">
			<File className="size-10 text-muted-foreground" />
			<div>
				<div className="font-medium">{item.name}</div>
				<div className="text-sm text-muted-foreground">
					{formatFileSize(item.size)} · {item.mimeType ?? 'Binary file'}
				</div>
			</div>
			<Button onPress={() => triggerDownload(item.name, blob)}>
				<Download className="size-4" />
				Download
			</Button>
		</div>
	);
}
