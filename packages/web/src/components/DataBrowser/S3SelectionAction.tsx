import { SquareTerminal } from 'lucide-react';
import { Button } from '@/components/ui';
import { s3Selection, s3SqlFormat } from './s3Sql';
import type { S3SqlFile } from './s3Sql';

export function S3SelectionAction({
	bucket,
	keys,
	versionId,
	etag,
	onSelect,
}: {
	bucket: string;
	keys: readonly string[];
	versionId?: string;
	etag?: string;
	onSelect: (file: S3SqlFile) => void;
}) {
	if (!keys.some(s3SqlFormat)) return null;
	const selection = s3Selection(bucket, keys, versionId, etag);
	if ('error' in selection)
		return <output className="text-xs text-muted-foreground">{selection.error}</output>;
	return (
		<div className="flex flex-wrap items-center gap-2">
			<Button size="sm" onPress={() => onSelect(selection.file)}>
				<SquareTerminal className="size-3.5" />
				{keys.length === 1 ? 'Query selected file' : 'Query selected files'}
			</Button>
			{keys.length > 1 && (
				<span className="text-xs text-muted-foreground">
					Columns merge by name. Incompatible types or read limits can fail the query.
				</span>
			)}
		</div>
	);
}
