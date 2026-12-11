import type { ProjectId, UserId } from '@marimo-hub/core';
import { ConversationService } from '@marimo-hub/core/chat';
import type { ChatRating, FeedbackTarget } from '@marimo-hub/core/chat';
import { NotFoundError } from '@marimo-hub/core/errors';
import type { ApiDeps } from '../context';
import { bestEffort, logEvent } from '../log';
import { authorizeConversation } from './access';
import type { ConversationOperationContext } from './access';
import { listTraceDestinations, queueTraceWork } from './traceDestinations';

type FeedbackContext = { pid: ProjectId; owner: UserId; cid: string };

async function syncFeedback(
	deps: ApiDeps,
	service: ConversationService,
	{ pid, owner, cid }: FeedbackContext,
	target: FeedbackTarget,
	rating: ChatRating | undefined,
) {
	const feedback = deps.chatFeedbackExporter;
	if (!feedback) return;
	const recipients = await listTraceDestinations(deps, pid);
	const recipient = recipients.find(
		(item) => item.id === target.destinationId && item.revision === target.revision,
	);
	const settings = await recipient?.open();
	if (!settings?.weave) return;
	const remove = async (id: string) => {
		await feedback.purge(settings, id);
		await service.confirmFeedbackRemoval(pid, owner, cid, target, id).catch((error: unknown) => {
			if (!(error instanceof NotFoundError)) throw error;
		});
	};
	if (target.obsoleteId) await remove(target.obsoleteId);
	for (const id of target.rejectedIds ?? []) await remove(id);
	if (target.synced?.rating === rating) return;
	const synced = rating
		? { id: await feedback.create(settings, target.traceId, rating, owner), rating }
		: undefined;
	const accepted = await service
		.confirmFeedback(pid, owner, cid, target, synced)
		.catch((error: unknown) => {
			if (error instanceof NotFoundError) return false;
			throw error;
		});
	// A concurrent edit can supersede the rating while Weave creates the reaction.
	if (!accepted && synced) await remove(synced.id);
	if (accepted && target.synced) await remove(target.synced.id);
}

export async function recordFeedbackTarget(
	deps: ApiDeps,
	context: FeedbackContext,
	target: FeedbackTarget,
) {
	const { pid, owner, cid } = context;
	const service = new ConversationService(deps.bucket);
	const rating = await service.recordTraceExport(pid, owner, cid, target);
	if (rating) await syncFeedback(deps, service, context, target, rating);
}

export async function rateMessage(
	input: ConversationOperationContext & { cid: string; mid: string; rating: ChatRating | null },
) {
	await authorizeConversation(input);
	const {
		deps,
		pid,
		principal: { id: owner },
		cid,
		mid,
		rating,
	} = input;
	if (deps.policy?.chatFeedback === false) throw new NotFoundError('Chat feedback is disabled');
	const service = new ConversationService(deps.bucket);
	const { targets } = await service.rateMessage(pid, owner, cid, mid, rating);
	if (deps.chatFeedbackExporter) {
		for (const target of targets) {
			const queued = queueTraceWork(
				deps,
				target.destinationId,
				target.revision,
				'chat.feedback',
				() =>
					bestEffort('chat.feedback.delivery', {}, () =>
						syncFeedback(deps, service, { pid, owner, cid }, target, rating ?? undefined),
					),
			);
			if (!queued) logEvent({ level: 'warn', event: 'chat_feedback_queue_full' });
		}
	}
	return { rating };
}
