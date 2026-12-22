import type { IntegrationNotebookInfo } from '@/lib/integrationNotebook';

export interface SeededNotebook extends IntegrationNotebookInfo {
	title: string;
	heading: string;
}

export function seededNotebookCode({
	heading,
	snippet,
	requirements,
	exportName,
}: SeededNotebook): string {
	const cellBody = snippet
		.split('\n')
		.map((line) => (line === '' ? '' : `    ${line}`))
		.join('\n');
	return [
		...(requirements?.length
			? ['# /// script', `# dependencies = ${JSON.stringify(requirements)}`, '# ///', '']
			: []),
		'import marimo',
		'',
		'app = marimo.App(width="medium", sql_output="native")',
		'',
		'',
		'with app.setup:',
		'    import marimo as mo',
		'',
		'',
		'@app.cell(hide_code=True)',
		'def _():',
		`    mo.md(${JSON.stringify(`# ${heading}`)})`,
		'    return',
		'',
		'',
		'@app.cell',
		'def _():',
		cellBody,
		exportName ? `    return (${exportName},)` : '    return',
		'',
		'',
		'if __name__ == "__main__":',
		'    app.run()',
		'',
	].join('\n');
}
