import { withRequestMemo } from './requestMemo';
import { startNotebookSession } from './routes/sessions';
import type {
	NotebookSessionLaunch,
	SessionAdmission,
	SessionCreateResult,
} from './routes/sessions';
import { initializeForSubject } from './shared';

/**
 * Resolves once the session has passed admission and exposure preparation.
 * Earlier failures reject the launch. The embedding host must track and drain
 * completion even after client disconnect; it carries later provisioning failures.
 * A reused session returns its current state, which can still be starting.
 */
export async function launchNotebookSession(
	input: NotebookSessionLaunch,
): Promise<SessionAdmission & { completion: Promise<SessionCreateResult> }> {
	const deps = withRequestMemo(input.deps);
	await initializeForSubject(deps, input.user);
	input.request.signal?.throwIfAborted();
	const admitted = Promise.withResolvers<SessionAdmission>();
	const completion = startNotebookSession({
		...input,
		deps,
		onAdmitted: admitted.resolve,
		request: { ...input.request, signal: undefined },
	});
	void completion.then(
		() => admitted.reject(new Error('Session start completed without an admission')),
		admitted.reject,
	);
	return { ...(await admitted.promise), completion };
}
