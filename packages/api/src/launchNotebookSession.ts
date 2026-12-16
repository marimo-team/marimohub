import { SessionStartMetrics } from './sessionStartMetrics';
import { ForbiddenError } from '@marimo-hub/core';
import { withRequestMemo } from './requestMemo';
import { startNotebookSession } from './routes/sessions';
import type {
	NotebookSessionLaunch,
	SessionAdmission,
	SessionCreateResult,
} from './routes/sessions';
import {
	delegatedPrincipalFailure,
	initializeForSubject,
	rejectsMcpOnlyCredential,
} from './shared';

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
	const { user } = input;
	try {
		input.request.signal?.throwIfAborted();
		if (rejectsMcpOnlyCredential(user))
			throw new ForbiddenError('MCP tokens cannot launch embedded sessions');
		const failure = await delegatedPrincipalFailure(deps, user);
		if (failure) throw new ForbiddenError(`Session authorization is ${failure}`);
		if (user.credential.kind !== 'service-account') await initializeForSubject(deps, user);
		input.request.signal?.throwIfAborted();
	} catch (error) {
		new SessionStartMetrics(input).failed(error);
		throw error;
	}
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
