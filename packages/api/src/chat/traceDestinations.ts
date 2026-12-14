import { KeyedAdmission, withAbortSignal } from '@marimo-hub/core';
import type { ProjectId } from '@marimo-hub/core';
import type { ApiDeps } from '../context';
import { deploymentState } from '../requestMemo';

const capacity = deploymentState(
	() =>
		new KeyedAdmission<string>(32, 8, {
			global: () => new Error('Trace queue full'),
			perKey: () => new Error('Destination queue full'),
		}),
);

export function queueTraceWork(
	deps: ApiDeps,
	id: string,
	revision: string,
	label: 'chat.trace' | 'chat.feedback',
	task: () => Promise<void>,
) {
	let release: (() => void) | undefined;
	try {
		release = capacity(deps).acquire(`${id}/${revision}`);
		if (deps.backgroundWork?.tryDefer?.(label, () => task().finally(release))) return true;
	} catch {
		// Admission can close while the host is shutting down.
	}
	release?.();
	return false;
}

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
