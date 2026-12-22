import { draftSkillTool } from '@marimo-hub/core/chat/skill-draft';
import type { LanguageModelCallStartEvent, LanguageModelCallEndEvent } from 'ai';
import { redactSecrets } from './toolPreview';
import { messageText } from '@marimo-hub/core/chat';
import type { ConversationMessage } from '@marimo-hub/core/chat';
import { isRecord } from '@marimo-hub/core/validation';
import { AGENT_SKILL_NAME } from '@marimo-hub/core';
import type { ProjectId, UserId } from '@marimo-hub/core';
import type { ApiDeps } from '../context';
import { listTraceDestinations, queueTraceWork } from './traceDestinations';
import { recordFeedbackTarget } from './feedback';
import { bestEffort, logEvent } from '../log';

export interface ChatSpan {
	operation: 'invoke_agent' | 'chat' | 'execute_tool';
	name: string;
	start: number;
	end?: number;
	attributes: Record<string, string | string[] | number | undefined>;
	failed?: boolean;
}

export interface ChatTraceBatch {
	traceId: string;
	root: ChatSpan;
	children: ChatSpan[];
}

const agentName = 'marimohub.project-chat';
const loadSkillTool = 'load_agent_skill';

function encodeContent(value: unknown): string | undefined {
	try {
		return JSON.stringify(redactSecrets(value));
	} catch {
		return undefined;
	}
}

export function tokenCount(value: number | undefined): number | undefined {
	return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function textPart(content: string) {
	return { type: 'text', content };
}

type MessagePart =
	| Extract<LanguageModelCallStartEvent['messages'][number]['content'], unknown[]>[number]
	| LanguageModelCallEndEvent['content'][number];

function traceToolResult(name: string, result: unknown) {
	if (name === 'read_repository_file' || name === 'list_repository_files')
		return '[Repository data omitted]';
	if (name === loadSkillTool) return '[Skill data omitted]';
	return result;
}

function tracePart(part: MessagePart): Record<string, unknown>[] {
	if (part.type === 'text') return [textPart(part.text)];
	if (part.type === 'tool-call')
		return [
			{
				type: 'tool_call',
				id: part.toolCallId,
				name: part.toolName,
				arguments:
					part.toolName === draftSkillTool
						? {}
						: part.toolName === 'propose_skill_update'
							? '[Skill proposal omitted]'
							: part.input,
			},
		];
	if (part.type === 'tool-result') {
		return [
			{
				type: 'tool_call_response',
				id: part.toolCallId,
				response: traceToolResult(part.toolName, part.output),
			},
		];
	}
	return [];
}

function traceMessage(role: string, content: string | readonly MessagePart[]) {
	return {
		role,
		parts: typeof content === 'string' ? [textPart(content)] : content.flatMap(tracePart),
	};
}

export class ChatTrace {
	readonly batch: ChatTraceBatch;
	private readonly models = new Map<string, ChatSpan>();
	constructor(
		cid: string,
		private readonly captureContent: boolean,
		private readonly submit: (batch: ChatTraceBatch) => void,
		private readonly options: { splitSkillLoads?: boolean } = {},
	) {
		this.batch = {
			traceId: crypto.randomUUID().replaceAll('-', ''),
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

	turnInput(text: string | undefined) {
		if (this.captureContent && text !== undefined)
			this.batch.root.attributes['gen_ai.input.messages'] = encodeContent([
				traceMessage('user', text),
			]);
	}

	turnOutput(message: ConversationMessage | undefined) {
		if (this.captureContent && message?.role === 'assistant')
			this.batch.root.attributes['gen_ai.output.messages'] = encodeContent([
				traceMessage('assistant', messageText(message)),
			]);
	}

	modelStart({
		callId: id,
		provider,
		modelId: model,
		instructions,
		messages,
	}: LanguageModelCallStartEvent) {
		const previous = this.models.get(id);
		if (previous) {
			previous.end = Date.now();
			previous.failed = true;
		}
		const span = this.startChild('chat', model, {
			'gen_ai.request.model': model,
			'gen_ai.provider.name': provider.replace(/\.chat$/, ''),
		});
		if (this.captureContent) {
			const system =
				typeof instructions === 'string'
					? [instructions]
					: [instructions ?? []].flat().map((message) => message.content);
			span.attributes['gen_ai.system_instructions'] = encodeContent(system.map(textPart));
			span.attributes['gen_ai.input.messages'] = encodeContent(
				messages.map(({ role, content }) => traceMessage(role, content)),
			);
		}
		this.models.set(id, span);
	}

	modelEnd({ callId, modelId, finishReason, usage, content }: LanguageModelCallEndEvent) {
		const span = this.models.get(callId);
		if (!span) return;
		this.models.delete(callId);
		span.end = Date.now();
		span.failed = finishReason === 'error';
		if (this.captureContent)
			span.attributes['gen_ai.output.messages'] = encodeContent([
				{ ...traceMessage('assistant', content), finish_reason: finishReason },
			]);
		span.attributes['gen_ai.response.model'] = modelId;
		span.attributes['gen_ai.response.finish_reasons'] = [finishReason];
		span.attributes['gen_ai.usage.input_tokens'] = tokenCount(usage.inputTokens);
		span.attributes['gen_ai.usage.output_tokens'] = tokenCount(usage.outputTokens);
	}

	tool(name: string, id: string, args: unknown) {
		const span = this.startChild('execute_tool', name, {
			'gen_ai.tool.name': name,
			'gen_ai.tool.call.id': id,
		});
		const skill = name === loadSkillTool && isRecord(args) ? args.name : undefined;
		if (typeof skill === 'string' && AGENT_SKILL_NAME.test(skill)) {
			span.attributes['marimohub.skill.name'] = skill;
			if (this.options.splitSkillLoads) span.attributes['gen_ai.tool.name'] = `${name}:${skill}`;
		}
		if (this.captureContent) span.attributes['gen_ai.tool.call.arguments'] = encodeContent(args);
		return (outcome: 'complete' | 'error' | 'uncertain', result?: unknown) => {
			if (this.captureContent && result !== undefined)
				span.attributes['gen_ai.tool.call.result'] = encodeContent(traceToolResult(name, result));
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

let nextWarning = 0;
function warn(reason: 'discovery' | 'queue_full' | 'delivery') {
	if (Date.now() < nextWarning) return;
	nextWarning = Date.now() + 60_000;
	logEvent({ level: 'warn', event: 'chat_trace_export_unavailable', reason });
}

export async function startChatTrace(
	deps: ApiDeps,
	pid: ProjectId,
	cid: string,
	owner: UserId,
	messageId: string,
) {
	const send = deps.exportChatTrace;
	if (!send || !deps.backgroundWork?.tryDefer) return;
	try {
		const destinations = await listTraceDestinations(deps, pid);
		if (destinations.length === 0) return;
		const submit = (batch: ChatTraceBatch) => {
			for (const destination of destinations) {
				const queued = queueTraceWork(
					deps,
					destination.id,
					destination.revision,
					'chat.trace',
					async () => {
						try {
							const settings = await destination.open();
							await send(settings, batch);
							if (
								settings.weave &&
								deps.chatFeedbackExporter &&
								deps.policy?.chatFeedback !== false
							) {
								await bestEffort('chat.feedback.registration', {}, () =>
									recordFeedbackTarget(
										deps,
										{ pid, owner, cid },
										{
											messageId,
											traceId: batch.traceId,
											destinationId: destination.id,
											revision: destination.revision,
										},
									),
								);
							}
						} catch {
							warn('delivery');
						}
					},
				);
				if (!queued) warn('queue_full');
			}
		};
		return new ChatTrace(cid, deps.policy?.chatTraceCaptureContent ?? true, submit, {
			splitSkillLoads: deps.policy?.chatTraceSplitSkillLoads,
		});
	} catch {
		warn('discovery');
	}
}
