import type { EditorView } from './protocol';

interface MarimoMount {
	mode?: string;
	config?: { keymap?: { overrides?: Record<string, string> } };
	configOverrides?: MarimoMount['config'];
}

function mount(win: Window) {
	return (win as Window & { __MARIMO_MOUNT_CONFIG__?: MarimoMount }).__MARIMO_MOUNT_CONFIG__;
}

export function supportsEditorView(win: Window): boolean {
	if (new URLSearchParams(win.location.search).get('show-chrome') !== 'false') return false;
	const version = win.document?.querySelector('marimo-version')?.getAttribute('data-version');
	const minor = /^0\.(\d+)\./.exec(version ?? '');
	return !!minor && Number(minor[1]) >= 26;
}

export function editorView(win: Window): EditorView | undefined {
	const root = win.document.querySelector('#App[data-connection-state="OPEN"]');
	if (!root || mount(win)?.mode !== 'edit') return undefined;
	const tray = root.querySelector('[data-testid="cell-tray"]');
	return tray && !tray.hasAttribute('hidden') ? 'edit' : 'present';
}

function matchesToggleShortcut(binding: string): boolean {
	const keys = binding.toLowerCase().split(binding.includes('+') ? '+' : '-');
	const isControl = (key: string) => ['ctrl', 'control', 'mod', 'command', 'cmd'].includes(key);
	return keys.some(isControl) && keys.every((key) => key === '.' || isControl(key));
}

export async function setEditorView(win: Window, view: EditorView): Promise<boolean> {
	const current = editorView(win);
	if (!current) return false;
	if (current === view) return true;
	// Chrome-less editors retain marimo's Toggle app view shortcut. Avoid dispatching
	// a shortcut that the user's keymap might have assigned to another action.
	const config = mount(win);
	const bindings = {
		...config?.config?.keymap?.overrides,
		...config?.configOverrides?.keymap?.overrides,
	};
	if (bindings['global.hideCode'] || Object.values(bindings).some(matchesToggleShortcut))
		return false;
	const handled = !win.document.dispatchEvent(
		new KeyboardEvent('keydown', {
			key: '.',
			code: 'Period',
			ctrlKey: true,
			bubbles: true,
			cancelable: true,
		}),
	);
	if (!handled) return false;
	// Another listener can consume the shortcut without changing marimo's view.
	await new Promise<void>((resolve) => {
		win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve()));
	});
	return editorView(win) === view;
}
