import { createRef } from 'react';
import type { ReactNode } from 'react';
import { EditorView } from '@codemirror/view';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { deferred } from '@/test/deferred';
import { renderWithClient, setupUser } from '@/test/render';
import { WorkspaceFilePreview } from './WorkspaceFilePreview';
import type { WorkspaceFilePreviewHandle } from './WorkspaceFilePreview';

const { writeFile } = vi.hoisted(() => ({ writeFile: vi.fn() }));

vi.mock('@marimo-team/react-finder', () => {
	const bytes = new TextEncoder().encode('initial');
	const preview = {
		item: { path: 'file.txt', name: 'file.txt', kind: 'file', size: bytes.length },
		content: {
			status: 'success',
			blob: { size: bytes.length, arrayBuffer: async () => bytes.buffer },
		},
	};
	return {
		Finder: {
			Preview: ({ children }: { children: (value: typeof preview) => ReactNode }) =>
				children(preview),
		},
		useFinderStore: () => ({ getState: () => ({ writeFile }) }),
		formatFileSize: String,
	};
});

beforeEach(() => {
	writeFile.mockReset();
	Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
	return () => {
		delete (Range.prototype as Partial<Range>).getClientRects;
	};
});

async function openEditor() {
	const previewRef = createRef<WorkspaceFilePreviewHandle>();
	const user = setupUser();
	renderWithClient(
		<WorkspaceFilePreview
			path="file.txt"
			access={{ writable: true, read_only_reason: null, protected_paths: [] }}
			ref={previewRef}
		/>,
		{ toaster: false },
	);
	const editor = EditorView.findFromDOM(await screen.findByRole('textbox'))!;
	const append = (text: string) =>
		act(() => editor.dispatch({ changes: { from: editor.state.doc.length, insert: text } }));
	return { append, editor, previewRef, user };
}

it('keeps the discard prompt active for edits typed during an in-flight save', async () => {
	const saved = deferred<void>();
	writeFile.mockReturnValue(saved.promise);
	const { append, user, previewRef } = await openEditor();
	append(' A');
	await user.click(screen.getByRole('button', { name: 'Save' }));
	expect(writeFile).toHaveBeenCalledWith('file.txt', 'initial A');
	append(' B');
	expect(previewRef.current?.dirty).toBe(true);
	await act(async () => saved.resolve());

	await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
	expect(previewRef.current?.dirty).toBe(true);
});

it('prevents the save shortcut from starting an overlapping write for the same file', async () => {
	const saved = deferred<void>();
	writeFile.mockReturnValue(saved.promise);
	const { append, editor, user } = await openEditor();
	append(' A');
	await user.click(screen.getByRole('button', { name: 'Save' }));
	append(' B');
	fireEvent.keyDown(editor.contentDOM, { key: 's', ctrlKey: true });
	const writesWhileSaving = writeFile.mock.calls.length;
	await act(async () => saved.resolve());
	expect(writesWhileSaving).toBe(1);
});
