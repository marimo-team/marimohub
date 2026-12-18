import { isRecord } from '@marimo-hub/core/validation';
import { Hono } from 'hono';
import { z } from 'zod';
import {
	bearerToken,
	DomainError,
	logOperationalError,
	NotFoundError,
	RunNotFollowableError,
	ResourceExhaustedError,
	sleep as defaultSleep,
} from '@marimo-hub/core';
import type { AuthenticatedPrincipal, JobRun } from '@marimo-hub/core';
import {
	connectRunSandbox,
	isLiveRun,
	isTerminalRunStatus,
	readRunEvents,
	readRunFollowShell,
	RUN_FOLLOW_TOKEN_TTL_MS,
	signRunFollowToken,
	verifyRunFollowToken,
} from '@marimo-hub/core/jobs';
import type { RunFollowBatch, RunFollowEvent, RunFollowTokenClaims } from '@marimo-hub/core/jobs';
import { HostProblemError, sseResponse } from '@marimo-hub/host-protocol';
import type { ApiDeps, HonoEnv } from '../context';
import {
	delegatedPrincipalFailure,
	fail,
	principalDeadline,
	resolvePublicBaseUrlFor,
} from '../shared';
import { withRequestMemo } from '../requestMemo';
import { loadReadableRun, requireJobs } from './operations';

export const RUN_FOLLOW_PATH = '/api/run-follow/v1';

/** Pause between event batches; the in-sandbox client already waits up to a second for events. */
const BATCH_PAUSE_MS = 250;
/** How often an open stream rechecks the follower's access and the run's status. */
const RECHECK_MS = 10_000;
/** How long a stream tolerates a host that is not serving while the run record says running. */
const HOST_GRACE_MS = 30_000;
/** Each stream costs the run's sandbox one process per batch. */
const MAX_STREAMS_PER_RUN = 8;

function connectFollower(deps: ApiDeps, run: JobRun, deadline: number) {
	if (!deps.jobs?.liveRuns || !isLiveRun(run)) return;
	const expiresAt =
		run.deadline_at === undefined ? deadline : Math.min(deadline, Date.parse(run.deadline_at));
	if (!(expiresAt > Date.now())) return;
	const sandbox = connectRunSandbox(deps.compute, run);
	if (sandbox) return { run, sandbox, expiresAt };
}

export async function runFollowView(
	deps: ApiDeps,
	user: AuthenticatedPrincipal,
	run: JobRun,
	request: Request,
): Promise<{ html: string; expires_at: string } | null> {
	const secret = requireJobs(deps).liveRuns?.signingSecret;
	if (!secret) return null;
	const connection = connectFollower(
		deps,
		run,
		Math.min(Date.now() + RUN_FOLLOW_TOKEN_TTL_MS, principalDeadline(user)),
	);
	if (!connection) return null;
	const { sandbox, expiresAt } = connection;
	const token = await signRunFollowToken(
		{
			principal: user,
			projectId: run.project_id,
			notebookId: run.notebook_id,
			jobId: run.job_id,
			runId: run.run_id,
			expiresAt,
		},
		secret,
	);
	const html = await readRunFollowShell(sandbox, connection.run, {
		url: `${resolvePublicBaseUrlFor(request, deps.sandbox.appBaseUrl)}${RUN_FOLLOW_PATH}`,
		token,
	});
	return html === undefined || Date.now() >= expiresAt
		? null
		: { html, expires_at: new Date(expiresAt).toISOString() };
}

/** The follower's live access to the run: the access that reading the run's output needs. */
async function authorizeFollower(deps: ApiDeps, claims: RunFollowTokenClaims): Promise<JobRun> {
	if (await delegatedPrincipalFailure(deps, claims.principal)) {
		throw new NotFoundError('Run not found');
	}
	const { run } = await loadReadableRun(
		withRequestMemo(deps),
		claims.principal,
		claims.projectId,
		claims.notebookId,
		claims.jobId,
		claims.runId,
	);
	return run;
}

type FollowMode = 'outputs' | 'view';

const removed = z.object({ id: z.string().min(1) });
const output = z.object({
	output: removed.extend({
		media: z.object({ mimetype: z.string(), data: z.string() }).nullable(),
	}),
});

// The sandbox is untrusted. Project every level even when the host honors kinds=output.
function dashboardData({ event, data }: RunFollowEvent): string | undefined {
	if (event === 'ready' || event === 'reset') return '{}';
	if (event !== 'output' && event !== 'output.removed') return;
	return JSON.stringify((event === 'output' ? output : removed).parse(JSON.parse(data)));
}

function frame(event: RunFollowEvent, mode: FollowMode): string | undefined {
	const field = (value: string) => value.replaceAll(/[\r\n]/g, '');
	const name = field(event.event);
	let data = event.data;
	try {
		if (mode === 'outputs') {
			const projected = dashboardData(event);
			if (projected === undefined) return;
			data = projected;
		} else if (name === 'notebook') {
			const record: unknown = JSON.parse(data);
			if (!isRecord(record) || !isRecord(record.notebook)) return;
			record.notebook.operations = [];
			data = JSON.stringify(record);
		}
	} catch {
		return;
	}
	const id = event.id ? `id: ${field(event.id)}\n` : '';
	const lines = data
		.split('\n')
		.map((line) => `data: ${line.replaceAll('\r', '')}`)
		.join('\n');
	return `${id}event: ${name}\n${lines}\n\n`;
}

const streamsPerRun = new Map<string, number>();

export function followStream(
	deps: ApiDeps,
	first: JobRun,
	request: Request,
	options: {
		expiresAt: number;
		reauthorize: () => Promise<JobRun>;
		mode: FollowMode;
	},
): Response {
	const initial = connectFollower(deps, first, options.expiresAt);
	if (!initial) throw new RunNotFollowableError();
	// Hono routes HEAD through GET and discards the body without cancelling it.
	if (request.method === 'HEAD')
		return new Response(null, {
			headers: { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' },
		});
	const key = first.run_id;
	if ((streamsPerRun.get(key) ?? 0) >= MAX_STREAMS_PER_RUN)
		throw new ResourceExhaustedError('Too many followers of this run');
	const sleep = deps.sleep ?? defaultSleep;
	const currentRun = () =>
		deps.services.jobRuns.getRun(first.project_id, first.notebook_id, first.job_id, first.run_id);

	const relay = async (write: (frame: string) => Promise<void>, signal: AbortSignal) => {
		let active = initial;
		let cursor = request.headers.get('Last-Event-ID') || undefined;
		let checkedAt = Date.now();
		let goneSince: number | undefined;
		const canRelay = async () => {
			const now = Date.now();
			if (signal.aborted || now >= active.expiresAt) return false;
			if (now - checkedAt < RECHECK_MS) return true;
			const current = connectFollower(deps, await options.reauthorize(), active.expiresAt);
			if (!current || signal.aborted) return false;
			active = current;
			checkedAt = Date.now();
			return checkedAt < active.expiresAt;
		};
		while (await canRelay()) {
			let batch: RunFollowBatch;
			try {
				batch = await readRunEvents(active.sandbox, active.run, cursor, signal, options.mode);
			} catch (error) {
				// A finished run's sandbox is destroyed; a failed read then is the normal end.
				if (isLiveRun(await currentRun())) throw error;
				return;
			}
			if ('gone' in batch) {
				goneSince ??= Date.now();
				if (Date.now() - goneSince >= HOST_GRACE_MS) return;
				// The host exits moments before the run record turns terminal.
				if (isTerminalRunStatus((await currentRun()).status)) return;
				await sleep(1_000, signal);
				continue;
			}
			goneSince = undefined;
			for (const event of batch.events) {
				// A sandbox read or a backpressured write can outlast the authorization window.
				if (!(await canRelay())) return;
				const text = frame(event, options.mode);
				if (text !== undefined) await write(text);
				if (event.id) cursor = event.id;
			}
			await sleep(BATCH_PAUSE_MS, signal);
		}
	};

	streamsPerRun.set(key, (streamsPerRun.get(key) ?? 0) + 1);
	return sseResponse(request, async (write, signal) => {
		try {
			await relay(write, signal);
		} catch (error) {
			if (
				!signal.aborted &&
				!(error instanceof DomainError) &&
				!(error instanceof HostProblemError)
			) {
				logOperationalError(
					'run_follow_stream_failed',
					{ operation: 'job.run.follow', run_id: key },
					error,
				);
			}
		} finally {
			const open = (streamsPerRun.get(key) ?? 1) - 1;
			if (open > 0) streamsPerRun.set(key, open);
			else streamsPerRun.delete(key);
		}
	});
}

/**
 * The endpoint the follow view's marimo frontend treats as its runtime. It serves a liveness
 * probe and the run's read-only event stream; every other marimo route is unsupported.
 *
 * Callers are frames with an opaque origin, so there are no cookies: the bearer token alone
 * identifies the user and run, and CORS is open because the token is the authority.
 */
export function createRunFollowApp(deps: ApiDeps) {
	const app = new Hono<HonoEnv>();

	app.use('*', async (c, next) => {
		c.header('Access-Control-Allow-Origin', '*');
		c.header('Cache-Control', 'no-store');
		if (c.req.method === 'OPTIONS') {
			c.header('Access-Control-Allow-Methods', 'GET, OPTIONS');
			// `*` does not cover Authorization, so echo what the frontend asks to send.
			c.header(
				'Access-Control-Allow-Headers',
				c.req.header('Access-Control-Request-Headers') ?? 'authorization',
			);
			c.header('Access-Control-Max-Age', '600');
			return c.body(null, 204);
		}
		await next();
	});

	// The frontend probes this without credentials before it opens the stream.
	app.get('/health', (c) => c.json({ status: 'healthy' }));

	app.get('/sse', async (c) => {
		const secret = deps.jobs?.liveRuns?.signingSecret;
		const token = bearerToken(c.req.raw);
		const claims = secret && token ? await verifyRunFollowToken(token, secret) : null;
		if (!claims) return fail(c, 'UNAUTHORIZED', 'Follow token expired or invalid', 401);
		const run = await authorizeFollower(deps, claims);
		const response = followStream(deps, run, c.req.raw, {
			mode: 'view',
			expiresAt: claims.expiresAt,
			reauthorize: () => authorizeFollower(deps, claims),
		});
		response.headers.set('Access-Control-Allow-Origin', '*');
		return response;
	});

	app.all('*', (c) =>
		c.body(
			JSON.stringify({
				type: 'urn:marimo:problem:unsupported-operation',
				title: 'Unsupported operation',
				status: 501,
				detail: 'A followed run is read-only',
			}),
			501,
			{ 'Content-Type': 'application/problem+json' },
		),
	);

	return app;
}
