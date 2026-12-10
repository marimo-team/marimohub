import type { Source, GitSource } from '@marimo-hub/core';
import type { ApiDeps } from '../context';

export function supportsSandboxPublishRequest(deps: ApiDeps, source: Source): source is GitSource {
	if (deps.githubPublishActor !== 'user' || source.type !== 'git' || source.provider !== 'github')
		return false;
	const registry = deps.sourceControl;
	return (
		!!registry?.publicationActor &&
		(source.working_branch
			? !!registry.workingBranchProviders?.().includes('github')
			: registry.publisherProviders().includes('github'))
	);
}
