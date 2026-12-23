import type { ReactNode } from 'react';
import { useLayoutEffect, useRef } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useSearchField } from '@/hooks/useSearchField';
import { ApiRequestError } from '@/api/client';
import { Button, IconButton } from '@/components/ui';
import { PageFallback } from '@/components/ui/PageFallback';
import type { RunTarget } from '@/api/projectJobs';
import type { Job, JobRun } from '@/types';
import { cn } from '@/lib/utils';

interface Listing {
	isPending: boolean;
	isFetching: boolean;
	hasNextPage: boolean;
	isFetchNextPageError: boolean;
	error: Error | null;
	fetchNextPage: () => Promise<unknown>;
	refetch: () => Promise<unknown>;
}

export function useJobSearch(label: string, search = '', onSearch?: (value: string) => void) {
	const { query: value, setQuery, inputRef } = useSearchField(search);
	useLayoutEffect(() => setQuery(search), [search, setQuery]);
	const q = useDebouncedValue(value.trim());
	function onChange(next: string) {
		setQuery(next);
		onSearch?.(next);
	}
	return {
		q,
		pending: value.trim() !== q,
		field: { 'aria-label': label, placeholder: label, inputRef, value, onChange },
	};
}

export function RefreshList({ query }: { query: Listing }) {
	return (
		<IconButton
			label="Refresh"
			size="md"
			className="max-md:size-10"
			variant="bordered"
			isDisabled={query.isFetching}
			onPress={() => void query.refetch()}
		>
			<RefreshCw className={cn('size-4', query.isFetching && 'animate-spin')} />
		</IconButton>
	);
}

export function ProjectJobList({
	query,
	searchPending = false,
	noun,
	empty,
	children,
}: {
	query: Listing;
	searchPending?: boolean;
	noun: string;
	empty: ReactNode;
	children: ReactNode;
}) {
	const list = useRef<HTMLDivElement>(null);
	const previous = useRef<{ link: Element; top: number } | null>(null);
	useLayoutEffect(() => {
		const link = list.current?.querySelector('a[aria-current="true"]');
		const scroller = link?.closest('.overflow-y-auto');
		if (!link || !scroller) return;
		const top = link.getBoundingClientRect().top;
		if (query.isFetching) {
			previous.current = { link, top };
			const clear = () => {
				previous.current = null;
			};
			scroller.addEventListener('scroll', clear, { once: true });
			return () => scroller.removeEventListener('scroll', clear);
		}
		if (previous.current?.link === link) scroller.scrollTop += top - previous.current.top;
		previous.current = null;
	}, [query.isFetching]);

	if (searchPending || query.isPending) return <PageFallback />;
	if (query.error instanceof ApiRequestError && [401, 403, 404].includes(query.error.status ?? 0))
		return <p role="alert">These {noun} are unavailable. Check your project access.</p>;
	const loadMore = query.hasNextPage && (!query.error || query.isFetchNextPageError);
	const load = loadMore ? query.fetchNextPage : query.refetch;
	return (
		<div ref={list}>
			{children}
			{!children &&
				!query.error &&
				(query.hasNextPage ? (
					<p className="py-5 text-center text-sm text-muted-foreground">
						No matching {noun} in these results.
					</p>
				) : (
					empty
				))}
			{(query.error || query.hasNextPage) && (
				<div
					role={query.error ? 'alert' : undefined}
					className="mt-4 flex items-center justify-center gap-3 text-sm"
				>
					{query.error && (
						<span>
							Could not load {loadMore ? 'more ' : ''}
							{noun}.
						</span>
					)}
					<Button isDisabled={query.isFetching} onPress={() => void load()}>
						{query.error ? 'Retry' : `Load more ${noun}`}
					</Button>
				</div>
			)}
		</div>
	);
}

interface Anchor {
	run?: RunTarget;
	id: string;
	top: number;
}

export function useJobPosition() {
	const { key, pathname, search } = useLocation();
	const from = pathname + search;
	const client = useQueryClient();
	const queryKey = ['project-job-position', key, from];
	return {
		entryKey: key,
		from,
		anchor: client.getQueryData<Anchor>(queryKey),
		save: (position: Anchor) => client.setQueryData(queryKey, position),
	};
}

const linkClass =
	'block truncate rounded-sm underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring aria-[current=true]:text-primary';

export function JobLinks({ pid, item }: { pid: string; item: Job | JobRun }) {
	const { from, anchor, save } = useJobPosition();
	const ref = useRef<HTMLAnchorElement>(null);
	const base = `/projects/${encodeURIComponent(pid)}/notebooks/${encodeURIComponent(item.notebook_id)}/jobs`;
	const isRun = 'run_id' in item;
	const job = isRun ? item.job_id : item.id;
	const params = new URLSearchParams({ job });
	if (isRun) params.set('run', item.run_id);
	const to = `${base}?${params.toString()}`;
	const selected = anchor?.id === to;
	const name = isRun ? item.job_name : item.name;

	// The workspace scrolls inside Page, outside browser scroll restoration.
	useLayoutEffect(() => {
		const link = ref.current;
		if (!selected || !link) return;
		const scroller = link.closest('.overflow-y-auto');
		if (!scroller) return;
		scroller.scrollTop += link.getBoundingClientRect().top - anchor.top;
		link.focus({ preventScroll: true });
	}, [selected, anchor]);

	return (
		<>
			<Link
				ref={ref}
				to={to}
				state={{ from }}
				onClick={(event) => {
					if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey)
						save({
							run: isRun
								? { notebook_id: item.notebook_id, job_id: item.job_id, run_id: item.run_id }
								: undefined,
							id: to,
							top: event.currentTarget.getBoundingClientRect().top,
						});
				}}
				aria-current={selected ? 'true' : undefined}
				className={cn(linkClass, 'font-medium')}
			>
				{name || job}
				{isRun && (
					<span className="sr-only">
						{' '}
						· Attempt {item.attempt} · {item.run_id}
					</span>
				)}
			</Link>
			<Link to={base} state={{ from }} className={cn(linkClass, 'text-xs text-muted-foreground')}>
				{item.notebook_title || item.notebook_id}
			</Link>
		</>
	);
}
