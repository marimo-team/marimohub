import { fireEvent } from '@testing-library/react';

export function replaceTagInput(input: HTMLElement, text: string) {
	const range = document.createRange();
	range.selectNodeContents(input);
	window.getSelection()!.removeAllRanges();
	window.getSelection()!.addRange(range);
	// TokenField edits through beforeinput, which userEvent does not dispatch in jsdom.
	fireEvent(
		input,
		new InputEvent('beforeinput', {
			bubbles: true,
			cancelable: true,
			inputType: 'insertText',
			data: text,
		}),
	);
}
