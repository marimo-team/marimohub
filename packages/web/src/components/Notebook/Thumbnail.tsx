import type { ReactNode } from 'react';
import { useState } from 'react';
import { FileText } from 'lucide-react';
import type { useThumbnail } from '@/api/thumbnails';
import { thumbnailUrl } from '@/api/thumbnails';

export function ThumbnailImage({
	projectId,
	notebookId,
	revision,
	refreshedAt,
	children,
}: {
	projectId: string;
	notebookId: string;
	revision?: string | null;
	refreshedAt?: number;
	children: ReactNode;
}) {
	const [failed, setFailed] = useState<string | null>(null);
	const attempt = `${revision}:${refreshedAt}`;
	if (!revision || failed === attempt) return children;
	return (
		<img
			src={`${thumbnailUrl(projectId, notebookId)}/image?r=${encodeURIComponent(revision)}`}
			alt=""
			width={960}
			height={540}
			loading="lazy"
			className="size-full object-cover"
			onError={() => setFailed(attempt)}
		/>
	);
}

export function Thumbnail({
	projectId,
	notebookId,
	title,
	metadata,
	refreshedAt,
}: {
	projectId: string;
	notebookId: string;
	title: string;
	metadata: ReturnType<typeof useThumbnail>['data'];
	refreshedAt: number;
}) {
	return (
		<div className="relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-t-lg bg-gradient-to-br from-primary/10 via-muted to-primary/5">
			<ThumbnailImage
				projectId={projectId}
				notebookId={notebookId}
				revision={metadata?.source ? metadata.revision : null}
				refreshedAt={refreshedAt}
			>
				<div className="flex min-w-0 flex-col items-center gap-3 px-6 text-muted-foreground">
					<FileText className="size-9 opacity-60" />
					<span className="line-clamp-2 text-center text-sm font-medium wrap-anywhere">
						{title}
					</span>
				</div>
			</ThumbnailImage>
		</div>
	);
}
