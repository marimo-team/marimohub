import type { ChatTraceDestination, ProjectId, UserId } from '@marimo-hub/core';
import { ConversationService } from '@marimo-hub/core/chat';
import type { ChatRating, FeedbackTarget } from '@marimo-hub/core/chat';
import { NotFoundError } from '@marimo-hub/core/errors';
import type { ApiDeps } from '../context';
import { bestEffort } from '../log';
import { authorizeConversation } from './access';
import type { ConversationOperationContext } from './access';
import { listTraceDestinations } from './traceDestinations';

type FeedbackContext = { pid: ProjectId; owner: UserId; cid: string };

async function syncFeedback(
	service: ConversationService,
	{ pid, owner, cid }: FeedbackContext,
	target: FeedbackTarget,
	rating: ChatRating | undefined,
	settings: ChatTraceDestination,
	feedback: NonNullable<ApiDeps['chatFeedbackExporter']>,
) {
	if (!settings.weave) return;
	const remove = async (id: string) => {
		await feedback.purge(settings, id);
		await service.confirmFeedbackRemoval(pid, owner, cid, target, id);
	};
	if (target.obsoleteId) await remove(target.obsoleteId);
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
	if (!accepted && synced) await feedback.purge(settings, synced.id);
	if (accepted && target.synced) await remove(target.synced.id);
}

export async function recordFeedbackTarget(
	deps: ApiDeps,
	context: FeedbackContext,
	target: FeedbackTarget,
	settings: ChatTraceDestination,
) {
	const feedback = deps.chatFeedbackExporter;
	if (!feedback || !settings.weave || deps.policy?.chatFeedback === false) return;
	const { pid, owner, cid } = context;
	const service = new ConversationService(deps.bucket);
	const rating = await service.recordTraceExport(pid, owner, cid, target);
	if (rating) await syncFeedback(service, context, target, rating, settings, feedback);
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
	const feedback = deps.chatFeedbackExporter;
	if (targets.length === 0 || !feedback) return { rating };
	await bestEffort('chat.feedback.discovery', {}, async () => {
		const recipients = await listTraceDestinations(deps, pid);
		await Promise.all(
			targets.map(async (target) => {
				const recipient = recipients.find(
					(item) => item.id === target.destinationId && item.revision === target.revision,
				);
				if (!recipient) return;
				await bestEffort('chat.feedback.delivery', {}, async () => {
					const destination = await recipient.open();
					await syncFeedback(
						service,
						{ pid, owner, cid },
						target,
						rating ?? undefined,
						destination,
						feedback,
					);
				});
			}),
		);
	});
	return { rating };
}
