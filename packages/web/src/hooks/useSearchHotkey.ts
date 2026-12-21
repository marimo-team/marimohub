import { useEffect } from 'react';
import type { RefObject } from 'react';

/**
 * Press `/` anywhere on the page to jump to a search box (GitHub-style). No-op
 * while the user is already typing in a field, and ignores the key when a
 * modifier is held so it never hijacks browser/OS shortcuts.
 */
export function useSearchHotkey(
	ref: RefObject<HTMLInputElement | null>,
	onActivate?: () => void,
): void {
	useEffect(() => {
		function onKeyDown(event: KeyboardEvent) {
			if (
				(!ref.current && !onActivate) ||
				event.defaultPrevented ||
				event.isComposing ||
				event.repeat ||
				event.key !== '/' ||
				event.metaKey ||
				event.ctrlKey ||
				event.altKey
			)
				return;

			const active = document.activeElement;
			const dialog = active?.closest('[role="dialog"]');
			if (dialog && !dialog.contains(ref.current)) return;
			const tag = active?.tagName;
			const isTyping =
				tag === 'INPUT' ||
				tag === 'TEXTAREA' ||
				tag === 'SELECT' ||
				(active instanceof HTMLElement && active.isContentEditable);
			if (isTyping) return;

			event.preventDefault();
			onActivate?.();
			ref.current?.focus();
		}

		document.addEventListener('keydown', onKeyDown);
		return () => document.removeEventListener('keydown', onKeyDown);
	}, [ref, onActivate]);
}
