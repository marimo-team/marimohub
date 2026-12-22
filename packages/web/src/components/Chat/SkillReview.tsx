import { diffLines } from 'diff';
import { useState } from 'react';
import { FileDiff, Pencil } from 'lucide-react';
import type { ConversationPermission, PermissionDecision } from '@/api/conversations';
import { Button } from '@/components/ui';
import { cn } from '@/lib/utils';

type Review = NonNullable<ConversationPermission['skill_review']>;

function visibleText(value: string) {
	// Literal escape sequences must remain distinguishable from hidden controls.
	return value.replaceAll(/\\(?=u\{)|[\p{Cf}\p{Cc}\u2028\u2029]/gu, (char) =>
		char === '\n' ? char : `\\u{${char.codePointAt(0)?.toString(16)}}`,
	);
}

function diffBlocks(review: Review) {
	const { previous_content: before, content: after } = review;
	// Bound diff work for dissimilar files, preserving both complete bodies on fallback.
	const changes = diffLines(before, after, { maxEditLength: 500 }) ?? [
		{ removed: true, added: false, value: before },
		{ added: true, removed: false, value: after },
	];
	let offset = 0;
	return changes.map((change) => {
		const start = offset;
		offset += change.value.length;
		return { ...change, start };
	});
}

function SkillDiff({ review }: { review: Review }) {
	return (
		<section
			aria-label="Skill diff"
			className="max-h-96 overflow-auto rounded-md border bg-card font-mono text-xs leading-5"
		>
			{diffBlocks(review).map(({ added, removed, value, start }) => (
				<div
					key={start}
					className={cn(
						'flex px-2 py-0.5',
						removed && 'bg-red-500/10',
						added && 'bg-emerald-500/10',
					)}
				>
					<span className="w-5 shrink-0 select-none text-center">
						{added ? '+' : removed ? '−' : ' '}
					</span>
					<pre className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
						{visibleText(value)}
						{!value.endsWith('\n') && (
							<span className="block text-muted-foreground">No final newline</span>
						)}
					</pre>
				</div>
			))}
		</section>
	);
}

export function SkillReview({
	review,
	disabled,
	decide,
}: {
	review: Review;
	disabled: boolean;
	decide: (decision: PermissionDecision) => Promise<void>;
}) {
	const [draft, setDraft] = useState<string | null>(null);
	const { review_id, skill_name, source_name, integration_id, expected_revision, reason } = review;
	const crlf = review.content.includes('\r\n') && !/(?<!\r)\n/u.test(review.content);
	const invalid =
		draft !== null &&
		(!draft.trim() ||
			draft.includes('\0') ||
			/\p{Cs}/u.test(draft) ||
			new TextEncoder().encode(draft).length > 65536);
	return (
		<>
			<div className="flex items-center gap-2 font-semibold">
				<FileDiff aria-hidden className="size-4 text-primary" />
				Update skill <code className="break-all">{skill_name}</code>
			</div>
			<div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
				Project integration{' '}
				<bdi className="font-medium text-foreground">{visibleText(source_name)}</bdi> ·{' '}
				{integration_id} · Version {expected_revision}
			</div>
			<p>This changes the skill for everyone in this project.</p>
			<p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
				<span className="font-medium">Proposed reason</span>
				{' · '}
				<bdi>{visibleText(reason)}</bdi>
			</p>
			{draft === null ? (
				<>
					<div className="flex gap-4 pt-1 text-xs font-medium">
						<span className="text-red-700 dark:text-red-300">− Before</span>
						<span className="text-emerald-700 dark:text-emerald-300">+ After</span>
					</div>
					<SkillDiff review={review} />
				</>
			) : (
				<>
					<textarea
						aria-label="Proposed SKILL.md"
						className="w-full rounded-md border bg-card p-3 font-mono text-xs leading-5"
						rows={10}
						spellCheck={false}
						disabled={disabled}
						value={draft}
						onChange={(event) => {
							const value = event.target.value;
							setDraft(crlf ? value.replaceAll('\n', '\r\n') : value);
						}}
					/>
					{invalid && <p role="alert">Enter nonblank text up to 64 KiB without null characters.</p>}
				</>
			)}
			<div className="flex flex-wrap items-center justify-end gap-2 pt-1">
				<Button
					className="mr-auto"
					isDisabled={disabled}
					onPress={() => void decide({ type: 'skill_update', decision: 'reject', review_id })}
				>
					Reject
				</Button>
				{draft === null ? (
					<>
						<Button isDisabled={disabled} onPress={() => setDraft(review.content)}>
							<Pencil className="size-3.5" aria-hidden />
							Edit
						</Button>
						<Button
							variant="primary"
							isDisabled={disabled}
							onPress={() => void decide({ type: 'skill_update', decision: 'approve', review_id })}
						>
							Approve update
						</Button>
					</>
				) : (
					<>
						<Button isDisabled={disabled} onPress={() => setDraft(null)}>
							Cancel edit
						</Button>
						<Button
							variant="primary"
							isDisabled={
								disabled || invalid || draft === review.content || draft === review.previous_content
							}
							onPress={() =>
								void decide({ type: 'skill_update', decision: 'edit', review_id, content: draft })
							}
						>
							Review changes
						</Button>
					</>
				)}
			</div>
		</>
	);
}
