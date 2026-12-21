import { captureEditorPage } from './editorPage';
import { MetadataStorageError } from '../../ports/metadata';
import { currentPublication, PublicationConflictError } from '../content/localPublication';
import type { EditorPageCaptureConfig } from './editorPage';
import { deferOrAwait } from '../../ports/backgroundWork';
import type { BackgroundWork } from '../../ports/backgroundWork';
import { CaptureTelemetry } from '../../internal/captureTelemetry';
import type { Bucket } from '../../ports/bucket';
import type { SandboxInstance, SandboxProvider } from '../../ports/sandbox';
import type { Session } from '../../schema';
import type { NotebookService } from '../content/NotebookService';
import type { SessionService } from './SessionService';
import { SandboxProvisioner } from './SandboxProvisioner';
import { RuntimeCaptureClient, RuntimeCaptureError, RuntimeMissingError } from './runtimeCapture';
import { effectivePersistenceMode } from './sessionPersistence';
import { sessionPersistsEdits } from './sessionState';
import { workspaceSourcePolicy } from '../../integrations/remoteWorkspace';
import { captureWorkspace, withWorkspaceCaptureLease, WorkspaceCaptureError } from './sandboxFiles';
import type { SessionCaptureResult } from './sessionCapture';
import { logOperationalError } from '../../operationalLog';
import { logEvent } from '../../logs';
import type { Metrics } from '../../ports/metrics';
import { ConflictError } from '../../errors';

function publicationFailure(cause: unknown) {
	if (cause instanceof PublicationConflictError) return cause.reason;
	if (cause instanceof MetadataStorageError) {
		if (cause.kind === 'serialization') return 'transaction_aborted';
		if (cause.kind === 'commit-unknown') return 'commit_unknown';
		return 'metadata_corrupt';
	}
	return 'unknown';
}

export class SessionCaptureCoordinator {
	constructor(
		private readonly deps: EditorPageCaptureConfig & {
			compute: SandboxProvider;
			bucket: Bucket;
			notebooks: NotebookService;
			sessions: SessionService;
			persistWorkspace: 'source' | 'workspace';
			workdir?: string;
			metrics?: Metrics;
			backgroundWork?: BackgroundWork;
		},
	) {}

	async capture(
		session: Session,
		sandbox: SandboxInstance,
		options: {
			retainRuntime?: boolean;
			trigger?: 'save' | 'host_save' | 'sweep';
			/** 'required' captures the paused workspace and reports incomplete reads as failures. */
			includeWorkspace?: boolean | 'required';
			assertOwnership?: () => Promise<void>;
			stopLease?: { attemptId: string; leaseId: string };
		} = {},
	): Promise<SessionCaptureResult> {
		const telemetry = new CaptureTelemetry(this.deps.metrics, session.save_dirty?.acknowledged_at);
		const skipped = { status: 'skipped' as const };
		if (!sessionPersistsEdits(session))
			return { critical: { status: 'not_required', reason: 'discard' }, workspace: skipped };
		const { notebooks, sessions, bucket, compute } = this.deps;
		let runtime: RuntimeCaptureClient | undefined;
		let checkpoint: Awaited<ReturnType<RuntimeCaptureClient['prepare']>> | undefined;
		let retain = false;
		let outcome: SessionCaptureResult | undefined;
		let resumed: Promise<SessionCaptureResult['runtimeState']> | undefined;
		let ownershipLost = false;
		let publicationGeneration: string | undefined;
		const resume = () =>
			(resumed ??= telemetry
				.time('resume', () => runtime!.resume(checkpoint!))
				.then(
					() => 'running' as const,
					(error: unknown) => {
						logOperationalError(
							'session_capture_resume_failed',
							{ operation: 'session.capture_resume', session_id: session.session_id },
							error,
						);
						return error instanceof RuntimeMissingError
							? ('missing' as const)
							: ('unknown' as const);
					},
				));
		try {
			const publicationToken = await telemetry.time('publication_token', () =>
				notebooks.prepareSessionCapture(session.project_id, session.notebook_id),
			);
			if (!publicationToken)
				return {
					critical: { status: 'not_required', reason: 'remote_source' },
					workspace: skipped,
				};
			const { source } = publicationToken;
			publicationGeneration = source.publication?.generation;
			const assertOwnership = () =>
				options.assertOwnership?.() ?? sessions.assertCaptureOwnership(session);
			await telemetry.time('ownership', assertOwnership).catch((error: unknown) => {
				ownershipLost = error instanceof ConflictError;
				throw error;
			});
			await telemetry.time('attempt', () => sessions.recordCaptureAttempt(session));
			if (
				!options.retainRuntime &&
				Object.entries(session.surfaces ?? {}).some(
					([id, state]) =>
						id !== 'marimo' && ['starting', 'ready', 'stopping', 'failed'].includes(state.status),
				)
			)
				throw new RuntimeCaptureError('CAPTURE_RUNTIME_UNSUPPORTED', 'running');
			if (!session.sandbox_id) throw new RuntimeCaptureError('CAPTURE_RUNTIME_UNSUPPORTED');
			runtime = new RuntimeCaptureClient(sandbox, session.sandbox_id, telemetry);
			const workdir = this.deps.workdir ?? '/workspace';
			const entry = workspaceSourcePolicy(source).entryNotebook;
			const requireWorkspace =
				options.includeWorkspace === 'required' ||
				(options.retainRuntime && session.stop?.require_workspace);
			const background = !options.retainRuntime && !requireWorkspace;
			// The checkpoint freezes the marimo server, which must answer this capture. A page
			// is kept while its source is unchanged, but only within the session that rendered
			// it: the next session can run another marimo release or configuration.
			const { captureEditorPages, editorPageBridgeLauncher: launcher, metrics } = this.deps;
			const publication = currentPublication(source);
			const studio = session.integrations?.some((pin) => pin.kind === 'marimo_studio');
			const published = publication?.page_snapshot;
			let editorPage: string | undefined;
			if (
				captureEditorPages &&
				entry.endsWith('.py') &&
				(session.save_dirty || !published || published.captured_at < session.started_at)
			) {
				// Status can overlap the live page read. Prepare still checks the generation
				// before freezing the server, and stops always read fresh status.
				if (background && session.save_dirty) runtime.prefetchStatus();
				const bridge = launcher ? { sandboxId: session.sandbox_id, launcher } : undefined;
				try {
					editorPage = await telemetry.time('editor_page', () =>
						captureEditorPage(sandbox, session.notebook_id, `${workdir}/${entry}`, {
							metrics,
							bridge,
						}),
					);
				} catch {
					// The page is optional. Its capture must never fail the save.
				}
			}
			const prepare = () =>
				runtime!.prepare(workdir, entry, notebooks.htmlSnapshots, { background });
			checkpoint = await telemetry.time('prepare', async () => {
				try {
					return await prepare();
				} catch (error) {
					if (!options.retainRuntime || !RuntimeCaptureError.isBusy(error)) throw error;
					// Stop fences new saves, but an admitted capture may still own the bridge.
					// Only a fresh checkpoint under the stop lease can authorize teardown.
					await runtime!.waitForResume();
					await assertOwnership();
					return prepare();
				}
			});
			// The paused workspace and immutable checkpoint have disjoint output paths.
			// Join both before releasing the checkpoint. Background saves resume early.
			const requiredWorkspaceDir = requireWorkspace ? workdir : undefined;
			const result = await new SandboxProvisioner(compute).captureSessionResult(
				sandbox,
				notebooks,
				bucket,
				session.project_id,
				session.notebook_id,
				session.user_id,
				requiredWorkspaceDir ? 'workspace' : this.deps.persistWorkspace,
				checkpoint.directory,
				{
					includeWorkspace: requiredWorkspaceDir !== undefined,
					requiredWorkspaceDir,
					supportingWorkspaceDir: workdir,
					studio,
					workspaceProgress:
						requiredWorkspaceDir || studio || publication?.supporting?.roots
							? runtime.workspaceProgress(checkpoint.token, assertOwnership)
							: undefined,
					editorPage,
					checkpointSizes: checkpoint.artifactSizes,
					telemetry,
					publicationToken,
					// A background save must not keep the kernel frozen through bucket and catalog writes.
					onArtifactsRead: background ? resume : undefined,
					...(sessions.supportsAtomicMetadata && (!options.assertOwnership || options.stopLease)
						? { publicationAuthority: { session, stopLease: options.stopLease } }
						: {}),
				},
			);
			if (result.critical.status === 'durable') {
				const durable = result.critical;
				try {
					if (!durable.publication.captureAcknowledgedAt) {
						await telemetry.time('receipt', () =>
							sessions.recordDurableCapture(
								session,
								durable.capturedAt,
								durable.publication.versionId,
							),
						);
						telemetry.milestone('durable');
					}
					retain = !!options.retainRuntime;
					if (retain) {
						result.runtime = checkpoint;
						result.runtimeState = 'paused';
					}
				} catch (cause) {
					result.critical = {
						status: 'uncertain',
						code: 'CAPTURE_RECEIPT_FAILED',
						retryable: true,
						cause,
					};
				}
			}
			if (
				!requiredWorkspaceDir &&
				options.includeWorkspace !== false &&
				effectivePersistenceMode({
					source,
					persistEdits: true,
					persistWorkspace: this.deps.persistWorkspace,
				}) === 'workspace'
			) {
				try {
					await telemetry.time('workspace', () =>
						withWorkspaceCaptureLease(
							notebooks.workspace,
							session.project_id,
							session.notebook_id,
							undefined,
							(progress) =>
								captureWorkspace(
									sandbox,
									bucket,
									session.project_id,
									session.notebook_id,
									workdir,
									'workspace',
									undefined,
									entry,
									notebooks.workspace.limits,
									notebooks.htmlSnapshots,
									publicationToken.workspaceGeneration,
									false,
									undefined,
									progress,
									result.versionedPaths ?? publication?.supporting?.roots,
									result.critical.status === 'durable'
										? result.critical.publication.overlaySizes
										: undefined,
								),
						),
					);
					result.workspace = { status: 'captured' };
				} catch (cause) {
					result.workspace = { status: 'failed', cause };
				}
			}
			outcome = result;
			return outcome;
		} catch (cause) {
			const code = cause instanceof RuntimeCaptureError ? cause.code : undefined;
			const criticalCode =
				code === 'SOURCE_MISSING' || code === 'ARTIFACT_TOO_LARGE'
					? code
					: code === 'CAPTURE_INVALID_PATH'
						? 'ARTIFACT_INVALID'
						: code?.endsWith('UNSUPPORTED')
							? 'CAPTURE_UNSUPPORTED'
							: 'RUNTIME_CAPTURE_UNAVAILABLE';
			outcome = {
				critical: {
					status: 'failed',
					code: criticalCode,
					// A background capture that lost ownership cannot succeed on retry. Stops keep
					// retrying because a non-retryable stop failure blocks automatic teardown.
					retryable:
						criticalCode === 'RUNTIME_CAPTURE_UNAVAILABLE' &&
						!(ownershipLost && !options.retainRuntime),
					cause,
				},
				workspace: skipped,
				runtimeState:
					cause instanceof RuntimeMissingError
						? 'missing'
						: cause instanceof RuntimeCaptureError
							? cause.runtimeState
							: 'unknown',
			};
			return outcome;
		} finally {
			const critical = outcome?.critical;
			const failure =
				critical?.status === 'failed' || critical?.status === 'uncertain' ? critical : undefined;
			if (outcome && (failure || outcome.workspace.status === 'failed')) {
				logEvent({
					level: 'warn',
					event: 'session_capture_incomplete',
					session_id: session.session_id,
					project_id: session.project_id,
					notebook_id: session.notebook_id,
					capture_mode: options.retainRuntime ? 'stop' : 'background',
					capture_trigger: options.retainRuntime ? session.stop?.trigger : options.trigger,
					save_dirty_id: session.save_dirty?.id,
					publication_generation: publicationGeneration,
					last_durable_version_id: session.last_durable_capture?.version_id,
					stop_attempt_id:
						failure?.cause instanceof PublicationConflictError && failure.cause.stopAttemptId
							? failure.cause.stopAttemptId
							: options.stopLease?.attemptId,
					failure_phase: failure ? telemetry.failurePhase(failure.cause) : 'workspace',
					...(failure?.code === 'PUBLICATION_UNCERTAIN'
						? { publication_failure: publicationFailure(failure.cause) }
						: {}),
					critical_status: outcome.critical.status,
					workspace_status: outcome.workspace.status,
					...(outcome.workspace.status === 'failed' &&
					outcome.workspace.cause instanceof WorkspaceCaptureError
						? outcome.workspace.cause.details
						: {}),
					...(failure ? { code: failure.code, retryable: failure.retryable } : {}),
					last_durable_capture_at: session.last_durable_capture?.at ?? null,
					durable_capture_age_ms: session.last_durable_capture
						? Math.max(0, Date.now() - Date.parse(session.last_durable_capture.at))
						: null,
				});
			}
			if (runtime && checkpoint && !retain) {
				const state = await resume();
				if (outcome) outcome.runtimeState = state;
			}
			if (
				!options.retainRuntime &&
				session.editor_sandbox_sharing === 'exclusive' &&
				outcome?.runtimeState !== 'missing'
			) {
				await deferOrAwait(
					this.deps.backgroundWork,
					'agent_history.checkpoint',
					() => notebooks.agentHistory.save(session, sandbox, 'checkpoint'),
					this.deps.metrics,
					{ session_id: session.session_id },
				);
			}
			telemetry.complete({
				status: outcome?.critical.status ?? 'not_required',
				mode: options.retainRuntime ? 'stop' : 'background',
			});
		}
	}
}
