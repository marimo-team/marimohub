import type { ProjectId } from '@marimo-hub/core';
import { deploymentState } from '../requestMemo';
import { KeyedAdmission, withAbortSignal } from '@marimo-hub/core';
import type { ApiDeps } from '../context';
import { logEvent } from '../log';

export interface ChatSpan {
	operation: 'invoke_agent' | 'chat' | 'execute_tool';
	name: string;
	start: number;
	end?: number;
	attributes: Record<string, string | string[] | number | undefined>;
	failed?: boolean;
}

export interface ChatTraceBatch {
	root: ChatSpan;
	children: ChatSpan[];
}

const agentName = 'marimohub.project-chat';

export class ChatTrace {
	readonly batch: ChatTraceBatch;
	private readonly models = new Map<string, ChatSpan>();
	constructor(
		cid: string,
		private readonly submit: (batch: ChatTraceBatch) => void,
	) {
		this.batch = {
			root: {
				operation: 'invoke_agent',
				name: agentName,
				start: Date.now(),
				attributes: {
					'gen_ai.agent.name': agentName,
					'gen_ai.conversation.id': cid,
				},
			},
			children: [],
		};
	}

	private startChild(
		operation: 'chat' | 'execute_tool',
		name: string,
		attributes: ChatSpan['attributes'],
	): ChatSpan {
		const span = { operation, name, attributes, start: Date.now() };
		this.batch.children.push(span);
		return span;
	}

	modelStart(id: string, provider: string, model: string) {
		const previous = this.models.get(id);
		if (previous) {
			previous.end = Date.now();
			previous.failed = true;
		}
		const span = this.startChild('chat', model, {
			'gen_ai.request.model': model,
			'gen_ai.provider.name': provider.replace(/\.chat$/, ''),
		});
		this.models.set(id, span);
	}

	modelEnd(id: string, model: string, reason: string, input?: number, output?: number) {
		const span = this.models.get(id);
		if (!span) return;
		this.models.delete(id);
		span.end = Date.now();
		span.failed = reason === 'error';
		span.attributes['gen_ai.response.model'] = model;
		span.attributes['gen_ai.response.finish_reasons'] = [reason];
		span.attributes['gen_ai.usage.input_tokens'] = input;
		span.attributes['gen_ai.usage.output_tokens'] = output;
	}

	tool(name: string, id: string) {
		const span = this.startChild('execute_tool', name, {
			'gen_ai.tool.name': name,
			'gen_ai.tool.call.id': id,
		});
		return (outcome: 'complete' | 'error' | 'uncertain') => {
			span.end = Date.now();
			span.failed = outcome !== 'complete';
			span.attributes['marimohub.tool.outcome'] = outcome;
		};
	}

	finish(outcome: 'complete' | 'error' | 'stopped' | 'timeout' | 'paused') {
		const { root, children } = this.batch;
		root.end = Date.now();
		root.failed = outcome === 'error' || outcome === 'timeout';
		root.attributes['marimohub.turn.outcome'] = outcome;
		for (const child of children) {
			if (child.end === undefined) {
				child.end = root.end;
				child.failed = root.failed;
			}
		}
		this.submit(structuredClone(this.batch));
	}
}

const capacity = deploymentState(
	() =>
		new KeyedAdmission<string>(32, 8, {
			global: () => new Error('Trace queue full'),
			perKey: () => new Error('Destination queue full'),
		}),
);

let nextWarning = 0;
function warn(reason: 'discovery' | 'queue_full' | 'delivery') {
	if (Date.now() < nextWarning) return;
	nextWarning = Date.now() + 60_000;
	logEvent({ level: 'warn', event: 'chat_trace_export_unavailable', reason });
}

export async function startChatTrace(deps: ApiDeps, pid: ProjectId, cid: string) {
	const endpoints = deps.policy?.chatTraceEndpoints;
	const send = deps.exportChatTrace;
	const enqueue = deps.backgroundWork?.tryDefer?.bind(deps.backgroundWork);
	if (!endpoints?.length || !send || !enqueue || !deps.integrations?.listChatTraceDestinations)
		return;
	try {
		const destinations = await withAbortSignal(
			deps.integrations.listChatTraceDestinations(pid),
			AbortSignal.timeout(1000),
		);
		if (destinations.length === 0) return;
		return new ChatTrace(cid, (batch) => {
			for (const destination of destinations) {
				let release: (() => void) | undefined;
				try {
					release = capacity(deps).acquire(`${destination.id}/${destination.revision}`);
					const queued = enqueue('chat.trace', async () => {
						try {
							const settings = await withAbortSignal(
								destination.open(endpoints),
								AbortSignal.timeout(3000),
							);
							await send(settings, batch);
						} catch {
							warn('delivery');
						} finally {
							release?.();
						}
					});
					if (queued) continue;
				} catch {
					/* Capacity exhausted or the host stopped accepting work. */
				}
				release?.();
				warn('queue_full');
			}
		});
	} catch {
		warn('discovery');
	}
}
