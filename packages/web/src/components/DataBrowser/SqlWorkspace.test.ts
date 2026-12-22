import { describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import {
	allSqlStatements,
	applySqlTarget,
	completionSchemaSummary,
	csvCell,
	defaultSql,
	selectedOrCurrentStatement,
	sqlDialectSettings,
	sqlTargetAtState,
} from './sqlWorkspaceUtils';

describe('SQL dialect selection', () => {
	it('selects PostgreSQL parsing, formatting, and starter text', () => {
		expect(sqlDialectSettings('postgresql')).toEqual({
			parserDatabase: 'PostgreSQL',
			formatterLanguage: 'postgresql',
			name: 'PostgreSQL',
		});
		expect(defaultSql('postgresql')).toContain('write a PostgreSQL query');
	});

	it('keeps the existing DuckDB settings', () => {
		expect(sqlDialectSettings('duckdb')).toMatchObject({
			parserDatabase: 'DuckDB',
			formatterLanguage: 'duckdb',
		});
		expect(defaultSql('duckdb')).toContain('write a DuckDB query');
	});
});

describe('SQL statement selection', () => {
	it('prefers a non-empty selection', () => {
		const state = EditorState.create({
			doc: 'SELECT 1; SELECT 2;',
			selection: EditorSelection.range(10, 18),
		});
		expect(selectedOrCurrentStatement(state)).toBe('SELECT 2');
	});

	it('uses the statement around the cursor', () => {
		const state = EditorState.create({
			doc: 'SELECT 1;\nSELECT 2;\nSELECT 3;',
			selection: EditorSelection.cursor(15),
		});
		expect(selectedOrCurrentStatement(state)).toBe('SELECT 2');
	});

	it('falls back to the full document when there is no separator', () => {
		const state = EditorState.create({ doc: '  SELECT 42  ' });
		expect(selectedOrCurrentStatement(state)).toBe('SELECT 42');
	});

	it.each([
		["SELECT 'a;b';\nSELECT 2;", 8, "SELECT 'a;b'"],
		['SELECT 1 /* ; */;\nSELECT 2;', 13, 'SELECT 1 /* ; */'],
		['SELECT 1 -- ;\n;\nSELECT 2;', 12, 'SELECT 1 -- ;'],
		['SELECT $$a;b$$;\nSELECT 2;', 10, 'SELECT $$a;b$$'],
	])('ignores semicolons in literals and comments', (doc, cursor, expected) => {
		const state = EditorState.create({ doc, selection: EditorSelection.cursor(cursor) });
		expect(selectedOrCurrentStatement(state)).toBe(expected);
	});

	it('uses the last statement from trailing whitespace', () => {
		const doc = 'SELECT 1;\nSELECT 2;\n\n  ';
		const state = EditorState.create({ doc, selection: EditorSelection.cursor(doc.length) });
		expect(selectedOrCurrentStatement(state)).toBe('SELECT 2');
	});

	it('splits Run All input without splitting literals or comments', () => {
		expect(allSqlStatements("SELECT 'a;b'; -- separator ;\nSELECT 2;\n-- tail only")).toEqual([
			"SELECT 'a;b';",
			'-- separator ;\nSELECT 2;',
		]);
	});

	it('does not split PostgreSQL escape strings at escaped quotes or semicolons', () => {
		const sql = String.raw`SELECT E'it\'s;a';
SELECT 2;`;
		expect(allSqlStatements(sql)).toEqual([String.raw`SELECT E'it\'s;a';`, 'SELECT 2;']);
	});

	it('does not treat dollar-tag-shaped identifier suffixes as quoted strings', () => {
		expect(allSqlStatements('SELECT column$tag$; SELECT 2;')).toEqual([
			'SELECT column$tag$;',
			'SELECT 2;',
		]);
	});

	it('keeps Run and Run all aligned with PostgreSQL for Unicode identifiers containing dollar signs', () => {
		const doc = 'SELECT 1 AS café$tag$; SELECT 2;';
		const state = EditorState.create({ doc, selection: EditorSelection.cursor(doc.length) });
		expect.soft(selectedOrCurrentStatement(state)).toBe('SELECT 2');
		expect(allSqlStatements(doc)).toEqual(['SELECT 1 AS café$tag$;', 'SELECT 2;']);
	});

	it('replaces only the selected SQL and rejects a stale AI target', () => {
		const document = 'SELECT 1;\nSELECT old_value;\nSELECT 3;';
		const from = document.indexOf('old_value');
		const state = EditorState.create({
			doc: document,
			selection: EditorSelection.range(from, from + 'old_value'.length),
		});
		const target = sqlTargetAtState(state);
		expect(applySqlTarget(document, target, 'new_value')).toBe(
			'SELECT 1;\nSELECT new_value;\nSELECT 3;',
		);
		expect(applySqlTarget(`${document}\n-- edited`, target, 'new_value')).toBeUndefined();
	});
});

describe('CSV serialization', () => {
	it.each([
		['=1+1', "'=1+1"],
		[' +cmd', "' +cmd"],
		['\t@import', "'\t@import"],
		['-42', "'-42"],
		[-42, '-42'],
		[0n, '0'],
		[123n, '123'],
		[-42n, '-42'],
		[9223372036854775809n, '9223372036854775809'],
		[-9223372036854775809n, '-9223372036854775809'],
		['normal', 'normal'],
		['a,b', '"a,b"'],
		['say "hi"', '"say ""hi"""'],
		['=SUM(1,2)\n', '"\'=SUM(1,2)\n"'],
	])('serializes %s safely', (value, expected) => {
		expect(csvCell(value)).toBe(expected);
	});

	it('exports a placeholder when a cell cannot be serialized', () => {
		const cyclic: unknown[] = [];
		cyclic.push(cyclic);
		const throwing = {
			toJSON() {
				throw new Error('Cannot serialize');
			},
		};
		expect([cyclic, throwing, { value: 123n }].map(csvCell)).toEqual([
			'[unserializable]',
			'[unserializable]',
			'[unserializable]',
		]);
	});
});

describe('completionSchemaSummary', () => {
	it('reports an exact total when discovery completed', () => {
		expect(
			completionSchemaSummary({
				tables: 12,
				discovered_tables: 12,
				columns: 40,
				discovery_complete: true,
			}),
		).toMatch(/^Loaded 12 of 12 tables \(40 columns\) for autocomplete\./);
	});

	it('marks the total as a lower bound when discovery was cut short', () => {
		expect(
			completionSchemaSummary({
				tables: 5,
				discovered_tables: 12,
				columns: 40,
				discovery_complete: false,
			}),
		).toMatch(/^Loaded 5 of 12\+ tables/);
	});

	it('uses singular nouns for a fully discovered single table', () => {
		expect(
			completionSchemaSummary({
				tables: 1,
				discovered_tables: 1,
				columns: 1,
				discovery_complete: true,
			}),
		).toMatch(/^Loaded 1 of 1 table \(1 column\)/);
	});
});
