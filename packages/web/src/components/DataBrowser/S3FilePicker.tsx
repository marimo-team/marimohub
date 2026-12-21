import { ArrowUp, Check, File, Folder, HardDrive, Search } from 'lucide-react';
import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useObjectBucketsQuery, useObjectSearchQuery, useObjectsQuery } from '@/api/hooks';
import { Button, TextField } from '@/components/ui';
import type { IntegrationObjectEntry } from '@/types';
import { errorMessage } from '@/lib/errors';
import { S3FolderReview } from './S3FolderReview';
import { S3SelectionAction } from './S3SelectionAction';
import { MAX_S3_FILES, isS3SqlPath, s3SqlFormat } from './s3Sql';
import type { S3SqlFile } from './s3Sql';

interface PickerProps {
	projectId: string;
	integrationId: string;
	searchAvailable: boolean;
	onSelect: (file: S3SqlFile) => void;
}

export function S3FilePicker(props: PickerProps) {
	const [open, setOpen] = useState(false);
	return (
		<section aria-label="S3 file picker" className="space-y-2 text-xs">
			<Button size="sm" aria-expanded={open} onPress={() => setOpen(!open)}>
				<Folder className="size-3.5" />
				{open ? 'Close file picker' : 'Browse S3 files'}
			</Button>
			{open && (
				<PickerBody
					{...props}
					onSelect={(file) => {
						props.onSelect(file);
						setOpen(false);
					}}
				/>
			)}
		</section>
	);
}

const rowClass = 'w-full justify-start px-1 aria-pressed:bg-accent';

function moveFocus(event: KeyboardEvent<HTMLButtonElement>) {
	if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
	const rows = [
		...(event.currentTarget.closest('fieldset')?.querySelectorAll('button:enabled') ?? []),
	];
	const index = rows.indexOf(event.currentTarget);
	if (index === -1) return;
	event.preventDefault();
	const next = rows[index + (event.key === 'ArrowDown' ? 1 : -1)];
	if (next instanceof HTMLButtonElement) next.focus();
}

function PickerBody({ projectId, integrationId, searchAvailable, onSelect }: PickerProps) {
	const [bucket, setBucket] = useState('');
	const [prefix, setPrefix] = useState('');
	const [draft, setDraft] = useState('');
	const [search, setSearch] = useState('');
	const [selected, setSelected] = useState(new Map<string, string | undefined>());
	const buckets = useObjectBucketsQuery(projectId, integrationId, !bucket);
	const listing = useObjectsQuery(projectId, integrationId, bucket, prefix, !search);
	const results = useObjectSearchQuery(projectId, integrationId, bucket, prefix, search);
	const page = !bucket ? buckets : search ? results : listing;
	const roots = buckets.data?.pages.flatMap((p) => p.items) ?? [];
	const entries: IntegrationObjectEntry[] = [];
	for (const { items } of (search ? results.data : listing.data)?.pages ?? []) {
		for (const entry of items) {
			const { kind, key } = entry;
			const eligible =
				kind === 'prefix'
					? key.endsWith('/') && isS3SqlPath(bucket, key.slice(0, -1))
					: s3SqlFormat(key) && isS3SqlPath(bucket, key);
			if (eligible) entries.push(entry);
		}
	}
	const keys = [...selected.keys()];
	function navigate(next: string) {
		setPrefix(next);
		setDraft('');
		setSearch('');
	}
	return (
		<div className="space-y-2">
			<p className="text-muted-foreground">
				Exact CSV, TSV and Parquet paths only. Select up to {MAX_S3_FILES} files in one format.
			</p>
			{bucket && (
				<Button
					variant="ghost"
					size="sm"
					className={rowClass}
					aria-label={prefix ? 'Up one folder' : 'Back to buckets'}
					isDisabled={!prefix && selected.size > 0}
					onPress={() => {
						if (!prefix) setBucket('');
						navigate(prefix.replace(/[^/]+\/$/, ''));
					}}
				>
					<ArrowUp className="size-3.5 shrink-0" />
					<span className="truncate" title={`${bucket}/${prefix}`}>
						{bucket}/{prefix}
					</span>
				</Button>
			)}
			{bucket && searchAvailable && (
				<form
					className="flex items-center gap-1"
					onSubmit={(event) => {
						event.preventDefault();
						if (draft.trim().length >= 2) setSearch(draft.trim());
					}}
				>
					<TextField
						aria-label="Search file keys"
						placeholder="Search file keys"
						className="min-w-0 flex-1"
						value={draft}
						onChange={setDraft}
						maxLength={1024}
					/>
					<Button
						size="sm"
						type="submit"
						aria-label="Search files"
						isDisabled={draft.trim().length < 2}
					>
						<Search className="size-3.5" />
					</Button>
				</form>
			)}
			{search && (
				<div className="break-all">
					Results for “{search}”
					{results.data?.pages.at(-1)?.complete === false && ' (more may exist)'}
					<Button size="sm" variant="ghost" onPress={() => navigate(prefix)}>
						Clear search
					</Button>
				</div>
			)}
			{page.error ? (
				<div role="alert">
					{errorMessage(page.error)} You can enter an approved path manually.
					<Button size="sm" onPress={() => void page.refetch()}>
						Retry listing
					</Button>
				</div>
			) : (
				<fieldset aria-label="Available paths" className="max-h-64 min-w-0 overflow-y-auto">
					{!bucket
						? roots.map(({ name }) => (
								<Button
									key={name}
									onKeyDown={moveFocus}
									variant="ghost"
									size="sm"
									className={rowClass}
									onPress={() => setBucket(name)}
								>
									<HardDrive className="size-3.5 shrink-0" />
									<span className="truncate">{name}</span>
								</Button>
							))
						: entries.map((entry) => {
								const folder = entry.kind === 'prefix';
								const checked = selected.has(entry.key);
								const Icon = folder ? Folder : checked ? Check : File;
								return (
									<Button
										key={entry.key}
										onKeyDown={moveFocus}
										variant="ghost"
										size="sm"
										className={rowClass}
										aria-pressed={folder ? undefined : checked}
										isDisabled={!folder && !checked && selected.size >= MAX_S3_FILES}
										onPress={() => {
											if (folder) return navigate(entry.key);
											const next = new Map(selected);
											if (checked) next.delete(entry.key);
											else next.set(entry.key, entry.etag);
											setSelected(next);
										}}
									>
										<Icon className="size-3.5 shrink-0" />
										<span title={entry.key} className="truncate">
											{search ? entry.key : entry.name}
										</span>
									</Button>
								);
							})}
					{page.isFetching ? (
						<output>Loading…</output>
					) : (
						<>
							{(bucket ? entries.length : roots.length) === 0 && (
								<p>{bucket ? 'No supported paths on this page.' : 'No buckets found.'}</p>
							)}
							{page.hasNextPage && (
								<Button size="sm" onKeyDown={moveFocus} onPress={() => void page.fetchNextPage()}>
									{search ? 'Continue search' : 'Load more'}
								</Button>
							)}
						</>
					)}
				</fieldset>
			)}
			{selected.size > 0 ? (
				<div className="space-y-2">
					<details>
						<summary className="cursor-pointer">{selected.size} selected</summary>
						<ul className="max-h-32 overflow-auto break-all">
							{keys.map((key) => (
								<li key={key}>{key}</li>
							))}
						</ul>
					</details>
					<Button size="sm" onPress={() => setSelected(new Map())}>
						Clear selection
					</Button>
					<S3SelectionAction
						bucket={bucket}
						keys={keys}
						etag={selected.get(keys[0])}
						onSelect={onSelect}
					/>
				</div>
			) : (
				prefix &&
				!search &&
				!page.error && (
					<S3FolderReview
						key={prefix}
						projectId={projectId}
						integrationId={integrationId}
						bucket={bucket}
						prefix={prefix}
						onSelect={onSelect}
					/>
				)
			)}
		</div>
	);
}
