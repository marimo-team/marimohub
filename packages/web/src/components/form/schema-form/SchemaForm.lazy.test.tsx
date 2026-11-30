import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { SchemaForm } from './SchemaForm';

const loader = vi.hoisted(() => {
	let reject!: (error: Error) => void;
	const pending = new Promise<never>((_, rejectPromise) => {
		reject = rejectPromise;
	});
	return { load: vi.fn(() => pending), reject };
});

vi.mock('./ConfigurationEditor', () => loader.load());

it('loads only for code fields and preserves edits when the chunk fails', async () => {
	const plain = render(
		<SchemaForm
			schema={{ type: 'object', properties: { name: { type: 'string' } } }}
			hints={{}}
			value={{ name: '' }}
			onChange={() => {}}
		/>,
	);
	expect(loader.load).not.toHaveBeenCalled();
	plain.unmount();

	function Form() {
		const [value, setValue] = useState({ settings: '{}' });
		return (
			<SchemaForm
				schema={{ type: 'object', properties: { settings: { type: 'string' } } }}
				hints={{ settings: { code_language: 'json' } }}
				value={value}
				onChange={(next) => setValue(next as typeof value)}
			/>
		);
	}
	render(<Form />);
	fireEvent.change(screen.getByRole('textbox', { name: 'Settings' }), {
		target: { value: '{"draft":true}' },
	});
	await act(async () => loader.reject(new Error('Chunk unavailable')));
	expect(loader.load).toHaveBeenCalledTimes(1);
	expect(await screen.findByText(/code editor could not load/)).toBeInTheDocument();
	expect(screen.getByRole('textbox', { name: 'Settings' })).toHaveValue('{"draft":true}');
	fireEvent.change(screen.getByRole('textbox', { name: 'Settings' }), { target: { value: '{}' } });
	expect(screen.getByRole('textbox', { name: 'Settings' })).toHaveValue('{}');
});
