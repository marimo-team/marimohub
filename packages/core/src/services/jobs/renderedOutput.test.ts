import { describe, expect, it } from 'vitest';
import { renderedRunHtml } from './renderedOutput';

const moduleTag = '<script type="module" src="https://assets.example/assets/index.js"></script>';
const notebook = {
	version: '1',
	cells: [{ id: 'one', code: 'private-source', code_hash: 'private-hash' }],
};
const result = {
	id: 'one',
	code_hash: 'private-hash',
	outputs: [{ type: 'data', data: { 'text/plain': 'visible' } }],
};
function page(cells: unknown[], source = notebook) {
	const config = { version: '0.26.0', notebook: source, session: { version: '1', cells } };
	return `${moduleTag}
<script>Object.defineProperty(window, "__MARIMO_MOUNT_CONFIG__", {
	value: Object.freeze(${JSON.stringify(config).replaceAll('<', '\\u003c')}),
	writable: false,
});</script>`;
}

describe('rendered run exports', () => {
	it.each(['0.26.0.post1', '0.26.0rc1', '0.26.0.dev3', '0.26.0-beta.1'])(
		'renders release %s for stored and live output',
		(version) => {
			const html = page([result]).replace('0.26.0', version);
			const stored = renderedRunHtml(html);
			expect(stored).toContain('visible');
			expect(stored).toContain(`data-version="${version}"`);
			const live = renderedRunHtml(html, { url: 'https://hub.example', token: 'test' });
			expect(live).toContain(`data-version="${version}"`);
			expect(live).not.toContain('private');
		},
	);

	it('keeps chart media and dimensions without diagnostics or unrelated metadata', () => {
		const mime = 'application/vnd.marimo+mimebundle';
		const bundle = JSON.stringify({
			'image/png': 'data:image/png;base64,chart',
			'text/plain': 'chart label',
			'application/vnd.marimo+error': 'private-error',
			[mime]: JSON.stringify({ 'text/html': 'private-nested' }),
			__metadata__: {
				'image/png': { width: 508, height: 208, code: 'private-source' },
				'image/jpeg': { width: 1234, height: 5678 },
				other: 'private-meta',
			},
		});
		const outputs = [{ type: 'data', data: { [mime]: bundle }, code: 'private-code' }];
		const rendered = renderedRunHtml(page([{ ...result, outputs }]));
		expect(rendered).toContain(mime);
		expect(rendered).toContain('data:image/png;base64,chart');
		expect(rendered).toContain('chart label');
		expect(rendered).toContain('508');
		expect(rendered).toContain('208');
		expect(rendered).not.toContain('image/jpeg');
		expect(rendered).not.toContain('private');
	});

	it('keeps supported display entries when a sibling or image size is invalid', () => {
		const data = {
			'application/vnd.marimo+mimebundle': JSON.stringify({
				'image/png': 'chart',
				__metadata__: { 'image/png': { width: -1, height: 'private-height' } },
			}),
			'application/vnd.marimo+error': 'private-error',
			'text/plain': 'visible caption',
		};
		const html = renderedRunHtml(page([{ ...result, outputs: [{ type: 'data', data }] }]));
		expect(html).toContain('chart');
		expect(html).toContain('visible caption');
		expect(html).not.toContain('__metadata__');
		expect(html).not.toContain('private');
	});

	it.each([
		'broken-private',
		'null',
		'[]',
		'{}',
		'{"image/png":{"code":"private"}}',
		'{"application/vnd.marimo+traceback":"private"}',
	])('isolates invalid or empty bundles (%s)', (bundle) => {
		const outputs = [
			{ type: 'data', data: { 'application/vnd.marimo+mimebundle': bundle } },
			...result.outputs,
		];
		const rendered = renderedRunHtml(page([{ ...result, outputs }]));
		expect(rendered).toContain('visible');
		expect(rendered).toContain('Output unavailable');
		expect(rendered).not.toContain('private');
	});

	it('omits orphaned and stale session output without losing current results', () => {
		const old = { ...result, outputs: [{ type: 'data', data: { 'text/plain': 'private-stale' } }] };
		const source = {
			...notebook,
			cells: [...notebook.cells, { id: 'two', code: 'private-next', code_hash: 'other' }],
		};
		const rendered = renderedRunHtml(
			page([result, { ...old, id: 'two' }, { ...old, id: 'deleted' }], source),
		);
		expect(rendered).toContain('visible');
		expect(rendered).not.toContain('private');
		expect(rendered).not.toContain('deleted');
	});

	it('keeps valid media alongside failed cells and malformed output', () => {
		const rendered = renderedRunHtml(
			page([
				{
					...result,
					console: [{ text: 'private-console' }],
					outputs: [
						...result.outputs,
						{ type: 'error', traceback: ['private-error'] },
						{ type: 'data', data: { 'application/vnd.marimo+traceback': 'private-trace' } },
						{ type: 'data', data: { 'text/html': { code: 'private-field' } } },
						{
							type: 'data',
							data: { 'text/html': '</script><b>visible html</b>' },
							code: 'private-code',
						},
						{ type: 'data', data: { 'application/json': { total: 42 } } },
						null,
					],
				},
			]),
		);
		expect(rendered).toContain('visible html');
		expect(rendered).toContain('"total":42');
		expect(rendered).not.toContain('</script><b>');
		expect(rendered).not.toContain('private');
	});

	it.each([
		['incomplete release', page([result]).replace('0.26.0', '0.26')],
		['invalid release suffix', page([result]).replace('0.26.0', '0.26.0..')],
		['missing renderer', page([result]).replace(moduleTag, '')],
		['invalid JSON', page([result]).replace('"version"', 'version')],
		['unknown schema', page([result]).replace('"version":"1"', '"version":"2"')],
		['multiple mounts', page([result]) + page([result])],
		['duplicate cell ids', page([result, result])],
		[
			'inline module',
			page([result]).replace(
				'https://assets.example/assets/index.js',
				'data:text/javascript,private',
			),
		],
	])('withholds an ambiguous or unsupported export with %s', (_, html) => {
		expect(renderedRunHtml(html)).toBeNull();
	});
});
