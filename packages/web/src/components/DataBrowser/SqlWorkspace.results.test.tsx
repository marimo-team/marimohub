import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { setupUser } from '@/test/render';
import { QueryExecutionResults } from './SqlWorkspace';
import type { QueryExecution } from './SqlWorkspace';

const executions: QueryExecution[] = [
	{
		id: 0,
		sql: 'SELECT 1 AS first_value',
		result: {
			columns: ['first_value'],
			rows: [[1]],
			truncated: false,
			execution_ms: 2,
		},
	},
	{
		id: 1,
		sql: 'SELECT 2 AS second_value',
		result: {
			columns: ['second_value'],
			rows: [[2], [3]],
			truncated: true,
			execution_ms: 4,
		},
	},
];

function ResultsHarness() {
	const [activeIndex, setActiveIndex] = useState(0);
	return (
		<QueryExecutionResults
			executions={executions}
			activeIndex={activeIndex}
			onSelect={setActiveIndex}
		/>
	);
}

describe('QueryExecutionResults', () => {
	it('distinguishes SQL NULL from the literal string "null" in the result grid', () => {
		render(
			<QueryExecutionResults
				executions={[
					{
						id: 0,
						sql: "SELECT NULL AS missing, 'null' AS label",
						result: {
							columns: ['missing', 'label'],
							rows: [[null, 'null']],
							truncated: false,
							execution_ms: 1,
						},
					},
				]}
				activeIndex={0}
				onSelect={() => {}}
			/>,
		);
		const [missing, label] = screen.getAllByTitle('Copy cell');
		expect(label).toHaveTextContent('null');
		expect([label.textContent, label.className]).not.toEqual([
			missing.textContent,
			missing.className,
		]);
	});

	it('renders bigint SQL results using the preview formatter', () => {
		render(
			<QueryExecutionResults
				executions={[
					{
						id: 0,
						sql: 'SELECT value',
						result: {
							columns: ['value'],
							rows: [[123n], [123n]],
							truncated: false,
							execution_ms: 1,
						},
					},
				]}
				activeIndex={0}
				onSelect={() => {}}
			/>,
		);
		expect(screen.getAllByText('123')).toHaveLength(2);
		expect(screen.queryByText('[unserializable]')).not.toBeInTheDocument();
	});

	it('preserves every statement result and switches the displayed table', async () => {
		const user = setupUser();
		render(<ResultsHarness />);
		expect(screen.getByText('1 row')).toBeInTheDocument();

		const firstTab = screen.getByRole('tab', { name: 'Statement 1, 1 row' });
		const secondTab = screen.getByRole('tab', { name: 'Statement 2, 2 rows' });
		expect(firstTab).toHaveAttribute('aria-selected', 'true');
		expect(screen.getByRole('columnheader', { name: 'first_value' })).toBeInTheDocument();
		expect(screen.queryByRole('columnheader', { name: 'second_value' })).not.toBeInTheDocument();

		await user.click(secondTab);

		expect(secondTab).toHaveAttribute('aria-selected', 'true');
		expect(screen.getByRole('columnheader', { name: 'second_value' })).toBeInTheDocument();
		expect(screen.getByText('Result truncated')).toBeInTheDocument();
	});

	it('supports keyboard navigation between statement results', async () => {
		const user = setupUser();
		render(<ResultsHarness />);

		const firstTab = screen.getByRole('tab', { name: 'Statement 1, 1 row' });
		firstTab.focus();
		await user.keyboard('{ArrowRight}');

		const secondTab = screen.getByRole('tab', { name: 'Statement 2, 2 rows' });
		expect(secondTab).toHaveFocus();
		expect(secondTab).toHaveAttribute('aria-selected', 'true');
	});
});
