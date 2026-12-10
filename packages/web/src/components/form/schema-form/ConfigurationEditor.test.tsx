import { undo } from '@codemirror/commands';
import { installMatchMedia, setupUser } from '@/test/render';
import { StrictMode, useState } from 'react';
import { EditorView } from '@codemirror/view';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ConfigurationEditor from './ConfigurationEditor';

describe('ConfigurationEditor', () => {
	it('formats valid JSON, preserves unknown fields, and accepts external changes', async () => {
		const { rerender, unmount } = render(
			<ConfigurationEditor
				label="Settings"
				value='{"future":true}'
				onChange={() => {}}
				language="json"
				schema="claude-settings"
			/>,
		);
		expect(screen.getByRole('textbox', { name: 'Settings' })).toHaveTextContent('"future"');
		expect(screen.getByText(/unknown field "future"/)).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Format JSON' })).toBeEnabled();
		rerender(
			<ConfigurationEditor label="Settings" value="{" onChange={() => {}} language="json" />,
		);
		await waitFor(() =>
			expect(screen.getByRole('textbox')).toHaveAttribute('aria-invalid', 'true'),
		);
		expect(screen.getByRole('button', { name: 'Format JSON' })).toBeDisabled();
		unmount();
		expect(document.querySelector('.cm-editor')).toBeNull();
	});

	it('writes formatted text back to the controlled value', () => {
		function Form() {
			const [value, setValue] = useState('{"model":"test"}');
			return (
				<>
					<ConfigurationEditor label="Settings" value={value} onChange={setValue} language="json" />
					<output data-testid="value">{value}</output>
				</>
			);
		}
		render(<Form />);
		fireEvent.click(screen.getByRole('button', { name: 'Format JSON' }));
		expect(screen.getByTestId('value').textContent).toBe('{\n  "model": "test"\n}');
	});

	it('supports TOML and reports syntax errors', () => {
		render(
			<ConfigurationEditor label="Settings" value="port = " onChange={() => {}} language="toml" />,
		);
		expect(screen.getByRole('textbox', { name: 'Settings' })).toBeInTheDocument();
		expect(screen.getByRole('alert')).toHaveTextContent('Invalid TOML');
		expect(screen.queryByRole('button', { name: 'Format JSON' })).not.toBeInTheDocument();
	});
});

describe('editor lifecycle edge cases', () => {
	it('reports rapid edits back to the original value before React renders', () => {
		const onChange = vi.fn();
		render(
			<StrictMode>
				<ConfigurationEditor label="Settings" value="{}" onChange={onChange} language="json" />
			</StrictMode>,
		);
		const view = EditorView.findFromDOM(screen.getByRole('textbox'))!;
		act(() => {
			view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '{"x":1}' } });
			view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '{}' } });
		});
		expect(onChange.mock.calls).toEqual([['{"x":1}'], ['{}']]);
		expect(document.querySelectorAll('.cm-editor')).toHaveLength(1);
	});

	it('uses the latest callback and does not echo external changes', () => {
		const first = vi.fn();
		const second = vi.fn();
		const { rerender } = render(
			<ConfigurationEditor label="Settings" value="{}" onChange={first} language="json" />,
		);
		rerender(
			<ConfigurationEditor
				label="Settings"
				value='{"new":true}'
				onChange={second}
				language="json"
			/>,
		);
		expect(first).not.toHaveBeenCalled();
		expect(second).not.toHaveBeenCalled();
		const view = EditorView.findFromDOM(screen.getByRole('textbox'))!;
		act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '{}' } }));
		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledWith('{}');
	});

	it('preserves invalid state when changing language and clears it after correction', () => {
		const { rerender } = render(
			<ConfigurationEditor
				label="Settings"
				value="{"
				onChange={() => {}}
				language="json"
				error="Server rejected configuration"
			/>,
		);
		rerender(
			<ConfigurationEditor
				label="Settings"
				value="{"
				onChange={() => {}}
				language="toml"
				error="Server rejected configuration"
			/>,
		);
		expect(screen.getByRole('textbox')).toHaveAttribute('aria-invalid', 'true');
		rerender(<ConfigurationEditor label="Settings" value="" onChange={() => {}} language="json" />);
		expect(screen.getByRole('textbox')).toHaveAttribute('aria-invalid', 'false');
		expect(screen.queryByRole('alert')).not.toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Format JSON' })).toBeDisabled();
	});
});

describe('configuration examples', () => {
	beforeEach(() => installMatchMedia(false));
	function Form({ initial = '' }: { initial?: string }) {
		const [value, setValue] = useState(initial);
		return (
			<>
				<ConfigurationEditor
					label="Settings"
					value={value}
					onChange={setValue}
					language="json"
					schema="claude-settings"
				/>
				<output data-testid="value">{value}</output>
			</>
		);
	}
	it('inserts an example into an empty field', async () => {
		const user = setupUser();
		render(<Form />);
		expect(screen.getByRole('button', { name: 'Insert example' })).toBeDisabled();
		await user.selectOptions(
			screen.getByRole('combobox', { name: 'Example for Settings' }),
			'English responses',
		);
		await user.click(screen.getByRole('button', { name: 'Insert example' }));
		expect(JSON.parse(screen.getByTestId('value').textContent)).toEqual({ language: 'english' });
		expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
	});
	it('requires confirmation to replace existing content and supports undo', async () => {
		const user = setupUser();
		const original = '{"future":true}';
		render(<Form initial={original} />);
		await user.selectOptions(screen.getByRole('combobox'), 'English responses');
		await user.click(screen.getByRole('button', { name: 'Insert example' }));
		await user.click(screen.getByRole('button', { name: 'Cancel' }));
		expect(screen.getByTestId('value').textContent).toBe(original);
		await user.click(screen.getByRole('button', { name: 'Insert example' }));
		await user.click(screen.getByRole('button', { name: 'Replace with example' }));
		expect(JSON.parse(screen.getByTestId('value').textContent)).toEqual({ language: 'english' });
		const view = EditorView.findFromDOM(screen.getByRole('textbox'))!;
		act(() => {
			undo(view);
		});
		expect(screen.getByTestId('value').textContent).toBe(original);
	});
});
