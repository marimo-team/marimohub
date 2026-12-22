import { z } from 'zod';
import type {
	PublicationActor,
	PreparationCheckpoint,
	CommitVerification,
	SignedPreparation,
} from '../sourceControlPublication';
import { MAX_WORKSPACE_FILE_BYTES } from '../constants';
import { BadRequestError } from '../errors';
import type { GitProviderHosts } from '../integrations/gitRepo';
import type { ProjectId, UserId } from '../ids';

export interface SourceControlContentChange {
	/** Repository-relative path; absolute paths and `..` segments are invalid. */
	path: string;
	operation: 'add' | 'modify';
	content: Uint8Array;
}

export interface SourceControlDeleteChange {
	/** Repository-relative path; absolute paths and `..` segments are invalid. */
	path: string;
	operation: 'delete';
}

export type SourceControlChange = SourceControlContentChange | SourceControlDeleteChange;

export interface SourceControlCommitIdentity {
	name: string;
	email: string;
}

export interface VerifiedCommitStore {
	add(commit: string): Promise<void>;
	has(commit: string): Promise<boolean>;
}

export interface OpenChangeRequestInput {
	verifiedCommits?: VerifiedCommitStore;
	preparation?: PreparationCheckpoint;
	/** Provider-specific repository coordinate from the synced source revision. */
	repository: string;
	/** Branch configured on the synced source. */
	baseBranch: string;
	/** Immutable commit from which the notebook session was created. */
	baseCommit: string;
	/** Preselected retry-stable branch for the proposed commit. */
	headBranch: string;
	title: string;
	body: string;
	draft: boolean;
	/** Person whose workspace edits produced the commit. The provider keeps its integration as committer. */
	coAuthor?: SourceControlCommitIdentity;
	changes: readonly SourceControlChange[];
}

export interface OpenChangeRequestResult {
	verification?: CommitVerification;
	number: number;
	/** HTTPS browser URL for the provider's pull request, merge request, or equivalent. */
	url: string;
	headBranch: string;
	headCommit: string;
}

export interface UpdateChangeRequestInput {
	preparation?: PreparationCheckpoint;
	/** Provider-specific repository coordinate from the synced source revision. */
	repository: string;
	/** Branch and commit against which the change request was originally opened. */
	baseBranch: string;
	baseCommit: string;
	/** Previously published change request whose provider branch should be updated. */
	changeRequest: OpenChangeRequestResult;
	title: string;
	body: string;
	/** Person whose workspace edits produced the commit. The provider keeps its integration as committer. */
	coAuthor?: SourceControlCommitIdentity;
	changes: readonly SourceControlChange[];
}

export const SOURCE_CONTROL_PUBLISH_STAGES = [
	'auth',
	'installation',
	'branch',
	'push',
	'pr',
] as const;

export type SourceControlPublishStage = (typeof SOURCE_CONTROL_PUBLISH_STAGES)[number];

export const SOURCE_CONTROL_PUBLISH_CONDITIONS = ['branch_deleted', 'branch_changed'] as const;

export type SourceControlPublishCondition = (typeof SOURCE_CONTROL_PUBLISH_CONDITIONS)[number];

export interface SourceControlPublishFailure {
	provider: string;
	stage: SourceControlPublishStage;
	condition?: SourceControlPublishCondition;
	/** HTTP status returned by the source-control provider. */
	status?: string | number;
}

const sourceControlPublishFailures = new WeakMap<Error, SourceControlPublishFailure>();

export function markSourceControlPublishFailure(
	error: unknown,
	failure: SourceControlPublishFailure,
): Error {
	const annotated =
		error instanceof Error ? error : new Error('Source control failed', { cause: error });
	const current = sourceControlPublishFailures.get(annotated);
	const merged = { ...failure, ...current };
	if (current?.condition === undefined && failure.condition !== undefined) {
		merged.condition = failure.condition;
	}
	if (current?.status === undefined && failure.status !== undefined) {
		merged.status = failure.status;
	}
	if (merged.condition === undefined) delete merged.condition;
	if (merged.status === undefined) delete merged.status;
	sourceControlPublishFailures.set(annotated, merged);
	return annotated;
}

export function sourceControlPublishFailure(
	error: unknown,
): SourceControlPublishFailure | undefined {
	return error instanceof Error ? sourceControlPublishFailures.get(error) : undefined;
}

export interface WorkingBranchInspection {
	/** Null only when the branch does not exist; provider failures must throw. */
	headCommit: string | null;
	/** True only when the inspected head equals or descends from the requested commit. */
	containsCommit: boolean;
	changeRequest?: {
		number: number;
		url: string;
		state: 'open' | 'closed' | 'merged';
		headBranch: string;
		/** The PR's observed head when the provider reads the PR separately from the branch. */
		headCommit?: string;
		baseBranch: string;
	};
}

const page = z.number().int().positive().max(2147483647).default(1);
const commit = z
	.string()
	.regex(/^[a-f0-9]{40}$/i)
	.describe('Commit SHA from the branches listing.');
const directory = z.strictObject({
	operation: z.literal('directory'),
	path: z.string().default(''),
});

export const RepositoryNavigationSchema = z.union([
	z.object({ operation: z.literal('branches'), page }),
	directory.extend({ commit, page }),
	directory.extend({ branch: z.string().min(1), page: z.literal(1).default(1) }),
]);
export type RepositoryNavigation = z.infer<typeof RepositoryNavigationSchema>;

export const RepositorySelectionSchema = z.union([
	...RepositoryNavigationSchema.options,
	z.object({
		operation: z.literal('dependencies'),
		commit,
		root_path: z.string().default(''),
		entry_notebook: z.string().min(1),
	}),
]);
export type RepositorySelection = z.infer<typeof RepositorySelectionSchema>;

export type RepositoryBrowseResult =
	| { branches: SourceRefSuggestion[]; next_page: number | null }
	| {
			commit: string;
			path: string;
			entries: { name: string; type: 'directory' | 'file' | 'symlink' | 'submodule' }[];
			next_page: number | null;
			truncated: boolean;
	  }
	| { pyproject: DependencyInspection; entry: DependencyInspection };

export interface DependencyInspection {
	dependency_count?: number;
	path: string;
	status: 'missing' | 'too_large' | 'unsupported' | 'no_metadata' | 'invalid' | 'inspected';
	warnings: string[];
}

export const MAX_REPOSITORY_FILE_BYTES = 256 * 1024;

export type RepositoryFileResult =
	| { status: 'ok'; bytes: Uint8Array }
	| { status: 'missing' | 'unsupported' | 'too_large' };

export interface RepositoryReader {
	browse(input: {
		repository: string;
		selection: RepositorySelection;
		signal?: AbortSignal;
	}): Promise<RepositoryBrowseResult>;
	/** Read a regular file at a full commit without following links or fetching a checkout. */
	readFile(input: {
		repository: string;
		commit: string;
		path: string;
		signal?: AbortSignal;
	}): Promise<RepositoryFileResult>;
}

export interface WorkingBranchWriter {
	browse?: RepositoryReader['browse'];
	/** Existing refs are a conflict, even when they point at fromCommit. */
	createBranch(input: {
		repository: string;
		branch: string;
		fromCommit: string;
	}): Promise<{ commit: string }>;
	/** Prepares immutable Git objects. Signed preparation may change only its checkpoint-owned temporary ref; never the target branch. */
	prepareCommit(input: {
		preparation?: PreparationCheckpoint;
		repository: string;
		parentCommit: string;
		message: string;
		coAuthor?: SourceControlCommitIdentity;
		changes: readonly SourceControlChange[];
	}): Promise<{
		commit: string;
		verification?: CommitVerification;
	}>;
	/** Exact expected-head compare-and-swap; never allows non-fast-forward updates. */
	advanceBranch(input: {
		repository: string;
		branch: string;
		expectedHead: string;
		commit: string;
	}): Promise<{ commit: string }>;
	openBranchChangeRequest(input: {
		repository: string;
		expectedHeadCommit?: string;
		headBranch: string;
		baseBranch: string;
		title: string;
		body: string;
		draft: boolean;
	}): Promise<OpenChangeRequestResult>;
	/**
	 * Search by head branch when no change-request number is supplied, even if the ref is missing.
	 * A returned change request must have headBranch equal to the inspected branch.
	 * Reject an explicit number that belongs to a different head branch.
	 */
	inspectBranch(input: {
		repository: string;
		branch: string;
		commit?: string;
		changeRequestNumber?: number;
	}): Promise<WorkingBranchInspection>;
}

export interface SourceControlPublisher {
	/** Stable id stored on source revisions, such as `github` or `gitlab`. */
	readonly provider: string;
	readonly workingBranches?: WorkingBranchWriter;
	cleanupPreparation?(input: {
		repository: string;
		preparation: SignedPreparation;
	}): Promise<boolean>;
	openChangeRequest(input: OpenChangeRequestInput): Promise<OpenChangeRequestResult>;
	/** Update an existing open change request, when supported by the provider. */
	updateChangeRequest?(input: UpdateChangeRequestInput): Promise<OpenChangeRequestResult>;
}

export interface SourceBranchHead {
	/** Full commit SHA at the branch tip. */
	commit: string;
}

export interface SourceWorkspaceFile {
	/** Path relative to the requested root path. */
	path: string;
	bytes: Uint8Array;
}

/** Maximum number of materialized files accepted in a pull source's `.git` directory. */
export const MAX_GIT_DIRECTORY_FILES = 1000;

/** Maximum cumulative size of a pull source's materialized `.git` directory. */
export const MAX_GIT_DIRECTORY_BYTES = 100 * 1024 * 1024;

/** Maximum cumulative size of Git protocol responses for one fetch. */
export const MAX_GIT_FETCH_BYTES = MAX_WORKSPACE_FILE_BYTES;

/** Maximum file count after the fetched Git objects are expanded into a checkout. */
export const MAX_GIT_EXPANDED_FILES = 1000;

/** Maximum byte count after the fetched Git objects are expanded into a checkout. */
export const MAX_GIT_EXPANDED_BYTES = 100 * 1024 * 1024;

export class GitDirectoryLimitTracker {
	private fileCount = 0;
	private totalBytes = 0;

	add(path: string, size: number): void {
		if (!Number.isSafeInteger(size) || size < 0 || size > MAX_WORKSPACE_FILE_BYTES) {
			throw new BadRequestError(
				`Git directory file exceeds the ${MAX_WORKSPACE_FILE_BYTES}-byte limit: ${path}`,
			);
		}
		if (this.fileCount + 1 > MAX_GIT_DIRECTORY_FILES) {
			throw new BadRequestError(`Git directory exceeds the ${MAX_GIT_DIRECTORY_FILES}-file limit`);
		}
		if (this.totalBytes + size > MAX_GIT_DIRECTORY_BYTES) {
			throw new BadRequestError(`Git directory exceeds the ${MAX_GIT_DIRECTORY_BYTES}-byte limit`);
		}
		this.fileCount += 1;
		this.totalBytes += size;
	}
}

export function assertGitDirectoryLimits(files: readonly SourceWorkspaceFile[]): void {
	const limits = new GitDirectoryLimitTracker();
	for (const file of files) limits.add(file.path, file.bytes.byteLength);
}

export interface SourceRefSuggestion {
	value: string;
	commit: string;
	label: string;
}

export interface SourcePullRequest {
	number: number;
	state: 'open' | 'closed';
	branch: string;
	commit: string;
	sameRepository: boolean;
}

/** The read side of a provider: resolve branch heads and fetch workspace trees. */
export interface SourceReadOptions {
	signal?: AbortSignal;
}

export interface SourceControlReader {
	/** Same id namespace as `SourceControlPublisher` (`github`, `gitlab`, …). */
	readonly provider: string;
	/**
	 * Whether this reader can serve the repository coordinate. Provider ids are
	 * host-detected, so a provider match is not enough — e.g. the GitHub App
	 * serves a configured host, while another GitHub Enterprise repository carries the
	 * same `github` id. Unsupported repositories stay push-only.
	 */
	supportsRepository(repository: string): boolean;
	/** GitHub App readers expose this capability; other Git readers cannot publish previews. */
	readonly previews?: boolean;
	listBranches?(
		repository: string,
		query: string,
		options?: SourceReadOptions,
	): Promise<SourceRefSuggestion[]>;
	listCommits?(
		repository: string,
		query: string,
		options?: SourceReadOptions,
	): Promise<SourceRefSuggestion[]>;
	resolveCommit?(
		repository: string,
		commit: string,
		options?: SourceReadOptions,
	): Promise<SourceBranchHead>;
	getPullRequest?(
		repository: string,
		number: number,
		options?: SourceReadOptions,
	): Promise<SourcePullRequest>;
	/** Resolve the current tip of a branch. */
	getBranchHead(
		repository: string,
		branch: string,
		options?: SourceReadOptions,
	): Promise<SourceBranchHead>;
	/**
	 * Fetch the tree under `rootPath` at `commit` as workspace files.
	 * Implementations MUST enforce the same caps as archive ingest (file count,
	 * per-file bytes, total bytes) and skip symlinks/specials, so pull-created
	 * versions are never laxer than push-created ones.
	 */
	fetchWorkspace(
		repository: string,
		commit: string,
		rootPath: string,
		options?: SourceReadOptions,
	): Promise<SourceWorkspaceFile[]>;
	/**
	 * Materialize a credential-free Git directory for the exact commit. Paths
	 * are relative to `.git`; the returned object database must resolve commit.
	 * Implementations MUST enforce `MAX_GIT_DIRECTORY_FILES`,
	 * `MAX_WORKSPACE_FILE_BYTES` per entry, and `MAX_GIT_DIRECTORY_BYTES` on the
	 * materialized output before buffering file bodies. Implementations MUST also
	 * enforce `MAX_GIT_FETCH_BYTES` across all protocol responses and
	 * `MAX_GIT_EXPANDED_FILES`/`MAX_GIT_EXPANDED_BYTES` after pack expansion.
	 */
	fetchGitDirectory?(
		repository: string,
		commit: string,
		branch: string,
		options?: SourceReadOptions,
	): Promise<SourceWorkspaceFile[]>;
}

/** Server-side source-control capabilities configured for this deployment. */
export interface SourceControlRegistry {
	readonly workingBranchesEnabled?: boolean;
	workingBranchProviders?(): readonly string[];
	/** Required for notebook moves involving a recognized provider; moves fail closed without it. */
	assertRepositoryAllowed?(provider: string, repository: string, projectId: ProjectId): void;
	readonly repositoryHosts?: GitProviderHosts;
	getPublisher(
		provider: string,
		projectId?: ProjectId,
		actor?: PublicationActor,
	): SourceControlPublisher | undefined;
	publicationActor?(provider: string, userId: UserId): Promise<PublicationActor>;
	/** Resolve a fresh connected account for one operation. Never substitute installation access. */
	getUserRepositoryReader?(
		provider: string,
		projectId: ProjectId,
		userId: UserId,
	): Promise<RepositoryReader | undefined>;
	getReader(provider: string, projectId?: ProjectId): SourceControlReader | undefined;
	/** Provider ids that can publish change requests. */
	publisherProviders(): readonly string[];
	/** Provider ids that can serve server-initiated pull sync. */
	readerProviders(): readonly string[];
	/** Provider ids that can create pull-mode sources with a real Git working tree. */
	pullSourceProviders(): readonly string[];
}
