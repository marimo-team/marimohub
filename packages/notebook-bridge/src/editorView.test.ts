import { expect, it, vi } from 'vitest';
import { setEditorView } from './editorView';

it.each(['Control-.', 'COMMAND+.', 'Mod-.', 'Cmd+.', '.-ctrl', 'Control', 'Ctrl-Mod-.'])(
	'declines to dispatch when another action matches Ctrl+. via %s',
	async (binding) => {
		const dispatchEvent = vi.fn();
		const win = {
			document: { querySelector: () => ({ querySelector: () => null }), dispatchEvent },
			__MARIMO_MOUNT_CONFIG__: {
				mode: 'edit',
				configOverrides: { keymap: { overrides: { 'global.save': 'Mod-s' } } },
				config: { keymap: { overrides: { 'global.interrupt': binding } } },
			},
		};
		await expect(setEditorView(win as unknown as Window, 'edit')).resolves.toBe(false);
		expect(dispatchEvent).not.toHaveBeenCalled();
	},
);
