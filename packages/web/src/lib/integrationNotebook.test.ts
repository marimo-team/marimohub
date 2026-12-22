import { describe, expect, it } from 'vitest';
import type { IntegrationEntry, IntegrationKind } from '@/types';
import { integrationNotebookInfo, supportsIntegrationDataPage } from './integrationNotebook';

const entry = {
	id: 'intg_spark',
	kind: 'pyspark',
	name: 'analytics-prod',
	enabled: true,
	current_version: 1,
	created_by: 'u_1',
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z',
	scope: 'project',
} satisfies IntegrationEntry;

const kind = {
	kind: 'pyspark',
	title: 'PySpark (Spark Connect)',
	description: 'Remote PySpark DataFrame sessions over Spark Connect.',
	category: 'engine',
	brand: { icon: 'apachespark', color: '#E25A1C' },
	schema_version: 1,
	json_schema: { type: 'object' },
	ui_hints: {},
	supports_test: false,
	supports_browse: false,
	browse_surfaces: [],
	secret_sources: { inline: false, references: [] },
	requirements: ['pyspark[connect]>=4.2'],
} satisfies IntegrationKind;

describe('integrationNotebookInfo', () => {
	it('builds a PySpark session from the rendered instance descriptor', () => {
		const info = integrationNotebookInfo(entry, kind);

		expect(info?.snippet).toContain('.joinpath("pyspark", "analytics-prod.json")');
		expect(info?.snippet).toContain('SparkSession.builder.remote');
		expect(info?.snippet).toContain('descriptor["spark_config"]');
		expect(info?.snippet).toContain('builder.appName(app_name)');
	});

	it.each(['iceberg_rest', 'pyspark'])(
		'shows explicit terminal sign-in for a personal %s connection',
		(name) => {
			const info = integrationNotebookInfo(
				{ ...entry, kind: name },
				{ ...kind, kind: name },
				{ personal_sign_in: true },
			);
			expect(info?.description).toContain('editor terminal');
			expect(info?.snippet).toContain(`connect("${name}", "analytics-prod")`);
			expect(info?.snippet).not.toContain('getOrCreate');
		},
	);

	it('does not claim notebook guidance for unrelated integrations', () => {
		expect(
			integrationNotebookInfo({ ...entry, kind: 'custom_env' }, { ...kind, kind: 'custom_env' }),
		).toBeUndefined();
	});
});

describe('supportsIntegrationDataPage', () => {
	it('uses declared data support even without a browser or recipe', () => {
		const data_support = {
			notebook: false,
			personal_sign_in: false,
			tables: false,
			table_preview: false,
			objects: false,
			sql: false,
		};
		expect(
			supportsIntegrationDataPage({
				...kind,
				browse_surfaces: ['tables', 'objects'],
				supports_sql: true,
				data_support: { ...data_support, personal_sign_in: true },
			}),
		).toBe(false);
		expect(
			supportsIntegrationDataPage({
				...kind,
				kind: 'ducklake',
				data_support: { ...data_support, sql: true },
			}),
		).toBe(true);
		expect(supportsIntegrationDataPage({ ...kind, kind: 'custom_env', category: 'other' })).toBe(
			false,
		);
	});

	it.each([
		{ kind: 'iceberg_rest', browse_surfaces: ['tables'] },
		{ kind: 's3', browse_surfaces: ['objects'] },
		{ kind: 'pyspark' },
		{ kind: 'snowflake' },
		{ kind: 'duckdb_http', supports_sql: true },
	] satisfies Partial<IntegrationKind>[])(
		'recognizes a legacy $kind descriptor without a category',
		(legacy) => {
			expect(supportsIntegrationDataPage(legacy)).toBe(true);
		},
	);

	it('retains legacy notebook-only databases without a recipe', () => {
		expect(supportsIntegrationDataPage({ kind: 'motherduck', category: 'database' })).toBe(true);
	});

	it('rejects unknown surfaces and missing descriptors', () => {
		expect(supportsIntegrationDataPage({ kind: 'other', browse_surfaces: ['unknown'] })).toBe(
			false,
		);
		expect(supportsIntegrationDataPage(undefined)).toBe(false);
	});
});
