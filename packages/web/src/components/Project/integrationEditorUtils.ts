import { ApiRequestError } from '@/api/client';

// Mirrors the server's `assertValidIntegrationName` for instant feedback.
export const INTEGRATION_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

export function blocksIntegrationEditor(query: {
	isError: boolean;
	isRefetchError: boolean;
	error: unknown;
}) {
	if (!query.isRefetchError) return query.isError;
	const { error } = query;
	return !(
		error instanceof TypeError ||
		(error instanceof ApiRequestError && (error.status === undefined || error.status >= 500))
	);
}
