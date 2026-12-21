import { useEffect } from 'react';
import { apiClient, apiData } from '@/api/client';
import { Button } from '@/components/ui';
import { useS3Request } from './useS3Request';
import { quoteColumn, s3AiColumnName, s3SqlFormat } from './s3Sql';
import type { S3SqlFile } from './s3Sql';

async function inspect(
	projectId: string,
	integrationId: string,
	file: S3SqlFile,
	signal: AbortSignal,
) {
	const { bucket, key, etag } = file;
	return apiData(
		apiClient.POST('/api/v1/projects/{pid}/integrations/{iid}/browse/query/inspect', {
			params: { path: { pid: projectId, iid: integrationId } },
			body: { bucket, key, etag },
			signal,
		}),
	);
}

export type Inspection = Awaited<ReturnType<typeof inspect>>;

export function S3Inspector({
	projectId,
	integrationId,
	file,
	result,
	aiAvailable,
	onResult,
	onInsert,
}: {
	projectId: string;
	integrationId: string;
	file: S3SqlFile;
	result?: Inspection;
	aiAvailable: boolean;
	onResult: (result?: Inspection) => void;
	onInsert: (identifier: string) => void;
}) {
	const delimited = s3SqlFormat(file.key) !== 'parquet';
	const { run, cancel, pending, error, setError } = useS3Request(onResult);
	useEffect(() => {
		if (!result) return;
		const timer = setTimeout(
			() => {
				onResult();
				setError('Inspection expired. Inspect again for current columns.');
			},
			Math.max(0, result.expires_at - Date.now()),
		);
		return () => clearTimeout(timer);
	}, [result, onResult, setError]);
	return (
		<section aria-label="SQL source" className="space-y-2 border-b px-3 py-2 text-xs">
			<div className="flex flex-wrap items-center gap-2">
				<div className="min-w-40 flex-1">
					<p className="break-all font-mono" translate="no">
						s3://{file.bucket}/{file.key}
					</p>
					<p className="text-muted-foreground">
						Inspection reads object data.{' '}
						{delimited && 'CSV and TSV headers and types are inferred.'}
					</p>
				</div>
				{pending ? (
					<Button size="sm" onPress={cancel}>
						Cancel inspection
					</Button>
				) : (
					<Button
						size="sm"
						onPress={() => void run((signal) => inspect(projectId, integrationId, file, signal))}
					>
						{result ? 'Refresh columns' : 'Inspect columns'}
					</Button>
				)}
			</div>
			{error && (
				<p role="alert" className="text-destructive">
					{error}
				</p>
			)}
			{result && (
				<div className="flex max-h-28 flex-wrap gap-1 overflow-auto">
					{result.columns.map(({ name, type }, index) => (
						<button
							key={name}
							type="button"
							className="break-all rounded border px-2 py-1 font-mono hover:bg-muted"
							translate="no"
							aria-label={`Insert column ${name}`}
							onClick={() => onInsert(quoteColumn(name))}
						>
							{aiAvailable && result.inspection && delimited && (
								<span className="text-muted-foreground">
									{s3AiColumnName(file.key, name, index)} ·{' '}
								</span>
							)}
							{name} <span className="text-muted-foreground">{type}</span>
						</button>
					))}
				</div>
			)}
		</section>
	);
}
