import { MAX_DATA_QUERY_SQL_BYTES } from './sql';

export interface S3SqlFile {
	bucket: string;
	key: string;
	keys: readonly string[];
	etag?: string;
	reader: string;
	sql: string;
}

export const S3_SQL_FORMATS = ['csv', 'tsv', 'parquet'] as const;
export type S3SqlFormat = (typeof S3_SQL_FORMATS)[number];

// Leave room for range requests per file. The broker enforces actual request and byte limits.
export const MAX_S3_FILES = 32;

export function s3SqlFormat(key: string): S3SqlFormat | undefined {
	const dot = key.lastIndexOf('.');
	if (dot === -1) return;
	const extension = key.slice(dot + 1).toLowerCase();
	return S3_SQL_FORMATS.find((format) => format === extension);
}

// DuckDB may infer the first data row of a headerless file as column names.
export function s3AiColumnName(key: string, name: string, index: number) {
	return s3SqlFormat(key) === 'parquet' ? name : `column_${index + 1}`;
}

// URL normalization and DuckDB glob expansion can change the selected key.
export function isS3SqlPath(bucket: string, key: string) {
	return (
		/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bucket) &&
		!/[?#%*[\]{}\\+\p{Cc}\p{Cs}]/u.test(key) &&
		!key.split('/').some((part) => !part || part === '.' || part === '..')
	);
}

export function s3SqlFile(
	bucket: string,
	key: string,
	versionId?: string,
	etag?: string,
): S3SqlFile | undefined {
	const selection = s3Selection(bucket, [key], versionId, etag);
	return 'file' in selection ? selection.file : undefined;
}

export function s3Selection(
	bucket: string,
	keys: readonly string[],
	versionId?: string,
	etag?: string,
): { file: S3SqlFile } | { error: string } {
	if (keys.length === 0 || keys.length > MAX_S3_FILES)
		return { error: `Select 1–${MAX_S3_FILES} files for SQL.` };
	if (new Set(keys).size !== keys.length) return { error: 'Duplicate paths. Refresh the listing.' };
	if (versionId !== undefined) return { error: 'SQL requires current files.' };
	const format = s3SqlFormat(keys[0]);
	if (!format || !keys.every((key) => s3SqlFormat(key) === format))
		return { error: 'Select only CSV, only TSV or only Parquet files for SQL.' };
	if (!keys.every((key) => isS3SqlPath(bucket, key)))
		return { error: 'One or more paths cannot be read as exact SQL paths.' };
	const { reader, sql } = buildSql(bucket, keys, format);
	if (new TextEncoder().encode(sql).byteLength > MAX_DATA_QUERY_SQL_BYTES)
		return { error: `SQL exceeds ${MAX_DATA_QUERY_SQL_BYTES / 1024} KiB. Select fewer files.` };
	return {
		file: { bucket, keys, key: keys[0], etag: keys.length === 1 ? etag : undefined, reader, sql },
	};
}

function buildSql(bucket: string, keys: readonly string[], format: S3SqlFormat) {
	const paths = keys.map((key) => `'s3://${bucket}/${key.replaceAll("'", "''")}'`);
	const path = paths.length === 1 ? paths[0] : `[${paths.join(', ')}], union_by_name = true`;
	const delimiter = format === 'tsv' ? ", delim = '\\t'" : '';
	// Hive partition inference can replace file columns with values from key=value folders.
	const fn = format === 'parquet' ? 'read_parquet' : 'read_csv_auto';
	const reader = `${fn}(${path}${delimiter}, hive_partitioning = false)`;
	return { reader, sql: `SELECT * FROM ${reader} LIMIT 100;` };
}

export const S3_PREVIEW_TEMPLATE = buildSql('<bucket>', ['<prefix>/file.parquet'], 'parquet').sql;
