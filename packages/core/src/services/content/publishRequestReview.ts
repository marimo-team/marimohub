import { ConflictError, NotFoundError } from '../../errors';
import { paths } from '../../paths';
import { proposalRepositoryPath } from './proposalUtils';
import type { Bucket, BucketObjectBody } from '../../ports/bucket';
import type { SandboxInstance } from '../../ports/sandbox';
import type { ProposalId } from '../../ids';
import type { Session, GitSource, ProposalChange } from '../../schema';
import { decodeUtf8PreservingBom } from '../../text';
import type { NotebookProposalService } from './NotebookProposalService';
import type { WorkingBranchService } from './WorkingBranchService';
import {
	captureProposalChanges,
	captureWorkingBranchChanges,
	computeChangesDigest,
	readVerifiedChange,
} from './proposalCapture';
import type { CapturedProposalChange } from './proposalCapture';

const MAX_FILE_BYTES = 256 * 1024;
const MAX_REVIEW_BYTES = 4 * 1024 * 1024;
const BATCH_SIZE = 16;

function fileText(bytes: Uint8Array) {
	if (bytes.includes(0)) return null;
	try {
		return decodeUtf8PreservingBom(bytes, { fatal: true });
	} catch {
		return null;
	}
}

type ContentChange = Exclude<ProposalChange, { operation: 'delete' }>;
interface ReviewFile {
	path: string;
	operation: ProposalChange['operation'];
	before: string | null;
	after: string | null;
	sha256?: string;
}

export async function readPublishReviewFiles(input: {
	changes: CapturedProposalChange[];
	getBaseline: (path: string) => Promise<BucketObjectBody | null>;
	readAfter: (change: ContentChange, index: number) => Promise<Uint8Array>;
}) {
	const files: ReviewFile[] = [];
	let remaining = MAX_REVIEW_BYTES;
	for (let start = 0; start < input.changes.length; start += BATCH_SIZE) {
		const batch = input.changes.slice(start, start + BATCH_SIZE);
		const baselines = await Promise.all(
			batch.map(async ({ change }) => {
				const afterSize = change.operation === 'delete' ? 0 : change.size_bytes;
				if (
					!remaining ||
					change.operation === 'add' ||
					afterSize > Math.min(remaining, MAX_FILE_BYTES)
				)
					return;
				const object = await input.getBaseline(change.path);
				if (!object) throw new ConflictError('Review baseline has expired');
				return object;
			}),
		);
		const previews = batch.map(async ({ change, content }, i) => {
			const { path, operation } = change;
			const baseline = baselines[i];
			const file: ReviewFile = {
				path,
				operation,
				before: operation === 'add' ? '' : null,
				after: operation === 'delete' ? '' : null,
				sha256: operation === 'delete' ? undefined : change.sha256,
			};
			const beforeSize = baseline?.size ?? 0;
			const afterSize = operation === 'delete' ? 0 : change.size_bytes;
			if (
				(operation !== 'add' && !baseline) ||
				Math.max(beforeSize, afterSize) > MAX_FILE_BYTES ||
				beforeSize + afterSize > remaining
			)
				return file;
			// Reserve both sides in manifest order before yielding to storage.
			remaining -= beforeSize + afterSize;
			if (baseline) file.before = fileText(await baseline.bytes());
			if (operation !== 'delete')
				file.after = fileText(content ?? (await input.readAfter(change, start + i)));
			return file;
		});
		files.push(...(await Promise.all(previews)));
	}
	return files;
}

interface ReviewDependencies {
	bucket: Bucket;
	services: { proposals: NotebookProposalService; workingBranches: WorkingBranchService };
}

export async function inspectPublishRequest(
	{ bucket, services: { proposals, workingBranches } }: ReviewDependencies,
	{
		session,
		source,
		sandbox,
		workdir,
		proposalId,
	}: {
		session: Session;
		source: GitSource;
		sandbox: SandboxInstance;
		workdir: string;
		/** Present when loading a submitted request for review. */
		proposalId?: ProposalId;
	},
) {
	const { project_id: pid, notebook_id: nid, publish_draft: draft } = session;
	const notebook = paths.project(pid).notebook(nid);
	const reviewer = draft?.reviewer;
	const saved =
		proposalId && reviewer && source.working_branch
			? await workingBranches.getCapturedSaveForReview(
					session,
					draft.save_reviewer ?? reviewer,
					draft.id,
				)
			: undefined;
	const proposal =
		proposalId && reviewer && !source.working_branch
			? await proposals.getProposal(pid, nid, proposalId).catch((error: unknown) => {
					if (!(error instanceof NotFoundError)) throw error;
				})
			: undefined;
	const version =
		saved?.versionId ??
		proposal?.proposal.base_version_id ??
		(source.working_branch ? session.working_branch_version_id : undefined) ??
		session.source_version_id;
	if (!version) throw new ConflictError('Session has no source baseline');
	const { revision, layout } = await proposals.resolveWorkspace(workdir, pid, nid, version, source);
	if (revision.provider !== 'github')
		throw new ConflictError('Personal publication requires GitHub');
	const base = notebook.version(version);
	const changes =
		saved?.changes ??
		proposal?.proposal.changes.map((change) => ({ change })) ??
		(source.working_branch
			? await captureWorkingBranchChanges(bucket, sandbox, layout, base, undefined, true)
			: await captureProposalChanges(bucket, sandbox, layout, base, revision, true)
		).changes;
	if (!source.working_branch && changes.length === 0)
		throw new ConflictError('The workspace has no changes');
	const digest = await computeChangesDigest(
		version,
		changes.map(({ change }) => change),
	);
	if (proposalId && digest !== draft?.digest)
		throw new ConflictError(
			'Workspace changed. Run marimohub publish again to review the current changes.',
		);
	const files = proposalId
		? await readPublishReviewFiles({
				changes,
				getBaseline: (path) => bucket.get(base.workspaceFile(path)),
				readAfter: (change, index) =>
					proposal
						? proposals.readChangeContent(notebook.proposal(proposalId), index, change)
						: readVerifiedChange(sandbox, layout.gitRoot, {
								...change,
								path: proposalRepositoryPath(layout.rootPath, change.path),
							}),
			})
		: [];
	return { digest, revision, files };
}
