import type { ChatSkillPin } from '@marimo-hub/core/chat';
import { CHAT_LIMITS } from '@marimo-hub/core/chat/limits';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, RefObject } from 'react';
import { useChatSkills } from '@/api/conversations';
import type { ChatSkillSummary } from '@/api/conversations';
import { cn } from '@/lib/utils';

export function useSkillAutocomplete(
	pid: string,
	draft: string,
	skills: ChatSkillPin[],
	composer: RefObject<HTMLTextAreaElement | null>,
	onDraftChange: (text: string) => void,
	onSelect: (skill: ChatSkillPin) => void,
) {
	const [cursor, setCursor] = useState<number | null>(null);
	const [index, setIndex] = useState(0);
	const id = useId();
	const nextCaret = useRef<number | null>(null);
	useLayoutEffect(() => {
		const caret = nextCaret.current;
		if (caret === null) return;
		nextCaret.current = null;
		composer.current?.setSelectionRange(caret, caret);
	}, [draft, composer]);
	const token =
		cursor === null || /[a-z0-9-]/i.test(draft.charAt(cursor))
			? undefined
			: /(?:^|\s)\/([a-z0-9-]*)$/i.exec(draft.slice(0, cursor))?.[1];
	const open = token !== undefined;
	const full = skills.length >= CHAT_LIMITS.skillsPerTurn;
	const catalog = useChatSkills(pid, { enabled: open && !full });
	const query = token?.toLowerCase() ?? '';
	const status = full
		? 'Remove a skill before adding another.'
		: catalog.isError
			? 'Skills are unavailable.'
			: catalog.isPending || catalog.isFetching
				? 'Loading skills…'
				: null;
	const matches =
		open && !status
			? (catalog.data?.skills
					.filter(
						(skill) =>
							!skills.some((s) => s.name === skill.name) &&
							(skill.name.includes(query) ||
								(skill.access.can_read && skill.description?.toLowerCase().includes(query))),
					)
					.sort((a, b) => Number(b.name === query) - Number(a.name === query)) ?? [])
			: [];
	const active = Math.min(index, matches.length - 1);
	function select(skill: ChatSkillSummary) {
		if (cursor === null || token === undefined) return;
		const start = cursor - token.length - 1;
		onDraftChange(draft.slice(0, start) + draft.slice(cursor));
		onSelect(skill);
		setCursor(null);
		nextCaret.current = start;
	}
	function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
		if (!open || event.shiftKey || event.nativeEvent.isComposing) return false;
		if (event.key === 'Escape') setCursor(null);
		else if (matches.length > 0 && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
			const next = (active + (event.key === 'ArrowUp' ? -1 : 1) + matches.length) % matches.length;
			setIndex(next);
			document.getElementById(`${id}-${next}`)?.scrollIntoView?.({ block: 'nearest' });
		} else if (matches.length > 0 && (event.key === 'Enter' || event.key === 'Tab'))
			select(matches[active]);
		else if (event.key !== 'Enter') return false;
		event.preventDefault();
		return true;
	}
	function syncCursor({ currentTarget: input }: { currentTarget: HTMLTextAreaElement }) {
		setCursor(input.selectionStart === input.selectionEnd ? input.selectionStart : null);
		setIndex(0);
	}
	return {
		handleKey,
		props: {
			'aria-autocomplete': 'list' as const,
			'aria-controls': open ? id : undefined,
			'aria-activedescendant': active >= 0 ? `${id}-${active}` : undefined,
			onSelect: syncCursor,
			onInput: syncCursor,
			onBlur: () => setCursor(null),
		},
		list: open && (
			<div
				className="max-h-40 overflow-y-auto rounded-xl border bg-popover p-1 text-sm shadow-sm"
				id={id}
				// oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- A textarea cannot own a native datalist.
				role="listbox"
				aria-label="Skills"
			>
				{matches.length === 0 && (
					<output className="block px-3 py-2 text-muted-foreground">
						{status ?? 'No matching skills. Press Escape to keep the text.'}
					</output>
				)}
				{matches.map((skill, i) => (
					<button
						type="button"
						// oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Keep focus in the textarea during selection.
						role="option"
						aria-selected={i === active}
						id={`${id}-${i}`}
						tabIndex={-1}
						key={skill.ref}
						className={cn(
							'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-muted',
							i === active && 'bg-primary/10 text-primary',
						)}
						onMouseDown={(event) => event.preventDefault()}
						onClick={() => select(skill)}
					>
						<span className="truncate font-medium">/{skill.name}</span>
						{skill.access.can_read && skill.description && (
							<span className="truncate text-xs text-muted-foreground">{skill.description}</span>
						)}
						<span className="ml-auto max-w-1/3 truncate text-xs text-muted-foreground">
							{skill.source.kind === 'deployment' ? 'Built-in' : skill.source.name}
						</span>
					</button>
				))}
			</div>
		),
	};
}
