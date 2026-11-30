import { useRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { FormErrorSummary } from './FormErrorSummary';

it('opens nested advanced sections and focuses the actual editor', () => {
	function Form() {
		const form = useRef<HTMLFormElement>(null);
		return (
			<form ref={form}>
				<FormErrorSummary form={form} errors={{ 'settings.json': 'Invalid JSON' }} />
				<details data-testid="outer">
					<summary>Advanced</summary>
					<details data-testid="inner">
						<summary>More</summary>
						<div data-schema-field="settings.json">
							<button type="button">Editor label</button>
							<textarea aria-label="Configuration" defaultValue="{" />
						</div>
					</details>
				</details>
			</form>
		);
	}
	render(<Form />);
	fireEvent.click(screen.getByRole('button', { name: 'settings.json: Invalid JSON' }));
	expect(screen.getByTestId('outer')).toHaveAttribute('open');
	expect(screen.getByTestId('inner')).toHaveAttribute('open');
	expect(screen.getByRole('textbox')).toHaveFocus();
});

it('falls back to the nearest parent field for record errors', () => {
	function Form() {
		const form = useRef<HTMLFormElement>(null);
		return (
			<form ref={form}>
				<FormErrorSummary form={form} errors={{ 'vars.invalid-key': 'Invalid name' }} />
				<div data-schema-field="vars">
					<input aria-label="Key" />
				</div>
			</form>
		);
	}
	render(<Form />);
	fireEvent.click(screen.getByRole('button', { name: /Invalid name/ }));
	expect(screen.getByRole('textbox')).toHaveFocus();
});
