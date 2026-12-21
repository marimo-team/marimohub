import { expect, it } from 'vitest';
import { s3Selection, MAX_S3_FILES } from './s3Sql';

it('preserves single-file SQL and the listed ETag', () => {
	expect(s3Selection('lake', ['events.csv'], undefined, 'abc')).toMatchObject({
		file: {
			key: 'events.csv',
			etag: 'abc',
			sql: "SELECT * FROM read_csv_auto('s3://lake/events.csv', hive_partitioning = false) LIMIT 100;",
		},
	});
});

it.each([
	['csv', 'read_csv_auto'],
	['parquet', 'read_parquet'],
	['tsv', 'read_csv_auto'],
])('quotes an exact %s list without introducing filename or partition columns', (ext, reader) => {
	const keys = [`x=1/a'.${ext}`, `x=2/b.${ext.toUpperCase()}`];
	const result = s3Selection('lake', keys, undefined, 'first-etag');
	if ('error' in result) throw new Error(result.error);
	expect(result.file.keys).toEqual(keys);
	expect(result.file.etag).toBeUndefined();
	expect(result.file.sql).toContain(
		`${reader}(['s3://lake/x=1/a''.${ext}', 's3://lake/x=2/b.${ext.toUpperCase()}']`,
	);
	expect(result.file.sql).toContain('union_by_name = true');
	expect(result.file.sql).toContain('hive_partitioning = false');
	expect(result.file.sql).not.toContain('filename');
	expect(result.file.sql.includes('delim')).toBe(ext === 'tsv');
	expect(result.file.sql).toMatch(/ LIMIT 100;$/);
});

it.each([
	{ keys: [] },
	{ keys: ['a.csv', 'a.csv'] },
	{ keys: ['a.csv', 'b.tsv'] },
	{ keys: ['a.csv', 'b.parquet'] },
	{ keys: ['a.csv', 'photo.jpg'] },
	{ keys: ['a.csv', 'part[1].csv'] },
	{ keys: ['a.csv', '../b.csv'] },
	{ keys: ['a.csv', 'b.csv'], versionId: 'v1' },
	{ keys: ['a.csv', 'b.csv'], versionId: '' },
])('rejects the entire selection %j', ({ keys, versionId }) => {
	expect(s3Selection('lake', keys, versionId)).toHaveProperty('error');
});

it('bounds both file count and UTF-8 statement bytes', () => {
	const keys = Array.from({ length: MAX_S3_FILES }, (_, i) => `${i}.csv`);
	expect(s3Selection('lake', keys)).toHaveProperty('file');
	expect(s3Selection('lake', [...keys, 'last.csv'])).toHaveProperty('error');
	expect(
		s3Selection(
			'lake',
			keys.map((key) => '雪'.repeat(338) + key),
		),
	).toEqual({ error: expect.stringContaining('32 KiB') });
});
