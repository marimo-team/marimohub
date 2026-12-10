import { pullSourceRootPath, sandboxWorkspaceLayout } from '../runtime/workspaceLayout';
import type { PreparationCheckpoint } from '../../sourceControlPublication';
import { copyMovePrefix, moveJson } from './moveObjects';
import { forEachConcurrentUntilFailure } from '../../async';
import { Millis } from '../../duration';
import {
	ConflictError,
	ForbiddenError,
	NotFoundError,
	PreconditionFailedError,
	ProposalRetryRequiredError,
	UnavailableError,
} from '../../errors';
import { createProposalId } from '../../ids';
import type { NotebookId, ProjectId, ProposalId, UserId, VersionId } from '../../ids';
import { paths } from '../../paths';
import type { ProposalPaths } from '../../paths';
import { logOperationalError } from '../../operationalLog';
import type { Bucket } from '../../ports/bucket';
import { noopMetrics } from '../../ports/metrics';
import type { Metrics } from '../../ports/metrics';
import type {
	VerifiedCommitStore,
	OpenChangeRequestResult,
	SourceControlChange,
	SourceControlCommitIdentity,
	SourceControlPublisher,
	SourceControlRegistry,
} from '../../ports/sourceControl';
import {
	markSourceControlPublishFailure,
	sourceControlPublishFailure,
} from '../../ports/sourceControl';
import type { SandboxInstance } from '../../ports/sandbox';
import {
	NotebookProposalSchema,
	ChangeRequestPublicationSchema,
	parseStored,
	ProposalPayloadMarkerSchema,
	ProposalPublicationSchema,
	readStored,
	VersionSchema,
} from '../../schema';
import type {
	GitSource,
	ProposalChange,
	GitSourceRevision,
	NotebookProposal,
	ProposalPayloadMarker,
	ProposalPublication,
	Session,
} from '../../schema';
import { mutateObject } from '../catalog/cas';
import { deleteByPrefix, listAllObjects } from '../catalog/storage';
import { sessionMode } from '../runtime/sessionState';
import { metricsObserver, saga } from '../../saga';
import { captureProposalChanges } from './proposalCapture';
import {
	proposalChangesEqual,
	proposalRepositoryPath,
	proposalSha256,
	proposalsShareChangeRequest,
} from './proposalUtils';

export const DEFAULT_PROPOSAL_PAYLOAD_RETENTION_MS = Millis.hours(24);
export const DEFAULT_PROPOSAL_PAYLOAD_SWEEP_GRACE_MS = Millis.hours(1);
const PUBLICATION_LEASE_MS = 120_000;
const PUBLICATION_LEASE_RENEW_BELOW_MS = 60_000;

export interface CaptureProposalInput {
	projectId: ProjectId;
	notebookId: NotebookId;
	proposalId?: ProposalId;
	session: Session;
	sandbox: SandboxInstance;
	workdir: string;
	/** Directory holding `.git` when the session runs from a subtree of the checkout. */
	gitRoot?: string;
	author: UserId;
	targetProposalId?: ProposalId;
	branchProposalId?: ProposalId;
	resolvedSourceRevision?: NotebookProposal['source'];
	legacySourceRevision?: GitSourceRevision;
}

export interface CaptureProposalResult {
	proposal: NotebookProposal;
	created: boolean;
	publicationState: ProposalPublication['state'];
}

export interface PublishProposalChangeRequestInput {
	verifiedCommits?: VerifiedCommitStore;
	actor?: UserId;
	authorize?: () => Promise<void>;
	projectId: ProjectId;
	notebookId: NotebookId;
	proposalId: ProposalId;
	publisher?: SourceControlPublisher;
	title: string;
	body: string;
	coAuthor?: SourceControlCommitIdentity;
	preparation?: PreparationCheckpoint;
	checkPublication?: () => Promise<void>;
}

export interface NotebookProposalRecord {
	proposal: NotebookProposal;
	publication: ProposalPublication;
}

export interface PruneExpiredProposalPayloadsOptions {
	nowMs?: number;
}

interface PublishedChangeRequestTarget {
	rootHeadCommit: string;
	rootProposalId: ProposalId;
	changeRequest: OpenChangeRequestResult;
	observedHeadCommits: ReadonlySet<string>;
}

export class NotebookProposalService {
	async finishMove(source: ProjectId, nid: NotebookId, bucket = this.bucket): Promise<void> {
		await deleteByPrefix(bucket, paths.proposalPayloadMarkersForNotebook(source, nid));
	}

	async copyForMove(source: ProjectId, destination: ProjectId, nid: NotebookId): Promise<void> {
		await copyMovePrefix(
			this.bucket,
			`${paths.project(source).notebook(nid).base}/proposals/`,
			`${paths.project(destination).notebook(nid).base}/proposals/`,
		);
		await copyMovePrefix(
			this.bucket,
			paths.proposalPayloadMarkersForNotebook(source, nid),
			paths.proposalPayloadMarkersForNotebook(destination, nid),
			{
				transform: (_key, bytes) =>
					moveJson(bytes, (marker) => ({ ...marker, project_id: destination })),
			},
		);
	}

	constructor(
		private readonly bucket: Bucket,
		private readonly metrics: Metrics = noopMetrics,
		private readonly sourceControl?: SourceControlRegistry,
	) {}

	async resolveSourceRevision(
		projectId: ProjectId,
		notebookId: NotebookId,
		versionId: VersionId,
		legacySourceRevision?: GitSourceRevision,
	): Promise<NotebookProposal['source']> {
		const base = paths.project(projectId).notebook(notebookId).version(versionId);
		const versionObject = await this.bucket.get(base.meta);
		if (!versionObject) throw new NotFoundError(`Version ${versionId} not found`);
		const version = await readStored(VersionSchema, versionObject, base.meta);
		const source = version.git_source ?? legacySourceRevision;
		if (!source) {
			throw new ConflictError(
				'The session source version predates repository provenance tracking; restart from the latest synced version',
			);
		}
		if (source.commit !== version.commit) {
			throw new ConflictError('The session source revision is missing repository coordinates');
		}
		const provider = source.provider;
		if (!provider) {
			throw new ConflictError(
				'The session repository host has no recognized source-control provider',
			);
		}
		return { ...source, provider };
	}

	async resolveWorkspace(
		workdir: string,
		pid: ProjectId,
		nid: NotebookId,
		version: VersionId,
		source: GitSource,
	) {
		const { provider, repo, branch, root_path, entry_notebook, commit } = source;
		const revision = await this.resolveSourceRevision(
			pid,
			nid,
			version,
			version === source.current_version_id && provider && commit
				? { provider, repo, branch, root_path, entry_notebook, commit }
				: undefined,
		);
		// The sandbox follows the captured revision, even after a root-path settings change.
		const layout = sandboxWorkspaceLayout(
			workdir,
			pullSourceRootPath({ sync_mode: source.sync_mode, root_path: revision.root_path }),
		);
		return { revision, layout };
	}

	async captureProposal(input: CaptureProposalInput): Promise<NotebookProposal> {
		return (await this.captureProposalWithOutcome(input)).proposal;
	}

	async captureProposalWithOutcome(input: CaptureProposalInput): Promise<CaptureProposalResult> {
		const { session } = input;
		if (input.proposalId) {
			try {
				const { proposal, publication } = await this.getProposal(
					input.projectId,
					input.notebookId,
					input.proposalId,
				);
				this.assertProposalRetry(proposal, input);
				if (publication.state === 'published') {
					this.recordCaptureReuse(proposal, publication.state);
					return { proposal, created: false, publicationState: publication.state };
				}
				this.assertPayloadNotExpired(proposal);
				if (await this.hasCompletePayload(input.projectId, input.notebookId, proposal)) {
					this.recordCaptureReuse(proposal, publication.state);
					return { proposal, created: false, publicationState: publication.state };
				}
			} catch (error) {
				if (!(error instanceof NotFoundError)) throw error;
			}
		}
		if (
			session.project_id !== input.projectId ||
			session.notebook_id !== input.notebookId ||
			session.status !== 'running' ||
			sessionMode(session) !== 'edit' ||
			session.ephemeral
		) {
			throw new ConflictError('Only a running persistent editor session can open a proposal');
		}
		if (!session.source_version_id) {
			throw new ConflictError('The session has no synced source revision');
		}

		const notebook = paths.project(input.projectId).notebook(input.notebookId);
		const base = notebook.version(session.source_version_id);
		const source =
			input.resolvedSourceRevision ??
			(await this.resolveSourceRevision(
				input.projectId,
				input.notebookId,
				session.source_version_id,
				input.legacySourceRevision,
			));

		const capturedChanges = await captureProposalChanges(
			this.bucket,
			input.sandbox,
			{ workdir: input.workdir, gitRoot: input.gitRoot ?? input.workdir },
			base,
			source,
		);
		if (capturedChanges.changes.length === 0) {
			throw new ConflictError('The notebook workspace has no changes');
		}

		const proposalId = input.proposalId ?? createProposalId();
		const createdAt = new Date().toISOString();
		const changes = capturedChanges.changes.map(({ change }) => change);
		const proposal: NotebookProposal = {
			schema_version: 1,
			proposal_id: proposalId,
			notebook_id: input.notebookId,
			session_id: session.session_id,
			author: input.author,
			created_at: createdAt,
			base_version_id: session.source_version_id,
			capture_strategy: capturedChanges.strategy,
			source,
			target_proposal_id: input.targetProposalId,
			branch_proposal_id: input.branchProposalId,
			changes,
		};
		const proposalPaths = notebook.proposal(proposalId);
		let captured = proposal;
		let created = true;
		let publicationState: ProposalPublication['state'] = 'pending';
		await saga(metricsObserver(this.metrics, 'saga.notebook_proposal_capture'))
			.step('write_proposal', async () => {
				try {
					await this.bucket.put(proposalPaths.meta, JSON.stringify(proposal), {
						onlyIfNotExists: true,
					});
				} catch (error) {
					if (!(error instanceof PreconditionFailedError)) throw error;
					created = false;
					const existing = await this.bucket.get(proposalPaths.meta);
					if (!existing) throw new ConflictError('Proposal capture raced with another request');
					captured = await readStored(NotebookProposalSchema, existing, proposalPaths.meta);
					this.assertProposalRetry(captured, input);
				}

				if (
					captured.capture_strategy !== capturedChanges.strategy ||
					!proposalChangesEqual(captured.changes, changes)
				) {
					throw new ConflictError(
						'The idempotency key is already capturing different workspace content',
					);
				}

				const markerPath = paths.proposalPayloadMarker(
					input.projectId,
					input.notebookId,
					proposalId,
				);
				this.assertPayloadNotExpired(captured);
				const changeIndexes = captured.changes.flatMap((change, index) =>
					change.operation === 'delete' ? [] : [index],
				);
				const payloadMarker: ProposalPayloadMarker = {
					schema_version: 1,
					proposal_id: captured.proposal_id,
					project_id: input.projectId,
					notebook_id: input.notebookId,
					expires_at: new Date(
						Date.parse(captured.created_at) + DEFAULT_PROPOSAL_PAYLOAD_RETENTION_MS,
					).toISOString(),
					change_indexes: changeIndexes,
				};
				try {
					await this.bucket.put(markerPath, JSON.stringify(payloadMarker), {
						onlyIfNotExists: true,
					});
				} catch (error) {
					if (!(error instanceof PreconditionFailedError)) throw error;
					const existing = await this.bucket.get(markerPath);
					if (!existing)
						throw new ConflictError('Proposal retention marker raced with another request');
					const marker = await readStored(ProposalPayloadMarkerSchema, existing, markerPath);
					if (
						marker.proposal_id !== captured.proposal_id ||
						marker.project_id !== input.projectId ||
						marker.notebook_id !== input.notebookId ||
						marker.expires_at !== payloadMarker.expires_at ||
						marker.change_indexes.length !== payloadMarker.change_indexes.length ||
						marker.change_indexes.some(
							(index, position) => index !== payloadMarker.change_indexes[position],
						)
					) {
						throw new ConflictError('Proposal retention marker does not match the proposal');
					}
				}

				await forEachConcurrentUntilFailure({
					items: capturedChanges.changes,
					concurrency: 16,
					run: async ({ change, content }, index) => {
						if (change.operation === 'delete') return;
						if (!content)
							throw new ConflictError(`Captured proposal change ${index} has no content`);
						try {
							await this.bucket.put(proposalPaths.change(index), content, {
								onlyIfNotExists: true,
							});
						} catch (error) {
							if (!(error instanceof PreconditionFailedError)) throw error;
							const existing = await this.bucket.get(proposalPaths.change(index));
							if (!existing) throw new ConflictError('Proposal content raced with another request');
							const bytes = await existing.bytes();
							if (
								bytes.byteLength !== change.size_bytes ||
								(await proposalSha256(bytes)) !== change.sha256
							) {
								throw new UnavailableError('Stored proposal content failed its integrity check');
							}
						}
					},
				});

				const publication: ProposalPublication = {
					state: 'pending',
					publication_actor: await this.sourceControl?.publicationActor?.(
						captured.source.provider,
						input.author,
					),
					updated_at: captured.created_at,
				};
				try {
					await this.bucket.put(proposalPaths.publication, JSON.stringify(publication), {
						onlyIfNotExists: true,
					});
				} catch (error) {
					if (!(error instanceof PreconditionFailedError)) throw error;
					const existing = await this.bucket.get(proposalPaths.publication);
					if (!existing) throw new ConflictError('Proposal state raced with another request');
					publicationState = (
						await readStored(ProposalPublicationSchema, existing, proposalPaths.publication)
					).state;
				}
			})
			.run();
		if (created) {
			const provider = captured.source.provider;
			this.metrics.increment('change_requests.captured', 1, { provider });
			this.metrics.histogram?.(
				'change_requests.capture_size_bytes',
				captured.changes.reduce(
					(total, change) => total + (change.operation === 'delete' ? 0 : change.size_bytes),
					0,
				),
				{ provider },
			);
		} else {
			this.recordCaptureReuse(captured, publicationState);
		}
		return { proposal: captured, created, publicationState };
	}

	private recordCaptureReuse(
		proposal: NotebookProposal,
		state: ProposalPublication['state'],
	): void {
		this.metrics.increment('change_requests.reused', 1, {
			provider: proposal.source.provider,
			state,
		});
	}

	private assertProposalRetry(proposal: NotebookProposal, input: CaptureProposalInput): void {
		if (proposal.session_id !== input.session.session_id || proposal.author !== input.author) {
			throw new ConflictError('The idempotency key belongs to a different proposal');
		}
		if (
			proposal.notebook_id !== input.notebookId ||
			proposal.base_version_id !== input.session.source_version_id ||
			proposal.target_proposal_id !== input.targetProposalId
		) {
			throw new ConflictError('The idempotency key belongs to a different source revision');
		}
	}

	private assertPayloadNotExpired(proposal: NotebookProposal): void {
		const expiresAt = Date.parse(proposal.created_at) + DEFAULT_PROPOSAL_PAYLOAD_RETENTION_MS;
		if (Date.now() >= expiresAt) {
			throw new ProposalRetryRequiredError(
				'The proposal payload expired; retry with a new idempotency key',
			);
		}
	}

	async pruneExpiredPayloads(options?: PruneExpiredProposalPayloadsOptions): Promise<number> {
		const nowMs = options?.nowMs ?? Date.now();
		if (!Number.isFinite(nowMs)) throw new RangeError('nowMs must be finite');
		const markers = await listAllObjects(this.bucket, paths.proposalPayloadMarkersPrefix);
		let pruned = 0;
		for (const listed of markers) {
			try {
				const object = await this.bucket.get(listed.key);
				if (!object) continue;
				const marker = await readStored(ProposalPayloadMarkerSchema, object, listed.key);
				if (Date.parse(marker.expires_at) + DEFAULT_PROPOSAL_PAYLOAD_SWEEP_GRACE_MS > nowMs) {
					continue;
				}
				const proposalPaths = paths
					.project(marker.project_id)
					.notebook(marker.notebook_id)
					.proposal(marker.proposal_id);
				const publicationObject = await this.bucket.get(proposalPaths.publication);
				const publication = publicationObject
					? await readStored(
							ProposalPublicationSchema,
							publicationObject,
							proposalPaths.publication,
						)
					: undefined;
				const preparation = publication?.signed_preparation;
				if (preparation && !preparation.cleaned) {
					if (publication?.publication_lease && publication.publication_lease.until > nowMs)
						continue;
					const record = await this.getProposal(
						marker.project_id,
						marker.notebook_id,
						marker.proposal_id,
					);
					const publisher = this.sourceControl?.getPublisher(
						record.proposal.source.provider,
						marker.project_id,
					);
					if (
						!(await publisher?.cleanupPreparation?.({
							repository: record.proposal.source.repo,
							preparation,
						}))
					)
						continue;
					await mutateObject(
						this.bucket,
						proposalPaths.publication,
						(raw) => parseStored(ProposalPublicationSchema, raw, proposalPaths.publication),
						(value) => {
							if (
								value.signed_preparation?.branch !== preparation.branch ||
								(value.publication_lease && value.publication_lease.until > nowMs)
							)
								return null;
							return {
								...value,
								signed_preparation: { ...value.signed_preparation, cleaned: true },
							};
						},
					);
				}
				if (marker.change_indexes.length > 0) {
					await this.bucket.delete(
						marker.change_indexes.map((index) => proposalPaths.change(index)),
					);
				}
				await this.bucket.delete(listed.key);
				pruned++;
			} catch (error) {
				logOperationalError(
					'proposal_payload_prune_failed',
					{ operation: 'proposal.payload_prune', object: listed.key },
					error,
				);
			}
		}
		if (pruned > 0) this.metrics.increment('maintenance.proposal_payloads_pruned', pruned);
		this.metrics.gauge('proposal_payloads.count', markers.length - pruned);
		return pruned;
	}

	async getProposal(
		projectId: ProjectId,
		notebookId: NotebookId,
		proposalId: ProposalId,
	): Promise<NotebookProposalRecord> {
		const proposalPaths = paths.project(projectId).notebook(notebookId).proposal(proposalId);
		const [proposalObject, publicationObject] = await Promise.all([
			this.bucket.get(proposalPaths.meta),
			this.bucket.get(proposalPaths.publication),
		]);
		if (!proposalObject || !publicationObject) {
			throw new NotFoundError(`Proposal ${proposalId} not found`);
		}
		const [proposal, publication] = await Promise.all([
			readStored(NotebookProposalSchema, proposalObject, proposalPaths.meta),
			readStored(ProposalPublicationSchema, publicationObject, proposalPaths.publication),
		]);
		return { proposal, publication };
	}

	async readChangeContent(
		proposal: ProposalPaths,
		index: number,
		change: Exclude<ProposalChange, { operation: 'delete' }>,
	) {
		const object = await this.bucket.get(proposal.change(index));
		if (!object) throw new NotFoundError(`Proposal change ${index} not found`);
		const content = await object.bytes();
		if (
			content.byteLength !== change.size_bytes ||
			(await proposalSha256(content)) !== change.sha256
		) {
			throw new UnavailableError(`Proposal change ${index} failed its integrity check`);
		}
		return content;
	}

	async getReusableProposal(
		projectId: ProjectId,
		notebookId: NotebookId,
		proposalId: ProposalId,
	): Promise<NotebookProposalRecord | undefined> {
		const record = await this.getProposal(projectId, notebookId, proposalId);
		if (record.publication.state === 'published') {
			this.recordCaptureReuse(record.proposal, record.publication.state);
			return record;
		}
		const { proposal } = record;
		this.assertPayloadNotExpired(proposal);
		if (!(await this.hasCompletePayload(projectId, notebookId, proposal))) return undefined;
		this.recordCaptureReuse(proposal, record.publication.state);
		return record;
	}

	private async hasCompletePayload(
		projectId: ProjectId,
		notebookId: NotebookId,
		proposal: NotebookProposal,
	): Promise<boolean> {
		const proposalPaths = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(proposal.proposal_id);
		const payloadExists = await Promise.all(
			proposal.changes.map(async (change, index) =>
				change.operation === 'delete' ? true : this.bucket.head(proposalPaths.change(index)),
			),
		);
		return payloadExists.every(Boolean);
	}

	async publishChangeRequest(
		input: PublishProposalChangeRequestInput,
	): Promise<OpenChangeRequestResult> {
		const record = await this.getProposal(input.projectId, input.notebookId, input.proposalId);
		if (
			record.publication.publication_actor?.kind !== 'user' ||
			record.publication.state === 'published'
		)
			return this.publishPreparedChangeRequest(input);
		if (record.publication.publication_actor.userId !== input.actor)
			throw new ForbiddenError('Only the original author can finish this personal publication');
		const key = paths
			.project(input.projectId)
			.notebook(input.notebookId)
			.proposal(input.proposalId).publication;
		const owner = crypto.randomUUID();
		const modify = (apply: (value: ProposalPublication) => ProposalPublication | null) =>
			mutateObject(
				this.bucket,
				key,
				(raw) => parseStored(ProposalPublicationSchema, raw, key),
				apply,
			);
		await modify((value) => {
			if (value.publication_lease && value.publication_lease.until > Date.now())
				throw new ConflictError('Proposal publication is already running');
			return { ...value, publication_lease: { owner, until: Date.now() + PUBLICATION_LEASE_MS } };
		});
		let pending: Promise<void> | undefined;
		// Per-file provider requests share this fence; renewing on each would contend on one CAS record.
		const checkPublication = () =>
			(pending ??= (async () => {
				try {
					await input.authorize?.();
					const object = await this.bucket.get(key);
					const lease = object
						? (await readStored(ProposalPublicationSchema, object, key)).publication_lease
						: undefined;
					if (object && (lease?.owner !== owner || lease.until <= Date.now()))
						throw new ConflictError('Proposal publication lease expired');
					if (lease && lease.until - Date.now() > PUBLICATION_LEASE_RENEW_BELOW_MS) return;
					await modify((value) => {
						if (
							value.publication_lease?.owner !== owner ||
							value.publication_lease.until <= Date.now()
						)
							throw new ConflictError('Proposal publication lease expired');
						return {
							...value,
							publication_lease: { owner, until: Date.now() + PUBLICATION_LEASE_MS },
						};
					});
				} finally {
					pending = undefined;
				}
			})());
		const preparation: PreparationCheckpoint = {
			assertCurrent: checkPublication,
			read: async () =>
				(await this.getProposal(input.projectId, input.notebookId, input.proposalId)).publication
					.signed_preparation,
			write: async (signed_preparation) => {
				await modify((value) => {
					if (
						value.publication_lease?.owner !== owner ||
						value.publication_lease.until <= Date.now()
					)
						throw new ConflictError('Proposal publication lease expired');
					return { ...value, signed_preparation };
				});
			},
		};
		try {
			const publisher = this.sourceControl?.getPublisher(
				record.proposal.source.provider,
				input.projectId,
				record.publication.publication_actor,
			);
			if (!publisher)
				throw new UnavailableError('The personal publication account is not configured');
			return await this.publishPreparedChangeRequest({
				...input,
				publisher,
				preparation,
				checkPublication,
			});
		} finally {
			await modify((value) =>
				value.publication_lease?.owner === owner
					? { ...value, publication_lease: undefined }
					: null,
			);
		}
	}

	private async publishPreparedChangeRequest(
		input: PublishProposalChangeRequestInput,
	): Promise<OpenChangeRequestResult> {
		const { proposal, publication } = await this.getProposal(
			input.projectId,
			input.notebookId,
			input.proposalId,
		);
		if (publication.state === 'published') {
			const result = {
				number: publication.change_request.number,
				url: publication.change_request.url,
				headBranch: publication.change_request.head_branch,
				headCommit: publication.change_request.head_commit,
				verification: publication.change_request.verification,
			};
			if (proposal.target_proposal_id) {
				try {
					const target = await this.resolvePublishedChangeRequestTarget(
						input.projectId,
						input.notebookId,
						proposal,
						publication.change_request.provider,
					);
					await this.advanceChangeRequestHead(
						input.projectId,
						input.notebookId,
						target.rootProposalId,
						result,
						publication.change_request.provider,
						target.observedHeadCommits,
						proposal.created_at,
						'replay',
						publication.previous_root_head,
					);
				} catch (error) {
					logOperationalError(
						'proposal_change_request_head_repair_failed',
						{
							operation: 'proposal.change_request_head_repair',
							project_id: input.projectId,
							notebook_id: input.notebookId,
							proposal_id: input.proposalId,
						},
						error,
					);
				}
			}
			return result;
		}
		this.assertPayloadNotExpired(proposal);
		const publisher = input.publisher;
		if (!publisher) {
			throw new UnavailableError(
				`Change-request publishing is not configured for ${proposal.source.provider}`,
			);
		}
		if (publisher.provider !== proposal.source.provider) {
			throw new ConflictError(`No publisher is configured for ${proposal.source.provider}`);
		}

		const proposalPaths = paths
			.project(input.projectId)
			.notebook(input.notebookId)
			.proposal(input.proposalId);
		const changes = await Promise.all(
			proposal.changes.map(async (change, index): Promise<SourceControlChange> => {
				if (change.operation === 'delete') {
					return {
						path: proposalRepositoryPath(proposal.source.root_path, change.path),
						operation: 'delete',
					};
				}
				const content = await this.readChangeContent(proposalPaths, index, change);
				return {
					path: proposalRepositoryPath(proposal.source.root_path, change.path),
					operation: change.operation,
					content,
				};
			}),
		);
		let headBranch: string;
		let result: OpenChangeRequestResult;
		let expectedChangeRequest: OpenChangeRequestResult | undefined;
		let rootProposalId: ProposalId | undefined;
		let previousRootHead: string | undefined;
		let observedHeadCommits: ReadonlySet<string> | undefined;
		let publishStartedAt: number;
		if (proposal.target_proposal_id) {
			const target = await this.resolvePublishedChangeRequestTarget(
				input.projectId,
				input.notebookId,
				proposal,
				publisher.provider,
			);
			if (!publisher.updateChangeRequest) {
				throw new UnavailableError(
					`Updating change requests is not configured for ${publisher.provider}`,
				);
			}
			rootProposalId = target.rootProposalId;
			previousRootHead = target.rootHeadCommit;
			expectedChangeRequest = target.changeRequest;
			observedHeadCommits = target.observedHeadCommits;
			headBranch = expectedChangeRequest.headBranch;
			publishStartedAt = Date.now();
			try {
				await input.checkPublication?.();
				result = await publisher.updateChangeRequest({
					preparation: input.preparation,
					repository: proposal.source.repo,
					baseBranch: proposal.source.branch,
					baseCommit: proposal.source.commit,
					changeRequest: expectedChangeRequest,
					title: input.title,
					body: input.body,
					coAuthor: input.coAuthor,
					changes,
				});
			} catch (error) {
				throw this.recordPublishFailure(error, publisher.provider, publishStartedAt);
			}
		} else {
			headBranch = `marimohub/${proposal.notebook_id}/${proposal.branch_proposal_id ?? proposal.proposal_id}`;
			publishStartedAt = Date.now();
			try {
				await input.checkPublication?.();
				result = await publisher.openChangeRequest({
					verifiedCommits: input.verifiedCommits,
					preparation: input.preparation,
					repository: proposal.source.repo,
					baseBranch: proposal.source.branch,
					baseCommit: proposal.source.commit,
					headBranch,
					title: input.title,
					body: input.body,
					draft: true,
					coAuthor: input.coAuthor,
					changes,
				});
			} catch (error) {
				throw this.recordPublishFailure(error, publisher.provider, publishStartedAt);
			}
		}
		const parsedResult = ChangeRequestPublicationSchema.safeParse({
			provider: publisher.provider,
			number: result.number,
			url: result.url,
			head_branch: result.headBranch,
			head_commit: result.headCommit,
			verification: result.verification,
		});
		if (
			!parsedResult.success ||
			result.headBranch !== headBranch ||
			(expectedChangeRequest &&
				(result.number !== expectedChangeRequest.number ||
					result.url !== expectedChangeRequest.url))
		) {
			throw this.recordPublishFailure(
				new UnavailableError('Source-control provider returned an invalid change request'),
				publisher.provider,
				publishStartedAt,
			);
		}
		const published = await mutateObject(
			this.bucket,
			proposalPaths.publication,
			(raw) => parseStored(ProposalPublicationSchema, raw, proposalPaths.publication),
			(current) => {
				if (current.state === 'published') return null;
				return {
					...current,
					state: 'published' as const,
					previous_root_head: previousRootHead,
					updated_at: new Date().toISOString(),
					change_request: {
						provider: publisher.provider,
						number: result.number,
						url: result.url,
						head_branch: result.headBranch,
						head_commit: result.headCommit,
						verification: result.verification,
					},
				};
			},
		);
		if (published.state !== 'published') {
			throw new ConflictError('Proposal publication did not complete');
		}
		const publishedResult: OpenChangeRequestResult = {
			number: published.change_request.number,
			url: published.change_request.url,
			headBranch: published.change_request.head_branch,
			headCommit: published.change_request.head_commit,
			verification: published.change_request.verification,
		};
		if (
			published.change_request.provider !== publisher.provider ||
			publishedResult.headBranch !== headBranch ||
			(expectedChangeRequest &&
				(publishedResult.number !== expectedChangeRequest.number ||
					publishedResult.url !== expectedChangeRequest.url))
		) {
			throw new UnavailableError('Stored publication contains an invalid change request');
		}
		this.metrics.increment('change_requests.published', 1, { provider: publisher.provider });
		this.metrics.histogram?.('change_requests.publish_latency_ms', Date.now() - publishStartedAt, {
			provider: publisher.provider,
			outcome: 'success',
		});
		if (rootProposalId && expectedChangeRequest && observedHeadCommits) {
			await this.advanceChangeRequestHead(
				input.projectId,
				input.notebookId,
				rootProposalId,
				publishedResult,
				publisher.provider,
				observedHeadCommits,
				proposal.created_at,
				'publish',
			);
		}
		return publishedResult;
	}

	private recordPublishFailure(error: unknown, provider: string, startedAt: number): Error {
		const marked = markSourceControlPublishFailure(error, {
			provider,
			stage: 'pr',
		});
		const failure = sourceControlPublishFailure(marked);
		this.metrics.increment('change_requests.failed', 1, {
			provider: failure?.provider ?? provider,
			stage: failure?.stage ?? 'pr',
		});
		this.metrics.histogram?.('change_requests.publish_latency_ms', Date.now() - startedAt, {
			provider: failure?.provider ?? provider,
			stage: failure?.stage ?? 'pr',
			outcome: 'failure',
		});
		return marked;
	}

	private async resolvePublishedChangeRequestTarget(
		projectId: ProjectId,
		notebookId: NotebookId,
		proposal: NotebookProposal,
		provider: string,
	): Promise<PublishedChangeRequestTarget> {
		let child = proposal;
		let rootHeadCommit: string | undefined;
		let targetId = proposal.target_proposal_id;
		const visited = new Set<ProposalId>([proposal.proposal_id]);
		let rootProposalId: ProposalId | undefined;
		let changeRequest: OpenChangeRequestResult | undefined;
		let newestUpdatedAt = '';
		const observedHeadCommits = new Set<string>();

		while (targetId) {
			if (visited.has(targetId)) {
				throw new ConflictError('The target proposal chain contains a cycle');
			}
			visited.add(targetId);
			const target = await this.getProposal(projectId, notebookId, targetId);
			if (target.publication.state !== 'published') {
				throw new ConflictError('The target proposal has no published change request');
			}
			if (!proposalsShareChangeRequest(child, target.proposal)) {
				throw new ConflictError('The target proposal belongs to a different change request');
			}
			const published = target.publication.change_request;
			observedHeadCommits.add(published.head_commit);
			if (published.provider !== provider) {
				throw new ConflictError('The target proposal uses a different source-control provider');
			}
			if (
				changeRequest &&
				(published.number !== changeRequest.number ||
					published.url !== changeRequest.url ||
					published.head_branch !== changeRequest.headBranch)
			) {
				throw new ConflictError('The target proposal chain contains different change requests');
			}
			if (!changeRequest || target.publication.updated_at > newestUpdatedAt) {
				changeRequest = {
					number: published.number,
					url: published.url,
					headBranch: published.head_branch,
					headCommit: published.head_commit,
				};
				newestUpdatedAt = target.publication.updated_at;
			}
			rootProposalId = targetId;
			rootHeadCommit = published.head_commit;
			child = target.proposal;
			targetId = target.proposal.target_proposal_id;
		}

		if (!rootProposalId || !rootHeadCommit || !changeRequest) {
			throw new ConflictError('The proposal has no target change request');
		}
		return { rootProposalId, rootHeadCommit, changeRequest, observedHeadCommits };
	}

	private async advanceChangeRequestHead(
		projectId: ProjectId,
		notebookId: NotebookId,
		rootProposalId: ProposalId,
		result: OpenChangeRequestResult,
		provider: string,
		observedHeadCommits: ReadonlySet<string>,
		sourceProposalCreatedAt: string,
		mode: 'publish' | 'replay',
		previousRootHead?: string,
	): Promise<void> {
		const publicationPath = paths
			.project(projectId)
			.notebook(notebookId)
			.proposal(rootProposalId).publication;
		await mutateObject(
			this.bucket,
			publicationPath,
			(raw) => parseStored(ProposalPublicationSchema, raw, publicationPath),
			(current) => {
				if (current.state !== 'published') {
					throw new ConflictError('The target proposal has no published change request');
				}
				const changeRequest = current.change_request;
				if (
					changeRequest.provider !== provider ||
					changeRequest.number !== result.number ||
					changeRequest.url !== result.url ||
					changeRequest.head_branch !== result.headBranch
				) {
					throw new ConflictError('The target proposal changed to a different change request');
				}
				if (changeRequest.head_commit === result.headCommit) return null;
				if (
					!observedHeadCommits.has(changeRequest.head_commit) ||
					(mode === 'replay' &&
						(previousRootHead
							? changeRequest.head_commit !== previousRootHead
							: current.updated_at > sourceProposalCreatedAt))
				) {
					return null;
				}
				const updatedAt = new Date(
					Math.max(
						Date.now(),
						Date.parse(current.updated_at) + 1,
						Date.parse(sourceProposalCreatedAt) + 1,
					),
				).toISOString();
				return {
					...current,
					updated_at: updatedAt,
					change_request: {
						...changeRequest,
						head_commit: result.headCommit,
						verification: result.verification,
					},
				};
			},
		);
	}
}
