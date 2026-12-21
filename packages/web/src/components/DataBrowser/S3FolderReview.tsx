import { useState } from 'react';
import { Button } from '@/components/ui';
import { useS3Request } from './useS3Request';
import { S3SelectionAction } from './S3SelectionAction';
import { listS3Folder } from './s3Folder';
import type { FolderListing, S3Folder } from './s3Folder';
import { S3_SQL_FORMATS } from './s3Sql';
import type { S3SqlFile } from './s3Sql';

export function S3FolderReview({
	onSelect,
	...folder
}: S3Folder & { onSelect: (file: S3SqlFile) => void }) {
	const [review, setReview] = useState<FolderListing>();
	const { run, cancel, pending, error } = useS3Request<FolderListing>(setReview);
	if (pending)
		return (
			<Button size="sm" onPress={cancel}>
				Cancel folder scan
			</Button>
		);
	return (
		<div className="space-y-2 border-t pt-2">
			<p>List files in this folder and its subfolders</p>
			<div className="flex flex-wrap gap-1">
				{S3_SQL_FORMATS.map((format) => (
					<Button
						key={format}
						size="sm"
						onPress={() => void run((signal) => listS3Folder(folder, format, signal))}
					>
						List {format.toUpperCase()}
					</Button>
				))}
			</div>
			{error && <p role="alert">Folder listing failed. {error}</p>}
			{review && (
				<>
					<output className="block break-all">
						{folder.prefix} · {review.files.length} {review.format.toUpperCase()} matches ·{' '}
						{review.excluded} other files excluded{review.truncated && ' so far'}
					</output>
					{review.truncated ? (
						<p role="alert">
							Incomplete listing. {review.truncated} Choose a smaller folder or select files
							individually.
						</p>
					) : (
						review.files.length > 0 && (
							<>
								<ul className="max-h-40 overflow-auto break-all">
									{review.files.map(({ key }) => (
										<li key={key}>{key}</li>
									))}
								</ul>
								<p className="text-muted-foreground">
									Only these paths will be used. Run reads current files and can fail if access or
									files change. Partition folders add no columns.
								</p>
								<S3SelectionAction
									bucket={folder.bucket}
									keys={review.files.map((f) => f.key)}
									etag={review.files[0].etag}
									onSelect={onSelect}
								/>
							</>
						)
					)}
				</>
			)}
		</div>
	);
}
