export interface S3SqlFile {
	bucket: string;
	key: string;
	sql: string;
}

export function s3SqlFile(bucket: string, key: string, versionId?: string): S3SqlFile | undefined {
	// URL normalization and DuckDB glob expansion can change the selected key.
	if (
		versionId !== undefined ||
		!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bucket) ||
		/[?#%*[\]{}\\+\p{Cc}\p{Cs}]/u.test(key) ||
		key.split('/').some((part) => !part || part === '.' || part === '..')
	)
		return undefined;

	const format = /\.(csv|tsv|parquet)$/i.exec(key)?.[1].toLowerCase();
	if (!format) return undefined;
	return { bucket, key, sql: fileQuery(bucket, key, format) };
}

function fileQuery(bucket: string, key: string, format: string): string {
	const path = `'s3://${bucket}/${key.replaceAll("'", "''")}'`;
	const delimiter = format === 'tsv' ? ", delim = '\\t'" : '';
	// Hive partition inference can replace file columns with values from key=value folders.
	const reader = format === 'parquet' ? 'read_parquet' : 'read_csv_auto';
	return `SELECT * FROM ${reader}(${path}${delimiter}, hive_partitioning = false) LIMIT 100;`;
}

export const S3_STARTER_SQL = `-- Replace the placeholders with an approved S3 path
${fileQuery('<bucket>', '<prefix>/file.parquet', 'parquet')}`;
