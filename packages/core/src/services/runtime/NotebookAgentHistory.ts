import { chunk } from '../../batching';
import { logOperationalError } from '../../operationalLog';
import { logEvent } from '../../logs';
import { BoundedLruMap } from '../../cache';
import { KeyedSerialQueue } from '../../concurrency';
import { isNotModified } from '../../ports/bucket';
import { readStored, StoredObjectError } from '../../schema';
import { z } from 'zod';
import type { NotebookId, ProjectId, SessionId } from '../../ids';
import { paths } from '../../paths';
import type { Bucket } from '../../ports/bucket';
import type { SandboxInstance } from '../../ports/sandbox';
import type { FsSnapshot, Session } from '../../schema';
import { withCasRetry } from '../catalog/cas';
import { copyMovePrefix } from '../content/moveObjects';
import {
	AGENT_HISTORY_PROGRAM,
	MAX_AGENT_HISTORY_BYTES,
	MAX_AGENT_HISTORY_ENTRIES,
} from './agentHistoryProgram';
import type { SessionService } from './SessionService';
import { sessionPersistsEdits } from './sessionState';
import { shellQuote } from './shell';
import { surfaceStateDir } from './surfaces/state';
import type { SandboxWorkspaceLayout } from './workspaceLayout';

const entriesSchema = z.record(z.string().min(1).max(512), z.string());
type HistoryEntries = z.infer<typeof entriesSchema>;
export const AgentHistoryRecordSchema = z.object({
	captured_at: z.iso.datetime().optional().describe('Time of the last durable history capture.'),
	snapshot_id: z
		.string()
		.optional()
		.describe('Filesystem snapshot used to start the editor that owns this record.'),
	session: z
		.string()
		.nullable()
		.describe('Editor session allowed to save, or null after its final capture.'),
	checkpoint: z.string().optional().describe('Revision that fences saves already in progress.'),
	workdir: z.string().describe('Notebook directory in the current editor sandbox.'),
	entries: entriesSchema,
	deferred: z
		.array(z.string())
		.optional()
		.describe(
			'Entries that could not be restored. Keep their stored contents until the next restore.',
		),
});
const MAX_TRANSFER_OUTPUT_BYTES = 32 * 1024 * 1024;

function persistsPersonalHistory(session: Session) {
	return (
		!session.isolated_editor &&
		session.editor_sandbox_sharing === 'exclusive' &&
		sessionPersistsEdits(session)
	);
}

function historyKey(session: Session) {
	return paths
		.project(session.project_id)
		.notebook(session.notebook_id)
		.agentHistory(session.user_id);
}

const fingerprintsSchema = z
	.record(z.string().min(1).max(512), z.hash('sha256'))
	.refine((values) => Object.keys(values).length <= MAX_AGENT_HISTORY_ENTRIES);
const captureEntriesSchema = z.record(z.string().min(1).max(512), z.string().nullable());
const deltaSchema = z.object({ changed: captureEntriesSchema, fingerprints: fingerprintsSchema });

function checkLimits(entries: HistoryEntries, previousBytes = 0) {
	const values = Object.values(entries);
	const encoder = new TextEncoder();
	const bytes = values.reduce((n, value) => n + encoder.encode(value).length, previousBytes);
	if (values.length > MAX_AGENT_HISTORY_ENTRIES || bytes > MAX_AGENT_HISTORY_BYTES)
		throw Object.assign(new Error('Personal agent history exceeds the capture limit'), {
			reason: 'history_limit',
		});
	return bytes;
}

const OPENCODE_BATCH_SIZE = 3;

type HistoryCommand =
	| { action: 'export' | 'reconcile'; keys: string[] }
	| {
			action: 'capture' | 'checkpoint';
			request?: { fingerprints?: HistoryEntries; deferred?: string[] };
	  }
	| { action: 'restore'; entries: HistoryEntries };

// Each OpenCode import has a 30-second deadline inside a 120-second sandbox command.
function* restoreBatches(entries: HistoryEntries) {
	let batch: HistoryEntries = {};
	let imports = 0;
	for (const [key, content] of Object.entries(entries)) {
		if (key.startsWith('opencode/') || key.startsWith('surface/')) {
			if (imports === OPENCODE_BATCH_SIZE) {
				yield batch;
				batch = {};
				imports = 0;
			}
			imports++;
		}
		batch[key] = content;
	}
	if (Object.keys(batch).length > 0) yield batch;
}

async function runHistoryCommand(
	sandbox: SandboxInstance,
	sessionId: SessionId,
	workdir: string,
	command: HistoryCommand,
	home: string | undefined,
): Promise<unknown> {
	const input =
		'keys' in command
			? JSON.stringify(command.keys)
			: command.action === 'restore'
				? JSON.stringify(command.entries)
				: JSON.stringify(command.request);
	const tempDir = workdir === '/tmp' || workdir.startsWith('/tmp/') ? '/var/tmp' : '/tmp';
	const stagedFile =
		input && !sandbox.execInput ? `${tempDir}/.marimohub-history-${crypto.randomUUID()}.json` : '';
	const processPath = (path: string) => sandbox.resolveProcessPath?.(path) ?? path;
	const args = [
		AGENT_HISTORY_PROGRAM,
		command.action,
		processPath(workdir),
		surfaceStateDir(sessionId, 'opencode').slice(1),
		home ? processPath(home) : '',
		stagedFile ? processPath(stagedFile) : input ? '-' : '',
		processPath('/'),
	];
	let output: string;
	let stageRemoved = true;
	try {
		if (stagedFile && input) await sandbox.writeFiles([{ path: stagedFile, content: input }]);
		const shellCommand = `python3 -I -c ${args.map(shellQuote).join(' ')}`;
		const options = { timeout: 120_000, maxOutputBytes: MAX_TRANSFER_OUTPUT_BYTES };
		const result =
			input && sandbox.execInput
				? await sandbox.execInput(shellCommand, new TextEncoder().encode(input), options)
				: await sandbox.exec(shellCommand, options);
		if (!result.success) {
			// Sandbox stderr can contain chat text and credentials. Log only recognized diagnostics.
			const reasons = [
				'exceeds capture limit',
				'unsafe history path',
				'OpenCode import failed',
				'divergent snapshot transcript',
				'CalledProcessError',
				'TimeoutExpired',
				'OperationalError',
				'PermissionError',
				'JSONDecodeError',
			];
			const reason = reasons.find((value) => result.stderr.includes(value)) ?? 'command_failed';
			throw Object.assign(
				new Error(`Could not ${command.action} personal agent history: ${reason}`),
				{ reason, exec_code: result.error.code },
			);
		}
		output = result.stdout;
	} finally {
		if (stagedFile) {
			const cleanup = await sandbox.exec(`rm -f ${shellQuote(processPath(stagedFile))}`, {
				timeout: 5000,
			});
			stageRemoved = cleanup.success;
		}
	}
	if (!stageRemoved) throw new Error('Could not remove staged personal agent history');
	return JSON.parse(output);
}

export class NotebookAgentHistory {
	private readonly checkpoints = new KeyedSerialQueue<SessionId>();
	private readonly queued = new Map<SessionId, Promise<void>>();
	private readonly baselines = new BoundedLruMap<
		SessionId,
		{ etag: string; workdir: string; fingerprints: HistoryEntries; deferred?: string[] }
	>(64);

	constructor(
		private readonly bucket: Bucket,
		private readonly sessions: Pick<SessionService, 'assertStartingEditorClaim'>,
	) {}

	async restoreAndClaim(
		session: Session,
		sandbox: SandboxInstance,
		workspace: SandboxWorkspaceLayout,
		snapshot?: Pick<FsSnapshot, 'snapshot_id' | 'captured_at'>,
	) {
		// A root-mounted workspace has no private location for a staged transcript.
		if (!persistsPersonalHistory(session) || workspace.gitRoot === '/') return;
		try {
			const home = await sandbox.getHomeDirectory?.();
			await this.restore(session, sandbox, workspace.workdir, home, snapshot);
		} catch (error) {
			logOperationalError(
				'agent_history_restore_failed',
				{ session_id: session.session_id },
				error,
			);
			// A failed import can leave private files in this sandbox. Only its editor may launch it.
			await this.sessions.assertStartingEditorClaim(session);
		}
	}

	private async restore(
		session: Session,
		sandbox: SandboxInstance,
		workdir: string,
		home: string | undefined,
		snapshot?: Pick<FsSnapshot, 'snapshot_id' | 'captured_at'>,
	) {
		const key = historyKey(session);
		const previous = await this.bucket.get(key);
		let record: z.infer<typeof AgentHistoryRecordSchema> | undefined;
		if (previous) {
			try {
				record = await readStored(AgentHistoryRecordSchema, previous, key);
			} catch (error) {
				if (
					!(error instanceof StoredObjectError) ||
					(error.reason === 'invalid_json' && error.cause_name !== 'SyntaxError')
				)
					throw error;
				logOperationalError(
					'agent_history_record_invalid',
					{ session_id: session.session_id },
					error,
				);
			}
		}
		const entries = record?.entries ?? {};
		checkLimits(entries);
		// A successful capture supersedes the membership of chats in its original snapshot.
		// A newer snapshot may contain chats that a failed final capture never published.
		const checkpoint =
			snapshot && snapshot.snapshot_id === record?.snapshot_id ? record.checkpoint : undefined;
		const capturedAt =
			record?.captured_at ?? (record?.checkpoint ? previous?.uploaded.toISOString() : undefined);
		if (
			snapshot &&
			(checkpoint || (capturedAt && Date.parse(capturedAt) > Date.parse(snapshot.captured_at)))
		) {
			await this.sessions.assertStartingEditorClaim(session);
			await runHistoryCommand(
				sandbox,
				session.session_id,
				workdir,
				{ action: 'reconcile', keys: Object.keys(entries) },
				home,
			);
		}
		const deferred: string[] = [];
		for (const batch of restoreBatches(entries)) {
			await this.sessions.assertStartingEditorClaim(session);
			try {
				const result = await runHistoryCommand(
					sandbox,
					session.session_id,
					workdir,
					{ action: 'restore', entries: batch },
					home,
				);
				const skipped = z.array(z.string()).parse(result);
				if (!skipped.every((entry) => Object.hasOwn(batch, entry)))
					throw new Error('Unexpected deferred history entry');
				deferred.push(...new Set(skipped));
			} catch (error) {
				// A timed-out command may have restored only part of its batch.
				deferred.push(...Object.keys(batch));
				logOperationalError(
					'agent_history_batch_restore_failed',
					{ session_id: session.session_id },
					error,
				);
			}
		}
		if (deferred.length > 0)
			logEvent({
				level: 'warn',
				event: 'agent_history_restore_deferred',
				session_id: session.session_id,
				entries: deferred.length,
			});
		await this.sessions.assertStartingEditorClaim(session);
		// A conflicting restore must not authorize this editor to overwrite the newer record.
		await this.bucket.put(
			key,
			JSON.stringify({
				session: session.session_id,
				workdir,
				entries,
				deferred,
				captured_at: capturedAt,
				snapshot_id: snapshot?.snapshot_id,
				checkpoint,
			}),
			previous ? { onlyIfEtagMatches: previous.etag } : { onlyIfNotExists: true },
		);
	}

	async save(session: Session, sandbox: SandboxInstance, reason: 'checkpoint' | 'stop') {
		if (!persistsPersonalHistory(session)) return;
		if (reason === 'stop') return this.capture(session, sandbox, false);
		const id = session.session_id;
		const queued = this.queued.get(id);
		if (queued) return queued;
		const next = this.checkpoints.run(id, () => {
			// Requests after this read starts need a fresh capture; earlier waiters share this one.
			this.queued.delete(id);
			return this.capture(session, sandbox, true);
		});
		this.queued.set(id, next);
		return next;
	}

	private async capture(session: Session, sandbox: SandboxInstance, checkpoint: boolean) {
		const key = historyKey(session);
		await withCasRetry(this.bucket, async (cas) => {
			const baseline = checkpoint ? this.baselines.get(session.session_id) : undefined;
			const previous = await this.bucket.get(
				key,
				baseline?.etag ? { ifNoneMatch: baseline.etag } : undefined,
			);
			if (!previous) return;
			const cached = isNotModified(previous);
			let record = cached ? undefined : await readStored(AgentHistoryRecordSchema, previous, key);
			if (record && record.session !== session.session_id) return;
			const workdir = cached ? baseline!.workdir : record!.workdir;
			const fingerprints = cached ? baseline!.fingerprints : {};
			const deferred = cached ? baseline!.deferred : record!.deferred;
			const request =
				checkpoint || deferred?.length
					? { fingerprints: checkpoint ? fingerprints : undefined, deferred }
					: undefined;
			const home = await sandbox.getHomeDirectory?.();
			const result = await runHistoryCommand(
				sandbox,
				session.session_id,
				workdir,
				{ action: checkpoint ? 'checkpoint' : 'capture', request },
				home,
			);
			const delta = checkpoint ? deltaSchema.parse(result) : undefined;
			const manifest = delta?.changed ?? captureEntriesSchema.parse(result);
			let entries: HistoryEntries = {};
			const pending: string[] = [];
			for (const [entry, value] of Object.entries(manifest)) {
				if (value !== null) entries[entry] = value;
				else if (/^(?:opencode|surface)\/ses_[a-zA-Z0-9]+$/.test(entry)) pending.push(entry);
				else throw new Error('Invalid pending OpenCode export');
			}
			if (Object.keys(manifest).length > MAX_AGENT_HISTORY_ENTRIES)
				throw new Error('Personal agent history exceeds the capture limit');
			let bytes = checkLimits(entries);
			for (const keys of chunk(pending, OPENCODE_BATCH_SIZE)) {
				const batch = entriesSchema.parse(
					await runHistoryCommand(
						sandbox,
						session.session_id,
						workdir,
						{ action: 'export', keys },
						home,
					),
				);
				if (
					Object.keys(batch).length !== keys.length ||
					keys.some((key) => !Object.hasOwn(batch, key))
				)
					throw new Error('Incomplete OpenCode export');
				bytes = checkLimits(batch, bytes);
				Object.assign(entries, batch);
			}
			if (
				delta &&
				cached &&
				Object.keys(entries).length === 0 &&
				Object.keys(fingerprints).length === Object.keys(delta.fingerprints).length &&
				Object.entries(delta.fingerprints).every(([k, v]) => fingerprints[k] === v)
			)
				return;

			if (!record) {
				const body = await this.bucket.get(key);
				if (!body || body.etag !== previous.etag) return;
				record = await readStored(AgentHistoryRecordSchema, body, key);
			}
			if (delta) {
				if (Object.keys(entries).some((key) => !Object.hasOwn(delta.fingerprints, key)))
					throw new Error('Unexpected history checkpoint entry');
				entries = Object.fromEntries(
					Object.entries(delta.fingerprints).map(([entry, hash]) => {
						if (Object.hasOwn(entries, entry)) return [entry, entries[entry]];
						if (fingerprints[entry] !== hash || !Object.hasOwn(record.entries, entry))
							throw new Error('Incomplete history checkpoint');
						return [entry, record.entries[entry]];
					}),
				);
			}
			for (const entry of record.deferred ?? []) {
				if (Object.hasOwn(record.entries, entry)) entries[entry] = record.entries[entry];
			}
			checkLimits(entries);
			let etag = previous.etag;
			if (
				!checkpoint ||
				!record.checkpoint ||
				Object.keys(entries).length !== Object.keys(record.entries).length ||
				Object.entries(entries).some(([k, v]) => record.entries[k] !== v)
			) {
				const written = await cas.put(
					key,
					JSON.stringify({
						...record,
						session: checkpoint ? record.session : null,
						entries,
						captured_at: new Date().toISOString(),
						checkpoint: crypto.randomUUID(),
					}),
					{ onlyIfEtagMatches: etag },
				);
				etag = written.etag;
			}
			if (delta)
				this.baselines.set(session.session_id, {
					etag,
					workdir,
					fingerprints: delta.fingerprints,
					deferred,
				});
		});
	}

	async release(session: Session) {
		if (!persistsPersonalHistory(session)) return;
		const key = historyKey(session);
		await withCasRetry(this.bucket, async (cas) => {
			const previous = await this.bucket.get(key);
			if (!previous) return;
			const record = await readStored(AgentHistoryRecordSchema, previous, key);
			if (record.session !== session.session_id) return;
			await cas.put(key, JSON.stringify({ ...record, session: null }), {
				onlyIfEtagMatches: previous.etag,
			});
		});
	}

	async copyForMove(source: ProjectId, destination: ProjectId, notebook: NotebookId) {
		const prefix = (project: ProjectId) =>
			`${paths.project(project).notebook(notebook).base}/agent-history/`;
		await copyMovePrefix(this.bucket, prefix(source), prefix(destination));
	}
}
