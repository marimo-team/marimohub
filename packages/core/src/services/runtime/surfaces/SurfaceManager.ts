import type { BackgroundWork } from '../../../ports/backgroundWork';
import { deferOrAwait } from '../../../ports/backgroundWork';
import type { NotebookAgentHistory } from '../NotebookAgentHistory';
import type { Metrics } from '../../../ports/metrics';
import { sessionSandbox } from '../sessionSandbox';
import { MARIMO_PORT } from '../../../constants';
import { KERNEL_AUTH_TOKEN_FILE } from '../kernelAuth';
import { SURFACE_KERNEL_TOKEN_FILE_ENV, SURFACE_KERNEL_URL_ENV } from '../sandboxEnvironment';
import { publishRequestFilePath, sandboxContextEnv, sandboxContextPath } from '../sandboxContext';
import { localKernelBasePath } from '../sandboxExposure';
import type { AuthUser } from '../../../ports/auth';
import type { SandboxProcess, SandboxProvider } from '../../../ports/sandbox';
import type { Session } from '../../../schema';
import {
	ConflictError,
	SurfaceOpenInvalidError,
	SurfacePrimaryError,
	SurfaceUnavailableError,
	UnavailableError,
} from '../../../errors';
import type { SessionService } from '../SessionService';
import { shellQuote } from '../shell';
import type { SurfaceContext, SurfaceId, SurfaceSpec } from './types';
import type { SurfaceRegistry } from './registry';
import {
	launchSurfaceProcessCommand,
	stopSurfaceProcessCommand,
	surfaceCancelFile,
	surfacePidFile,
	surfaceProcessAliveCommand,
	surfaceStateDir,
} from './state';

export interface EnsureSurfaceOptions {
	user: AuthUser;
	workspaceDir: string;
	notebookFile?: string;
	port?: number;
	exposure: 'proxy' | 'subdomain';
	hostname: string;
	clientBaseUrl?: string;
	basePath?: string;
	open?: string;
}

export type EnsureSurfaceResult =
	| { status: 'starting'; state: NonNullable<Session['surfaces']>[string] }
	| { status: 'ready'; state: NonNullable<Session['surfaces']>[string] };

export interface BeginSurfaceResult {
	result: EnsureSurfaceResult;
	completion?: Promise<EnsureSurfaceResult>;
}

function commandLine(parts: readonly string[]): string {
	return parts.map(shellQuote).join(' ');
}

function validateOpenPath(open: string | undefined): void {
	if (!open) return;
	if (open.length > 4096 || open.includes('\0') || open.startsWith('/')) {
		throw new SurfaceOpenInvalidError('Surface open path must be relative to the workspace');
	}
	const segments = open.replaceAll('\\', '/').split('/');
	if (segments.includes('..')) {
		throw new SurfaceOpenInvalidError('Surface open path must stay inside the workspace');
	}
}

async function validateOpenInSandbox(
	instance: ReturnType<SandboxProvider['create']>,
	workspaceDir: string,
	open: string | undefined,
): Promise<void> {
	if (!open) return;
	const script =
		'import os,sys; root=os.path.realpath(sys.argv[1]); target=os.path.realpath(os.path.join(root,sys.argv[2])); sys.exit(0 if os.path.commonpath([root,target]) == root else 1)';
	const result = await instance.exec(
		`python3 -c ${shellQuote(script)} ${shellQuote(workspaceDir)} ${shellQuote(open)}`,
		{ timeout: 10_000 },
	);
	if (!result.success) throw new SurfaceOpenInvalidError('Surface open path escapes the workspace');
}

async function surfaceIsReady(
	instance: ReturnType<SandboxProvider['create']>,
	pidFile: string,
	port: number | undefined,
	path: string,
): Promise<boolean> {
	if (port === undefined) return false;
	const alive = await instance.exec(surfaceProcessAliveCommand(pidFile), { timeout: 5_000 });
	if (!alive.success) return false;
	if (instance.isPortReady) {
		return instance.isPortReady(port, { mode: 'http', path });
	}
	const script =
		'import sys,urllib.request; response=urllib.request.urlopen(sys.argv[1], timeout=2); response.close()';
	const ready = await instance.exec(
		`python3 -c ${shellQuote(script)} ${shellQuote(`http://127.0.0.1:${port}${path}`)}`,
		{ timeout: 5_000 },
	);
	return ready.success;
}

function surfaceReadinessPath(spec: SurfaceSpec, context: SurfaceContext): string {
	if (spec.proxyPath !== 'preserve-prefix' || !context.basePath) return spec.readiness.path;
	const base = context.basePath.replace(/\/$/, '');
	return spec.readiness.path === '/' ? `${base}/` : `${base}${spec.readiness.path}`;
}

export class SurfaceManager {
	constructor(
		private readonly provider: SandboxProvider,
		private readonly sessions: SessionService,
		private readonly registry: SurfaceRegistry,
		private readonly metrics?: Metrics,
		private readonly agentHistory?: Pick<NotebookAgentHistory, 'save'>,
		private readonly backgroundWork?: BackgroundWork,
	) {}

	async ensure(
		session: Session,
		id: SurfaceId,
		options: EnsureSurfaceOptions,
	): Promise<EnsureSurfaceResult> {
		const begun = await this.begin(session, id, options);
		return begun.completion ?? begun.result;
	}

	async begin(
		session: Session,
		id: SurfaceId,
		options: EnsureSurfaceOptions,
	): Promise<BeginSurfaceResult> {
		if (session.status !== 'running' || !session.sandbox_id) {
			throw new ConflictError('The sandbox must be running before a surface can start');
		}
		const spec = this.secondary(id);
		if (!spec.supportedExposures.includes(options.exposure)) {
			throw new SurfaceUnavailableError(
				`Surface ${id} does not support ${options.exposure} exposure`,
			);
		}
		if (options.open && !spec.supportsOpenPath) {
			throw new SurfaceOpenInvalidError(`Surface ${id} does not support an open path`);
		}
		validateOpenPath(options.open);
		const instance = sessionSandbox(this.provider, session, this.metrics, 'surface');
		const context: SurfaceContext = {
			sessionId: session.session_id,
			projectId: session.project_id,
			notebookId: session.notebook_id,
			workspaceDir: options.workspaceDir,
			processWorkspaceDir:
				instance.resolveProcessPath?.(options.workspaceDir) ?? options.workspaceDir,
			notebookFile: options.notebookFile ?? 'notebook.py',
			user: options.user,
			editIntent: session.ephemeral ? ('temporary' as const) : ('persistent' as const),
			exposure: options.exposure,
			basePath: options.basePath,
			userDataDir: surfaceStateDir(session.session_id, id),
			hasAgentContext: session.integrations?.some((pin) => pin.kind === 'agent_context') ?? false,
		};
		const pidFile = surfacePidFile(session.session_id, id);
		const readinessPath = surfaceReadinessPath(spec, context);
		let begun = await this.sessions.beginSurfaceStart(session.project_id, session.session_id, id);
		let current = begun.session.surfaces?.[id];
		if (!begun.transitioned && current?.status === 'ready') {
			if (await surfaceIsReady(instance, pidFile, current.port, readinessPath)) {
				const state =
					options.open && current.url
						? {
								...current,
								url: spec.openUrl(new URL(current.url), context, { open: options.open }).toString(),
							}
						: current;
				return { result: { status: 'ready', state } };
			}
			begun = await this.sessions.beginSurfaceStart(session.project_id, session.session_id, id, {
				replaceReady: { startedAt: current.started_at, url: current.url },
			});
			current = begun.session.surfaces?.[id];
		}
		if (!begun.transitioned) {
			if (begun.session.status !== 'running') {
				throw new ConflictError('The sandbox is no longer running');
			}
			if (current?.status === 'stopping') {
				throw new ConflictError('The surface is stopping');
			}
			return {
				result: { status: 'starting', state: current ?? { status: 'starting' } },
			};
		}
		const attemptId = begun.attemptId!;
		const result: EnsureSurfaceResult = {
			status: 'starting',
			state: current ?? {
				status: 'starting',
				attempt_id: attemptId,
				attempt_started_at: new Date().toISOString(),
			},
		};
		const completion = this.completeStart({
			session,
			id,
			options,
			spec,
			instance,
			context,
			readinessPath,
			attemptId,
			cleanupExistingProcess: begun.cleanupExistingProcess ?? false,
		});
		return { result, completion };
	}

	private async completeStart(input: {
		session: Session;
		id: SurfaceId;
		options: EnsureSurfaceOptions;
		spec: SurfaceSpec;
		instance: ReturnType<SandboxProvider['create']>;
		context: SurfaceContext;
		readinessPath: string;
		attemptId: string;
		cleanupExistingProcess: boolean;
	}): Promise<EnsureSurfaceResult> {
		const {
			session,
			id,
			options,
			spec,
			instance,
			context,
			readinessPath,
			attemptId,
			cleanupExistingProcess,
		} = input;
		let process: SandboxProcess | undefined;
		try {
			const pidFile = surfacePidFile(session.session_id, id);
			const cancelFile = surfaceCancelFile(session.session_id, id, attemptId);
			if (cleanupExistingProcess) {
				const stopped = await instance.exec(stopSurfaceProcessCommand(pidFile), {
					timeout: 10_000,
				});
				if (!stopped.success) {
					throw new UnavailableError(`Failed to replace the existing ${id} process`);
				}
			}
			await validateOpenInSandbox(instance, options.workspaceDir, options.open);
			const files = spec.loadFiles?.(instance, context);
			files?.catch(() => {});
			const probe = await spec.probe(instance);
			if (!probe.available) {
				await this.sessions.setSurfaceStateForAttempt(
					session.project_id,
					session.session_id,
					id,
					attemptId,
					{
						status: 'unavailable',
						probe,
						last_error: probe.reason,
					},
				);
				throw new SurfaceUnavailableError(probe.reason ?? `Surface ${id} is unavailable`);
			}
			const loadedFiles = await files;
			const afterProbe = await this.sessions.getSession(session.project_id, session.session_id);
			const probedAttempt = afterProbe.surfaces?.[id];
			if (probedAttempt?.status !== 'starting' || probedAttempt.attempt_id !== attemptId) {
				throw new ConflictError('The surface start was cancelled');
			}
			if (loadedFiles) await instance.writeFiles(loadedFiles);
			await spec.prepare?.(instance, context);
			const beforeLaunch = await this.sessions.getSession(session.project_id, session.session_id);
			const currentAttempt = beforeLaunch.surfaces?.[id];
			if (currentAttempt?.status !== 'starting' || currentAttempt.attempt_id !== attemptId) {
				throw new ConflictError('The surface start was cancelled');
			}
			const port = options.port ?? spec.defaultPort;
			const launch = spec.command(context, port);
			const kernelUrl = `http://127.0.0.1:${MARIMO_PORT}${localKernelBasePath(session)}/`;
			process = await instance.startProcess(
				launchSurfaceProcessCommand(pidFile, cancelFile, commandLine(launch.cmd)),
				{
					cwd: context.workspaceDir,
					env: {
						...launch.env,
						...sandboxContextEnv(
							instance,
							sandboxContextPath(session.sandbox_id!),
							session.publish_request_key_hash
								? publishRequestFilePath(session.sandbox_id!)
								: undefined,
						),
						[SURFACE_KERNEL_URL_ENV]: instance.resolveProcessUrl?.(kernelUrl) ?? kernelUrl,
						[SURFACE_KERNEL_TOKEN_FILE_ENV]: session.kernel_auth_token
							? (instance.resolveProcessPath?.(KERNEL_AUTH_TOKEN_FILE) ?? KERNEL_AUTH_TOKEN_FILE)
							: '',
					},
					processId: `surface-${id}`,
				},
			);
			const afterLaunch = await this.sessions.getSession(session.project_id, session.session_id);
			const launchedAttempt = afterLaunch.surfaces?.[id];
			if (launchedAttempt?.status !== 'starting' || launchedAttempt.attempt_id !== attemptId) {
				throw new ConflictError('The surface start was cancelled');
			}
			await process.waitForPort(port, {
				mode: 'http',
				path: readinessPath,
				timeout: spec.readiness.timeoutMs,
			});
			const exposed = await instance.exposePort(port, {
				hostname: options.hostname,
				token: session.sandbox_id,
				name: id,
			});
			const publicBase = options.clientBaseUrl ?? exposed.url;
			const openOptions = { open: options.open, port };
			const url = (
				spec.resolveOpenUrl
					? await spec.resolveOpenUrl(instance, new URL(publicBase), context, openOptions)
					: spec.openUrl(new URL(publicBase), context, openOptions)
			).toString();
			const state = {
				status: 'ready' as const,
				port,
				url,
				...(options.exposure === 'proxy' ? { origin_url: exposed.url } : {}),
				proxy_path: spec.proxyPath,
				started_at: new Date().toISOString(),
				probe,
			};
			const persisted = await this.sessions.setSurfaceStateForAttempt(
				session.project_id,
				session.session_id,
				id,
				attemptId,
				state,
			);
			if (!persisted.transitioned) {
				throw new ConflictError('The sandbox stopped while the surface was starting');
			}
			return { status: 'ready', state };
		} catch (error) {
			const killed = process
				? await process.kill().then(
						() => true,
						() => false,
					)
				: true;
			// A stop that fenced this attempt left a cancellation marker for its
			// launcher. Once no launcher can still read it (never launched, or
			// killed), drop it so repeated cancellations do not pile up in /tmp.
			if (killed) {
				await instance
					.exec(`rm -f ${shellQuote(surfaceCancelFile(session.session_id, id, attemptId))}`, {
						timeout: 5_000,
					})
					.catch(() => {});
			}
			if (!(error instanceof SurfaceUnavailableError)) {
				await this.sessions
					.setSurfaceStateForAttempt(session.project_id, session.session_id, id, attemptId, {
						status: 'failed',
						last_error: `Failed to start ${id}${error instanceof Error ? ` (${error.name})` : ''}`,
					})
					.catch(() => {});
			}
			throw error;
		}
	}

	async stop(session: Session, id: SurfaceId): Promise<void> {
		this.secondary(id);
		const current = await this.sessions.getSession(session.project_id, session.session_id);
		if (!current.sandbox_id) throw new ConflictError('The session has no sandbox');
		const pidFile = surfacePidFile(session.session_id, id);
		const instance = sessionSandbox(this.provider, current, this.metrics, 'surface');
		const begun = await this.sessions.beginSurfaceStop(session.project_id, session.session_id, id);
		if (!begun.transitioned) {
			if (begun.session.surfaces?.[id]?.status === 'stopped') return;
			throw new ConflictError('The surface is already stopping');
		}
		const attemptId = begun.attemptId!;
		const cancelledAttemptId = begun.session.surfaces?.[id]?.cancelled_attempt_id;
		const failureMessage = `Failed to stop ${id}`;
		try {
			const stopped = await instance.exec(
				stopSurfaceProcessCommand(pidFile, {
					requirePid: begun.previousStatus === 'ready',
					cancelFile: cancelledAttemptId
						? surfaceCancelFile(session.session_id, id, cancelledAttemptId)
						: undefined,
				}),
				{ timeout: 10_000 },
			);
			if (!stopped.success) throw new Error('stop command failed');
		} catch (cause) {
			await this.sessions.setSurfaceStateForStopAttempt(
				session.project_id,
				session.session_id,
				id,
				attemptId,
				{
					status: 'failed',
					last_error: failureMessage,
				},
			);
			throw new UnavailableError(failureMessage, { cause });
		}
		const stopped = await this.sessions.setSurfaceStateForStopAttempt(
			session.project_id,
			session.session_id,
			id,
			attemptId,
			{ status: 'stopped' },
		);
		if (!stopped.transitioned) throw new ConflictError('The surface stop was superseded');
		const history = this.agentHistory;
		if (id === 'opencode' && history)
			await deferOrAwait(
				this.backgroundWork,
				'agent_history.surface_checkpoint',
				() => history.save(current, instance, 'checkpoint'),
				this.metrics,
				{ session_id: current.session_id },
			);
	}

	private secondary(id: SurfaceId): SurfaceSpec {
		const spec = this.registry.get(id);
		if (spec.primary) throw new SurfacePrimaryError();
		return spec;
	}
}
