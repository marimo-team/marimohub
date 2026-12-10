import type { Node } from 'typescript';
import { expect, it } from 'vitest';
import { classifyMetadataKey } from '../src/storage/metadataKeys';

it('classifies literal key families declared outside the shared path builders', async () => {
	const { readFile, readdir } = await import('node:fs/promises');
	const ts = await import('typescript');
	const core = new URL('../src/', import.meta.url);
	const roots = [
		core,
		new URL('../../api/src/', import.meta.url),
		new URL('../../../apps/server/src/', import.meta.url),
	];
	const keys = new Set<string>();
	for (const root of roots) {
		const files = await readdir(root, { recursive: true });
		for (const file of files) {
			if (
				!file.endsWith('.ts') ||
				file.endsWith('.test.ts') ||
				(root === core &&
					(file.startsWith('testing/') || file.startsWith('specs/') || file.startsWith('storage/')))
			)
				continue;
			const text = await readFile(new URL(file, root), 'utf8');
			if (!text.includes('_system/') && !text.includes('projects/')) continue;
			const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
			function visit(node: Node): void {
				let key: string | undefined;
				if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) key = node.text;
				else if (ts.isTemplateExpression(node))
					key =
						node.head.text +
						node.templateSpans.map((span) => `fixture${span.literal.text}`).join('');
				if (key && /^(?:_system|projects)\//.test(key) && /(?:\.json|\.lock)$/.test(key))
					keys.add(key);
				ts.forEachChild(node, visit);
			}
			visit(source);
		}
	}
	// cron.ts interpolates a closed set of task names; metadataKeys.test.ts covers each retention lock.
	keys.delete('_system/retention-fixture-lock.json');
	expect(keys).toContain('_system/dev/local-notebook-seed.json');
	expect(keys.size).toBeGreaterThan(20);
	for (const key of keys) expect(() => classifyMetadataKey(key), key).not.toThrow();
});
