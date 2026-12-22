import { useState } from 'react';
import { Braces, FileSpreadsheet, X } from 'lucide-react';
import { ResultTable } from './ToolTable';
import { formatBytes } from '@/lib/formatBytes';
import { DialogModal } from '@/components/ui';
import { chatFileFormats } from '@marimo-hub/core/chat/attachments';

async function textPreview(url: string, mediaType: string) {
	let content: string;
	if (url.startsWith('data:')) {
		const bytes = Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), (char) =>
			char.charCodeAt(0),
		);
		content = new TextDecoder().decode(bytes);
	} else {
		const response = await fetch(url);
		if (!response.ok) throw new Error('Attachment unavailable');
		content = await response.text();
	}
	const prefix = content.slice(0, 32768);
	try {
		if (mediaType === 'text/csv') {
			const { parse } = await import('csv-parse/browser/esm/sync');
			const [columns, ...rows] = parse(prefix, { bom: true, skip_empty_lines: true, to: 22 });
			if (columns?.length)
				return {
					columns,
					rows: rows.slice(0, 20),
					truncated: rows.length > 20 || prefix.length < content.length,
				};
		} else if (prefix.length === content.length) {
			// Fall back to the original text if pretty printing would round an ID.
			const parsed = JSON.parse(content, (_key, value: unknown) => {
				if (typeof value === 'number' && Math.abs(value) > Number.MAX_SAFE_INTEGER)
					throw new RangeError('Number exceeds safe precision');
				return value;
			});
			content = JSON.stringify(parsed, null, 2);
		}
	} catch {
		// Malformed or incomplete records still have a readable text preview.
	}
	return content.slice(0, 4096) + (content.length > 4096 ? '…' : '');
}

export function AttachmentPreview({
	name,
	mediaType,
	url,
	onRemove,
	size,
}: {
	name: string;
	mediaType: string;
	url: string;
	size?: number;
	onRemove?: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [excerpt, setExcerpt] = useState<Awaited<ReturnType<typeof textPreview>> | null>();
	const image = mediaType.startsWith('image/');
	const text = mediaType === 'application/json' || mediaType === 'text/csv';
	const Icon = mediaType === 'application/json' ? Braces : FileSpreadsheet;
	const label = chatFileFormats.find((format) => format.mediaType === mediaType)?.label ?? 'File';
	const preview = async () => {
		setOpen(true);
		if (!text || excerpt != null) return;
		setExcerpt(undefined);
		try {
			setExcerpt(await textPreview(url, mediaType));
		} catch {
			setExcerpt(null);
		}
	};
	const card = (
		<>
			{image ? (
				<img src={url} alt="" className="h-16 max-w-32 rounded object-contain" />
			) : (
				<span className="rounded bg-muted p-2">
					<Icon className="size-5" aria-hidden />
				</span>
			)}
			<span className="min-w-0 text-left text-xs">
				<span className="block max-w-36 truncate" title={name}>
					{name}
				</span>
				<span className="text-muted-foreground">
					{label}
					{size !== undefined && ` · ${formatBytes(size)}`}
				</span>
			</span>
		</>
	);
	return (
		<div className="inline-flex max-w-full items-center gap-2 rounded-lg border bg-background p-1.5 text-foreground">
			{image || text ? (
				<button
					type="button"
					aria-label={`Preview ${name}`}
					onClick={() => void preview()}
					className="flex min-w-0 items-center gap-2"
				>
					{card}
				</button>
			) : (
				<a
					href={url}
					download={name}
					aria-label={`Download ${name}`}
					className="flex min-w-0 items-center gap-2"
				>
					{card}
				</a>
			)}
			{onRemove && (
				<button
					type="button"
					aria-label={`Remove ${name}`}
					onClick={onRemove}
					className="self-start rounded p-1 hover:bg-muted"
				>
					<X className="size-4" />
				</button>
			)}
			{open && (
				<DialogModal isOpen title={name} width="xl" onClose={() => setOpen(false)}>
					{image ? (
						<img src={url} alt={name} className="mx-auto max-h-[70dvh] max-w-full object-contain" />
					) : excerpt === null ? (
						<p role="alert">Could not load the preview. Close and reopen to retry.</p>
					) : typeof excerpt === 'object' ? (
						<ResultTable {...excerpt} />
					) : (
						<pre className="max-h-[60dvh] overflow-auto rounded bg-muted p-3 text-xs">
							{excerpt ?? 'Loading preview…'}
						</pre>
					)}
					<a href={url} download={name} className="mt-3 inline-block text-sm underline">
						Download file
					</a>
				</DialogModal>
			)}
		</div>
	);
}
