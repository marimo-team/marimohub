import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
	Autocomplete,
	Header,
	Input,
	ListBox,
	ListBoxItem,
	ListBoxSection,
	TextField,
} from 'react-aria-components';
import { ArrowLeft, ChevronRight, Folder, Search, X } from 'lucide-react';
import { Button, DialogModal, IconButton } from '@/components/ui';

interface ContextItem {
	id: string;
	name: string;
	description: string | null;
	source: string;
}

export interface ContextGroup {
	id: string;
	name: string;
	scope: string;
	items: ContextItem[];
}

const row =
	'flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-3 py-2 outline-none hover:bg-muted data-[focused]:bg-accent data-[focused]:text-accent-foreground';
const heading = 'wrap-anywhere px-3 pb-1 pt-3 text-xs font-medium text-muted-foreground';

export function ContextPicker({
	title,
	groups,
	recent,
	status,
	actions,
	suggestions,
	renderDetails,
	onClose,
}: {
	title: string;
	groups: ContextGroup[];
	recent: ContextItem[];
	status?: ReactNode;
	actions?: ReactNode;
	suggestions?: ReactNode;
	renderDetails: (id: string) => ReactNode;
	onClose: () => void;
}) {
	const [query, setQuery] = useState('');
	const [groupId, setGroupId] = useState<string>();
	const [itemId, setItemId] = useState<string>();
	const group = groups.find((g) => g.id === groupId);
	const term = query.trim().toLowerCase();
	const results = term
		? groups
				.flatMap((g) => g.items)
				.filter(
					(item) =>
						item.name.toLowerCase().includes(term) ||
						item.description?.toLowerCase().includes(term),
				)
		: group?.items;
	const input = useRef<HTMLInputElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const sourcesScroll = useRef(0);
	const resultsScroll = useRef(0);
	useLayoutEffect(() => {
		if (!itemId && list.current) {
			input.current?.focus();
			// React Aria restores its own scroll offset when virtual focus returns.
			const frame = requestAnimationFrame(() => {
				if (list.current) list.current.scrollTop = resultsScroll.current;
			});
			return () => cancelAnimationFrame(frame);
		}
	}, [itemId, groupId]);
	const search = (value: string) => {
		setQuery(value);
		setGroupId(undefined);
		resultsScroll.current = 0;
		if (list.current) list.current.scrollTop = 0;
	};
	const back = () => {
		if (itemId) setItemId(undefined);
		else if (query) search('');
		else {
			resultsScroll.current = sourcesScroll.current;
			setGroupId(undefined);
		}
	};
	const renderRow = (entry: ContextItem | ContextGroup) => {
		const source = 'items' in entry;
		const label = source
			? `${entry.name} ${entry.scope} ${entry.items.length}`
			: [`${entry.name} ${entry.source}`, entry.description].filter(Boolean).join(', ');
		const open = () => {
			const scroll = list.current?.scrollTop ?? 0;
			if (source) {
				sourcesScroll.current = scroll;
				resultsScroll.current = 0;
				setGroupId(entry.id);
			} else {
				resultsScroll.current = scroll;
				setItemId(entry.id);
			}
		};
		return (
			<ListBoxItem
				key={entry.id}
				id={entry.id}
				textValue={entry.name}
				aria-label={label}
				className={row}
				onAction={open}
			>
				{source ? (
					<>
						<Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
						<span className="min-w-0 flex-1 font-medium wrap-anywhere">{entry.name}</span>
						<span className="text-xs text-muted-foreground">{entry.scope}</span>
						<span className="min-w-6 rounded-md bg-muted px-1.5 py-0.5 text-center text-xs tabular-nums">
							{entry.items.length}
						</span>
					</>
				) : (
					<div className="min-w-0 flex-1">
						<div className="flex flex-wrap items-baseline gap-x-2">
							<span className="font-medium wrap-anywhere">{entry.name}</span>
							<span className="text-xs text-muted-foreground wrap-anywhere">{entry.source}</span>
						</div>
						{entry.description && (
							<p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground wrap-anywhere">
								{entry.description}
							</p>
						)}
					</div>
				)}
				<ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
			</ListBoxItem>
		);
	};
	const sections = results
		? [{ label: `${group?.name ?? 'Results'} · ${results.length}`, entries: results }]
		: [
				{ label: 'Recently used', entries: recent },
				{ label: `Sources · ${groups.length}`, entries: groups },
			];
	return (
		<DialogModal
			title={title}
			isOpen
			onClose={onClose}
			width="lg"
			contentClassName="flex flex-col p-0 text-sm"
		>
			<div
				className="flex h-[min(32rem,70dvh)] min-h-0 flex-col max-md:h-[75dvh]"
				onKeyDownCapture={(event) => {
					if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
					if (!itemId && !group && !query) return;
					event.stopPropagation();
					event.preventDefault();
					back();
				}}
			>
				{(itemId || group) && (
					<div className="border-b p-2">
						<Button
							key={itemId ?? groupId}
							variant="ghost"
							autoFocus={Boolean(itemId)}
							onPress={back}
						>
							<ArrowLeft className="size-4" aria-hidden />
							{itemId ? 'Back to results' : 'All sources'}
						</Button>
					</div>
				)}
				{status ? (
					<div className="m-auto p-6 text-center text-muted-foreground">{status}</div>
				) : (
					<>
						{/* oxlint-disable jsx-a11y/no-noninteractive-tabindex -- Keyboard users need to scroll long instructions. */}
						{itemId && (
							<section
								tabIndex={0}
								aria-label={`${title} details`}
								className="min-h-0 overflow-y-auto overscroll-contain p-5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
							>
								{renderDetails(itemId)}
							</section>
						)}
						<div hidden={Boolean(itemId)} className="min-h-0 flex flex-1 flex-col">
							<Autocomplete inputValue={query} onInputChange={search}>
								<TextField
									autoFocus
									aria-label={`Search ${title.toLowerCase()}`}
									className="flex shrink-0 items-center gap-2 border-b px-5 focus-within:border-ring"
								>
									<Search className="size-4 text-muted-foreground" aria-hidden />
									<Input
										ref={input}
										placeholder={`Search all ${title.toLowerCase()}`}
										className="h-12 min-w-0 flex-1 bg-transparent outline-none max-md:text-base"
									/>
									{query && (
										<IconButton
											label="Clear search"
											onPress={() => {
												search('');
												input.current?.focus();
											}}
										>
											<X className="size-4" />
										</IconButton>
									)}
								</TextField>
								{!query && !group && suggestions}
								<ListBox
									ref={list}
									aria-label={title}
									className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2 outline-none"
									renderEmptyState={() => (
										<output className="block p-6 text-center text-muted-foreground">
											No matches found
										</output>
									)}
								>
									{sections.map(
										({ label, entries }) =>
											entries.length > 0 && (
												<ListBoxSection key={label}>
													<Header className={heading}>{label}</Header>
													{entries.map(renderRow)}
												</ListBoxSection>
											),
									)}
								</ListBox>
							</Autocomplete>
						</div>
					</>
				)}
				{!itemId && actions}
			</div>
		</DialogModal>
	);
}
