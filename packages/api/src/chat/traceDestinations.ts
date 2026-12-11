import { withAbortSignal } from '@marimo-hub/core';
import type { ProjectId } from '@marimo-hub/core';
import type { ApiDeps } from '../context';

export async function listTraceDestinations(deps: ApiDeps, pid: ProjectId) {
	const endpoints = deps.policy?.chatTraceEndpoints;
	if (!endpoints?.length || !deps.integrations?.listChatTraceDestinations) return [];
	const recipients = await withAbortSignal(
		deps.integrations.listChatTraceDestinations(pid),
		AbortSignal.timeout(1000),
	);
	return recipients.map((recipient) => ({
		id: recipient.id,
		revision: recipient.revision,
		open: () => withAbortSignal(recipient.open(endpoints), AbortSignal.timeout(3000)),
	}));
}
