import { expect, it } from 'vitest';
import { s3SqlFile } from './s3Sql';

it.each([
	'img.jpg',
	'file.jsonl',
	'raw.csv.gz',
	'file.csv/',
	'data/*.csv',
	'data/?.csv',
	'a[1].csv',
	'a{1,2}.csv',
	'a#b.csv',
	'a%2Fb.csv',
	'a+b.csv',
	'a\\b.csv',
	'./a.csv',
	'../b.csv',
	'nested//a.csv',
	'/a.csv',
	'a\nb.csv',
	'a\u0000b.csv',
	'\ud800.csv',
])('declines unsupported or ambiguous key %j', (key) => {
	expect(s3SqlFile('lake', key)).toBeUndefined();
});

it('declines bucket URL components and explicit versions', () => {
	expect(s3SqlFile('bucket/path', 'a.csv')).toBeUndefined();
	expect(s3SqlFile('lake', 'a.csv', 'null')).toBeUndefined();
	expect(s3SqlFile('lake', 'a.csv', '')).toBeUndefined();
});

it('escapes a literal and uses an explicit tab for TSV', () => {
	expect(s3SqlFile('lake', "x'; SELECT 1 --.TSV")?.sql).toBe(
		"SELECT * FROM read_csv_auto('s3://lake/x''; SELECT 1 --.TSV', delim = '\\t', hive_partitioning = false) LIMIT 100;",
	);
});
