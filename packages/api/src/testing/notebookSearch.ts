import { AuthorizationService } from '@marimo-hub/core';
import { MemorySearchIndex } from '@marimo-hub/core/testing/search';
import { NotebookSource, SearchService, SearchIndexer } from '@marimo-hub/core/search';
import type { ResolvedApiDeps } from '../context';

export function setupNotebookSearch({
	bucket,
	services,
	policy,
	resourceSecurity,
}: ResolvedApiDeps) {
	const index = new MemorySearchIndex();
	const authz = new AuthorizationService(policy, resourceSecurity);
	const source = new NotebookSource(bucket, services.catalog, services.notebooks, authz);
	const indexer = new SearchIndexer(bucket, index, [source], services.catalog, services.projects);
	const search = {
		indexer,
		service: new SearchService(index, [source], services.catalog, services.projects, authz),
	};
	return { search, source, index };
}
