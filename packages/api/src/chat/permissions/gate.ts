import {
	ChatPermissionStore,
	ConversationPermissionSchema,
	ConversationService,
} from '@marimo-hub/core/chat';
import type { ConversationPermission, PermissionStatus } from '@marimo-hub/core/chat';
import { withAbortSignal } from '@marimo-hub/core';
import type { AuthenticatedPrincipal, Project } from '@marimo-hub/core';
import type { ApiDeps } from '../../context';
import { DEFAULT_CHAT_CONFIG } from '../../context';
import { assertChatPrincipalCurrent } from '../access';
import { permissionBroker, permissionKey } from './broker';
import { permissionRequest } from './policies';
import type { GatedTool } from './policies';

export interface GateContext {
	deps: ApiDeps;
	principal: AuthenticatedPrincipal;
	project: Project;
	conversationId: string;
	toolCallId: string;
	/** Only interactive (streaming) turns can show a card and wait for an answer. */
	canPrompt: boolean;
	tool: GatedTool;
	/** Publish the card's current state into the transcript. */
	record(permission: ConversationPermission): Promise<unknown>;
	signal?: AbortSignal;
}

export type GateDecision =
	| { allowed: true; revalidate?: (signal: AbortSignal) => Promise<void> }
	| {
			allowed: false;
			status: Exclude<PermissionStatus, 'open' | 'allowed' | 'remembered'>;
			message: string;
	  };

export function permissionTimeoutMs(deps: ApiDeps) {
	return (
		(deps.ai?.chat?.permissionTimeoutSeconds ?? DEFAULT_CHAT_CONFIG.permissionTimeoutSeconds) * 1000
	);
}

const MESSAGES = {
	denied: 'The user did not allow this action.',
	expired: 'No answer in time. The action did not run.',
	unavailable: 'This client cannot ask for permission. The action did not run.',
	cancelled: 'The turn was stopped before a decision.',
} as const;

/**
 * Consent gate for one tool call. Remembered grants pass silently; otherwise a
 * card is published and the turn waits for the user, from any replica, until
 * the configured timeout.
 */
export async function checkPermission(
	ctx: GateContext,
	input: Record<string, unknown>,
): Promise<GateDecision> {
	ctx.signal?.throwIfAborted();
	const consentInput = ctx.tool.consentInput
		? await withAbortSignal(ctx.tool.consentInput(input), ctx.signal)
		: input;
	const request = permissionRequest(ctx.tool, consentInput);
	if (!request) return { allowed: true };
	const timeoutMs = permissionTimeoutMs(ctx.deps);
	let permission = ConversationPermissionSchema.parse({
		...request,
		id: crypto.randomUUID(),
		tool_call_id: ctx.toolCallId,
		status: 'open',
		expires_at: new Date(Date.now() + timeoutMs).toISOString(),
	});
	const store = new ChatPermissionStore(ctx.deps.bucket);
	const remembered =
		request.can_remember &&
		(await withAbortSignal(
			store.find(ctx.project.id, ctx.principal.id, request.kind, request.scope.key),
			ctx.signal,
		));
	ctx.signal?.throwIfAborted();
	const approved = (grantId?: string): GateDecision => {
		if (!grantId || !ctx.tool.external) return { allowed: true };
		return {
			allowed: true,
			async revalidate(signal) {
				const grant = await withAbortSignal(
					store.find(ctx.project.id, ctx.principal.id, request.kind, request.scope.key),
					signal,
				);
				if (grant?.id !== grantId) throw new Error('Permission changed');
			},
		};
	};
	if (remembered) {
		await ctx.record({ ...permission, status: 'remembered' });
		return approved(remembered.id);
	}
	const unavailable = async (message: string) => {
		await ctx.record({ ...permission, status: 'unavailable' });
		return { allowed: false, status: 'unavailable', message } as const;
	};
	const current = () => ctx.tool.consentCurrent?.(ctx.conversationId, ctx.signal) ?? true;
	const changed = 'This tool is no longer available. The action did not run.';
	if (!ctx.canPrompt) return unavailable(MESSAGES.unavailable);
	if (!(await current())) return unavailable(changed);
	const key = permissionKey(ctx.project.id, ctx.conversationId, permission.id);
	const controller = new AbortController();
	const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
	const conversations = new ConversationService(ctx.deps.bucket);
	// Register before publishing the card so a fast decision cannot miss its waiter.
	const pending = permissionBroker.wait(key, {
		timeoutMs,
		signal,
		readDecision: () =>
			conversations.permissionDecision(
				ctx.project.id,
				ctx.principal.id,
				ctx.conversationId,
				permission.id,
			),
	});
	try {
		await ctx.record(permission);
		const decision = await pending;
		if (typeof decision === 'object') throw new Error('Unexpected skill decision');
		if (decision === 'allow' || decision === 'always') {
			await assertChatPrincipalCurrent(ctx.deps, ctx.principal, ctx.signal);
			if (!(await current())) return await unavailable(changed);
			const remember = decision === 'always' && request.can_remember;
			const grant = remember
				? await withAbortSignal(
						store.grant(ctx.project.id, ctx.principal.id, {
							kind: request.kind,
							scope_key: request.scope.key,
							scope_label: request.scope.label,
							action: request.action,
						}),
						ctx.signal,
					)
				: undefined;
			permission = { ...permission, status: remember ? 'remembered' : 'allowed' };
			await ctx.record(permission);
			return approved(grant?.id);
		}
		const status = decision === 'deny' ? 'denied' : decision;
		await ctx.record({ ...permission, status });
		return { allowed: false, status, message: MESSAGES[status] };
	} catch (error) {
		// The turn is failing; leave no card open in the transcript.
		await ctx.record({ ...permission, status: 'cancelled' }).catch(() => {});
		throw error;
	} finally {
		controller.abort();
	}
}
