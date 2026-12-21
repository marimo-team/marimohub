import { S3_PREVIEW_TEMPLATE } from '@marimo-hub/core/s3-sql';
export * from '@marimo-hub/core/s3-sql';
export { quoteSqlIdentifier as quoteColumn } from '@marimo-hub/core/data-query-sql';

export const S3_STARTER_SQL = `-- Replace the placeholders with an approved S3 path
${S3_PREVIEW_TEMPLATE}`;
