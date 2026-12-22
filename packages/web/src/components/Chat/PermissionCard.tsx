import { useRef, useState } from 'react';
import { Clock3, ShieldCheck, ShieldX } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ConversationPermission, PermissionDecision } from '@/api/conversations';
import { Button } from '@/components/ui';
import { SkillReview } from './SkillReview';
import { permissionOutcome } from './toolActivityModel';

export type DecidePermission = (
	rid: string,
	decision: PermissionDecision,
) => Promise<{ accepted: boolean }>;

interface PermissionProps {
	permission: ConversationPermission;
	onDecide?: DecidePermission;
}

export function PermissionCard(props: PermissionProps) {
	return <Card key={props.permission.skill_review?.review_id ?? props.permission.id} {...props} />;
}

function Card({ permission, onDecide }: PermissionProps) {
	const sending = useRef(false);
	const [pending, setPending] = useState(false);
	const [closed, setClosed] = useState(false);
	const [error, setError] = useState('');
	const decide = async (decision: PermissionDecision) => {
		if (sending.current || !onDecide) return;
		sending.current = true;
		setPending(true);
		setError('');
		try {
			const result = await onDecide(permission.id, decision);
			if (!result.accepted) {
				setClosed(true);
				setPending(false);
			}
		} catch {
			sending.current = false;
			setPending(false);
			setError('The decision could not be sent. Please retry.');
		}
	};
	const allowed = permission.status === 'allowed' || permission.status === 'remembered';
	const denied = permission.status === 'denied';
	const OutcomeIcon = allowed ? ShieldCheck : denied ? ShieldX : Clock3;
	const disabled = pending || !onDecide;
	const open = permission.status === 'open' && !closed;
	const outcomeBadge = (
		<output
			className={cn(
				'inline-flex max-w-full items-start gap-1.5 rounded-md border px-2 py-1 text-xs font-medium',
				allowed
					? 'border-emerald-600/20 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
					: denied
						? 'border-destructive/20 bg-destructive/10 text-destructive'
						: 'border-border bg-muted text-muted-foreground',
			)}
		>
			<OutcomeIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
			<span className="min-w-0 break-words">
				{closed && permission.status === 'open'
					? 'This permission request is closed.'
					: permissionOutcome(permission)}
			</span>
		</output>
	);
	if (!open)
		return (
			<section
				aria-label="Tool permission"
				className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
			>
				<span className="font-medium text-foreground">{permission.action}</span>
				{permission.details.map((detail) => (
					<span key={`${detail.label}:${detail.value}`} className="max-w-xs truncate">
						{detail.label}: {detail.value.split('\n')[0]}
					</span>
				))}
				{outcomeBadge}
			</section>
		);
	return (
		<section
			aria-label="Tool permission"
			className="mt-3 space-y-2 rounded-lg border border-primary/30 bg-primary/[0.03] p-3 text-sm"
		>
			{permission.skill_review ? (
				<SkillReview review={permission.skill_review} disabled={disabled} decide={decide} />
			) : permission.kind === 'skill_update' ? (
				<p>Skill review unavailable.</p>
			) : (
				<>
					<p className="font-medium">{permission.action}</p>
					{permission.details.length > 0 ? (
						<dl className="space-y-1">
							{permission.details.map((detail) =>
								detail.value.includes('\n') || detail.value.length > 120 ? (
									<div key={`${detail.label}:${detail.value}`}>
										<dt className="text-muted-foreground">{detail.label}:</dt>
										<dd>
											<pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border bg-muted/40 p-2 font-mono text-[11px] leading-5">
												{detail.value}
											</pre>
										</dd>
									</div>
								) : (
									<div key={`${detail.label}:${detail.value}`} className="flex gap-2 break-all">
										<dt className="text-muted-foreground">{detail.label}:</dt>
										<dd className="whitespace-pre-wrap">{detail.value}</dd>
									</div>
								),
							)}
						</dl>
					) : null}
					<div className="flex flex-wrap gap-2">
						<Button
							variant="primary"
							isDisabled={disabled}
							onPress={() => void decide({ type: 'tool', decision: 'allow' })}
						>
							Allow once
						</Button>
						{permission.can_remember ? (
							<Button
								isDisabled={disabled}
								onPress={() => void decide({ type: 'tool', decision: 'always' })}
							>
								Always allow {permission.scope.label}
							</Button>
						) : null}
						<Button
							isDisabled={disabled}
							onPress={() => void decide({ type: 'tool', decision: 'deny' })}
						>
							Do not allow
						</Button>
					</div>
				</>
			)}
			{pending && <output>Sending…</output>}
			{error && (
				<p role="alert" className="text-destructive">
					{error}
				</p>
			)}
		</section>
	);
}
