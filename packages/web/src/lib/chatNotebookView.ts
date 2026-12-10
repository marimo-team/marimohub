import type { EditorView } from '@marimo-hub/notebook-bridge/protocol';

export const CHAT_NOTEBOOK_FRAME = 'marimohub-chat-notebook';

function preferenceKey(userId: string) {
	return `marimohub.chat.notebook-view.${userId}`;
}

export function chatNotebookUrl(src: string, userId?: string): string | null {
	if (!userId) return null;
	let url: URL;
	try {
		url = new URL(src, window.location.href);
	} catch {
		return null;
	}
	let preferred: string | null = null;
	try {
		preferred = localStorage.getItem(preferenceKey(userId));
	} catch {}
	url.searchParams.set('show-chrome', 'false');
	if (preferred === 'edit') url.searchParams.delete('view-as');
	else url.searchParams.set('view-as', 'present');
	return url.href;
}

export function rememberChatNotebookView(userId: string, view: EditorView) {
	try {
		localStorage.setItem(preferenceKey(userId), view);
	} catch {}
}
