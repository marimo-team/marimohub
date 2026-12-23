import { MAX_JOB_PARAMETERS } from '@marimo-hub/core/job-parameters';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { setupUser } from '@/test/render';
import { JobInputs } from './JobInputs';
import { parseJobInputs } from './jobInputValues';
import type { InputSchema, InputValues } from './jobInputValues';

const definition: InputSchema = {
	fields: {
		region: {
			type: 'choice',
			label: 'Market',
			help: 'Choose a market',
			choices: ['east', 'west'],
			required: true,
		},
		count: { type: 'number', min: 0 },
		publish: { type: 'boolean' },
		note: { type: 'string' },
	},
	unknown_keys: 'reject',
};
const defaults = { region: 'west', count: '0', publish: 'false', note: '' };

function fullMap<T>(value: T): Record<string, T> {
	return Object.fromEntries(Array.from({ length: MAX_JOB_PARAMETERS }, (_, i) => [`p${i}`, value]));
}

function Draft({ edit = false }: { edit?: boolean }) {
	const [schema, setSchema] = useState<InputSchema>(edit ? { fields: {} } : definition);
	const [values, setValues] = useState<InputValues>(edit ? {} : defaults);
	return (
		<>
			<JobInputs
				schema={schema}
				values={values}
				onChange={setValues}
				onSchemaChange={edit ? setSchema : undefined}
			/>
			<output>{JSON.stringify({ schema, values })}</output>
		</>
	);
}

describe('JobInputs', () => {
	it('navigates saved fields by keyboard and distinguishes omitted and empty values', async () => {
		const user = setupUser();
		render(<Draft />);
		await user.tab();
		const market = screen.getByRole('combobox', { name: 'Market region' });
		expect(market).toHaveFocus();
		expect(market).toHaveAccessibleDescription('Choose a market');
		expect(market).toHaveValue('west');
		await user.selectOptions(market, 'east');
		await user.tab();
		expect(screen.getByRole('textbox', { name: 'count' })).toHaveFocus();
		await user.keyboard('{End}.0');
		await user.tab();
		expect(screen.getByRole('combobox', { name: 'publish' })).toHaveValue('false');
		await user.tab();
		await user.keyboard('{Enter}');
		expect(screen.getByRole('status')).toHaveTextContent(
			'"values":{"region":"east","count":"0.0","publish":"false"}',
		);
		await user.keyboard(' ');
		expect(screen.getByRole('status')).toHaveTextContent('"note":""');
		expect(screen.queryByText('Add input')).toBeNull();
	});
	it('edits typed rules without replacing defaults and prevents duplicate keys', async () => {
		const user = setupUser();
		render(<Draft edit />);
		const key = screen.getByLabelText('Parameter key');
		await user.type(key, 'region');
		await user.click(screen.getByRole('button', { name: 'Add input' }));
		await user.type(screen.getByRole('textbox', { name: 'region' }), 'west');
		await user.click(screen.getByText('Input settings'));
		await user.selectOptions(screen.getByRole('combobox', { name: 'Type' }), 'choice');
		await user.type(screen.getByLabelText('Choices, one per line'), 'east{Enter}west');
		await user.click(screen.getByLabelText('Required'));
		await user.click(screen.getByLabelText('Reject keys without a rule'));
		expect(screen.getByRole('combobox', { name: 'region' })).toHaveValue('west');
		expect(screen.getByRole('status')).toHaveTextContent('"choices":["east","west"]');
		expect(screen.getByRole('status')).toHaveTextContent('"unknown_keys":"reject"');
		await user.type(key, 'region');
		expect(screen.getByRole('button', { name: 'Add input' })).toBeDisabled();
		await user.click(screen.getByRole('button', { name: 'Remove definition for region' }));
		expect(screen.getByRole('textbox', { name: 'region' })).toHaveValue('west');
		expect(screen.getByText(/isn’t allowed/)).toBeInTheDocument();
	});

	it.each([false, true])(
		'allows free-form values at the definition limit (editing %s)',
		async (edit) => {
			const user = setupUser();
			const fields = fullMap({ type: 'string' } as const);
			const onChange = vi.fn();
			const onSchemaChange = edit ? vi.fn() : undefined;
			const props = { onChange, onSchemaChange };
			const { rerender } = render(<JobInputs {...props} schema={{ fields }} values={{}} />);
			await user.type(screen.getByLabelText('Parameter key'), 'extra{Enter}');
			expect(onChange).toHaveBeenCalledWith({ extra: '' });
			if (onSchemaChange) expect(onSchemaChange).not.toHaveBeenCalled();
			expect(parseJobInputs({ fields }, { extra: '' })).toEqual({ extra: '' });
			rerender(
				<JobInputs schema={{ fields, unknown_keys: 'reject' }} values={{ extra: '' }} {...props} />,
			);
			expect(screen.queryByText('Add input')).toBeNull();
			expect(screen.queryByText('Add rule')).toBeNull();
			expect(screen.getByRole('button', { name: 'Omit extra' })).toBeEnabled();
		},
	);

	it('allows more rules with a full value map and frees a value slot on omission', async () => {
		const user = setupUser();
		const values = fullMap('x');
		const props = {
			schema: { fields: { optional: { type: 'string' } } } satisfies InputSchema,
			values,
			onChange: vi.fn<(values: InputValues) => void>(),
		};
		const onSchemaChange = vi.fn();
		const { rerender } = render(<JobInputs {...props} />);
		expect(screen.queryByText('Add input')).toBeNull();
		expect(screen.getByRole('textbox', { name: 'optional' })).toBeDisabled();
		expect(screen.getByRole('button', { name: 'Send empty optional' })).toBeDisabled();
		expect(screen.getByRole('textbox', { name: 'p0' })).toBeEnabled();
		rerender(<JobInputs {...props} onSchemaChange={onSchemaChange} />);
		await user.type(screen.getByLabelText('Parameter key'), 'extra{Enter}');
		expect(onSchemaChange).toHaveBeenCalledWith({
			fields: { ...props.schema.fields, extra: { type: 'string' } },
		});
		await user.click(screen.getByRole('button', { name: 'Omit p0' }));
		const [remaining] = props.onChange.mock.calls[0];
		expect(remaining).not.toHaveProperty('p0');
		rerender(<JobInputs {...props} values={remaining} />);
		expect(screen.getByRole('textbox', { name: 'optional' })).toBeEnabled();
		expect(screen.getByRole('button', { name: 'Add input' })).toBeInTheDocument();
	});
	it('uses Enter to add a key without submitting the containing dialog', async () => {
		const user = setupUser();
		const submit = vi.fn();
		render(
			<form
				onSubmit={(event) => {
					event.preventDefault();
					submit();
				}}
			>
				<Draft edit />
				<button type="submit">Save</button>
			</form>,
		);
		const key = screen.getByLabelText('Parameter key');
		await user.type(key, 'bad key{Enter}');
		expect(screen.getByRole('alert')).toHaveTextContent('Start with a letter');
		await user.clear(key);
		await user.type(key, 'constructor{Enter}');
		expect(submit).not.toHaveBeenCalled();
		expect(screen.getByRole('textbox', { name: 'constructor' })).toBeInTheDocument();
		expect(key).toHaveValue('');
	});
	it('keeps stale choices visible and removable when the saved rules have changed', async () => {
		const user = setupUser();
		const onChange = vi.fn();
		render(
			<JobInputs
				schema={definition}
				values={{ region: 'retired', old: 'value' }}
				onChange={onChange}
			/>,
		);
		const region = screen.getByRole('combobox', { name: /Market/ });
		expect(region).toHaveAttribute('aria-invalid', 'true');
		expect(region).toHaveValue('retired');
		await user.selectOptions(region, 'east');
		expect(onChange).toHaveBeenCalledWith({ region: 'east', old: 'value' });
		await user.click(screen.getByRole('button', { name: 'Omit old' }));
		expect(onChange).toHaveBeenCalledWith({ region: 'retired' });
	});
	it('identifies an overlong value by key without printing the value', () => {
		expect(() => parseJobInputs(definition, { ...defaults, note: 'x'.repeat(4097) })).toThrow(
			/^note /,
		);
	});
	it.each(['unavailable', 'unauthorized'] as const)('hides inputs when %s', (status) => {
		render(
			<JobInputs
				schema={definition}
				values={defaults}
				status={status}
				onChange={vi.fn()}
				onSchemaChange={vi.fn()}
			/>,
		);
		expect(screen.getByRole('status')).toHaveTextContent(
			status === 'unavailable' ? 'unavailable' : 'permission',
		);
		expect(screen.queryByText('Market')).toBeNull();
		expect(screen.queryByRole('button')).toBeNull();
	});
	it('uses the shared contract for drafts and replacement maps', () => {
		expect(parseJobInputs(definition, { ...defaults, count: '-0.00' })).toEqual(defaults);
		expect(() => parseJobInputs(definition, {})).toThrow('required');
		expect(() => parseJobInputs(definition, { ...defaults, extra: 'x' })).toThrow(
			'Unknown parameter',
		);
		expect(() =>
			parseJobInputs({ fields: { region: { type: 'choice', choices: ['a', 'a'] } } }, {}),
		).toThrow('unique');
	});
});
