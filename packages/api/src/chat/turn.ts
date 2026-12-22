import { draftSkillTool, pinnedFileNames } from '@marimo-hub/core/chat/skill-draft';
import { MAX_SUPPORT_PATH } from '@marimo-hub/core/skill-bundle';
import { isRecord } from '@marimo-hub/core/validation';
import { resolveChatSkills, withAbortSignal } from '@marimo-hub/core';
import type { ResolvedAgentContext } from '@marimo-hub/core';
import { readUIMessageStream } from 'ai';
import type { UIMessage, UIMessageChunk } from 'ai';
import type {
	ChatRuntime,
	RuntimeEvent,
	RuntimeHost,
	RuntimeInput,
	RuntimeResult,
} from './runtime';
import type { ConversationOperationContext } from './access';
import { skillUpdateDescription } from './permissions/skillReview';
import {
	applySkillUpdate,
	loadSkillReference,
	runtimeSkillReferences,
	skillToolCount,
	filterSkillHistory,
} from './skills';
import { requireCapability } from './runtime';
import {
	CHAT_LIMITS,
	ChatTurnStoppedError,
	isPinnedRepository,
	ConversationPermissionSchema as PermissionSchema,
} from '@marimo-hub/core/chat';
import type {
	Conversation,
	ConversationMessagePart,
	ConversationPermission,
	TurnContext,
} from '@marimo-hub/core/chat';
import { UnavailableError, ValidationError } from '@marimo-hub/core/errors';
import { DEFAULT_CHAT_CONFIG } from '../context';
import type { ApiDeps } from '../context';
import { toolErrorSummary, toolPreview, toolOutputPreview } from './toolPreview';
import { repositoryTools } from './repositories';
import { reserveToolCall } from './tools';
import type { BuildToolsInput, ToolSession } from './tools';

const INVALID_RESPONSE = 'The response could not complete.';
const MAX_PROVIDER_STEPS = CHAT_LIMITS.toolCallsPerTurn + 6;
const MAX_TURN_CHARACTERS = 576_000;
const LIMIT_MESSAGE =
	'This turn reached its execution limit before a final answer. Review the recorded tool activity and continue the task in another message.';
const TRUNCATED_MARKER = '[Model response truncated. Task paused; continue to resume.]';
type ChatUIMessage = UIMessage<{ created_at: string }, { permission: ConversationPermission }>;

interface RunTurnInput extends Pick<ConversationOperationContext, 'principal' | 'pid'> {
	deps: ApiDeps;
	runtime: ChatRuntime;
	deadlineMs: number;
	context: string;
	agentContext?: ResolvedAgentContext;
	authorizeSkillLoad(explicit: boolean, signal: AbortSignal): Promise<boolean>;
	readAttachment: RuntimeHost['readAttachment'];
	messages: Conversation['messages'];
	turn: TurnContext;
	session: ToolSession;
	toolContext: Omit<BuildToolsInput, 'emit' | 'signal' | 'turn'>;
	signal: AbortSignal;
	createdAt: string;
	publish(chunk: UIMessageChunk): void;
}

// Project only known fields so provider metadata never enters replay or storage.
function sanitizeChunk(chunk: RuntimeEvent): UIMessageChunk | undefined {
	if (chunk.type === 'text-start' || chunk.type === 'text-end')
		return { type: chunk.type, id: chunk.id };
	if (chunk.type === 'text-delta') return { type: chunk.type, id: chunk.id, delta: chunk.delta };
	if (chunk.type === 'start-step' || chunk.type === 'finish-step') return { type: chunk.type };
	if (chunk.type === 'tool-input-start')
		return {
			type: chunk.type,
			toolCallId: chunk.toolCallId,
			toolName: chunk.toolName,
			dynamic: true,
		};
	if (chunk.type === 'tool-input-available' || chunk.type === 'tool-input-error') {
		const { toolCallId, toolName, type } = chunk;
		const input = toolName === draftSkillTool ? '{}' : toolPreview(chunk.input);
		const call = { toolCallId, toolName, input, dynamic: true };
		if (type === 'tool-input-available') return { ...call, type };
		return {
			...call,
			type,
			errorText:
				toolName === draftSkillTool
					? 'Invalid skill draft.'
					: (toolErrorSummary(chunk.errorText) ?? 'Invalid tool input.'),
		};
	}
	if (chunk.type === 'tool-output-available')
		return {
			type: chunk.type,
			toolCallId: chunk.toolCallId,
			output: toolOutputPreview(chunk.output),
			dynamic: true,
		};
	if (chunk.type === 'tool-output-error')
		return {
			type: chunk.type,
			toolCallId: chunk.toolCallId,
			errorText: toolErrorSummary(chunk.errorText) ?? 'The tool failed.',
			dynamic: true,
		};
	return undefined;
}

function previewString(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	return typeof value === 'string'
		? value.slice(0, CHAT_LIMITS.previewCharacters)
		: toolPreview(value);
}

function toStoredParts(message: UIMessage): ConversationMessagePart[] {
	const parts: ConversationMessagePart[] = [];
	for (const part of message.parts) {
		if (part.type === 'text') {
			if (part.text.length === 0 && part.state !== 'streaming') continue;
			parts.push({
				type: 'text',
				text: part.text.slice(0, CHAT_LIMITS.answerCharacters),
				...(part.state ? { state: part.state } : {}),
			});
		} else if (part.type === 'dynamic-tool') {
			const state =
				part.state === 'input-streaming' ||
				part.state === 'input-available' ||
				part.state === 'output-available' ||
				part.state === 'output-error'
					? part.state
					: part.state === 'output-denied'
						? 'output-error'
						: 'input-available';
			parts.push({
				type: 'dynamic-tool',
				toolName: part.toolName,
				toolCallId: part.toolCallId,
				state,
				input: previewString(part.input),
				output: previewString(part.output),
				errorText: part.errorText?.slice(0, CHAT_LIMITS.previewCharacters),
			});
		} else if (part.type === 'data-permission' && part.id) {
			const data = PermissionSchema.safeParse(part.data);
			if (data.success) parts.push({ type: 'data-permission', id: part.id, data: data.data });
		}
	}
	return parts;
}

function structureKey(parts: readonly ConversationMessagePart[]): string {
	return JSON.stringify(
		parts.map((part) =>
			part.type === 'text'
				? ['text', part.state ?? '']
				: part.type === 'dynamic-tool'
					? [part.toolCallId, part.state]
					: [part.id, part.data.status, part.data.skill_review?.review_id],
		),
	);
}

// Throttle text deltas, but save tool and consent state changes immediately.
class PartsPersister {
	private latest: ConversationMessagePart[] = [];
	private savedKey = '';
	private savedAt = 0;
	private dirty = false;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private chain: Promise<void> = Promise.resolve();
	private failure: Error | undefined;
	constructor(
		private readonly save: (parts: readonly ConversationMessagePart[]) => Promise<void>,
		private readonly onFailure: (error: unknown) => void,
		private readonly throttleMs: number,
	) {}
	update(parts: ConversationMessagePart[]): void {
		this.latest = parts;
		this.dirty = true;
		const key = structureKey(parts);
		if (key !== this.savedKey || Date.now() - this.savedAt >= this.throttleMs) {
			this.saveNow();
			return;
		}
		if (this.timer === undefined)
			this.timer = setTimeout(() => this.saveNow(), this.throttleMs - (Date.now() - this.savedAt));
	}
	private saveNow(): void {
		if (this.timer !== undefined) clearTimeout(this.timer);
		this.timer = undefined;
		if (!this.dirty || this.failure !== undefined) return;
		const parts = this.latest;
		this.dirty = false;
		this.savedKey = structureKey(parts);
		this.savedAt = Date.now();
		this.chain = this.chain
			.then(() => (this.failure === undefined ? this.save(parts) : undefined))
			.catch((error: unknown) => {
				if (this.failure !== undefined) return;
				this.failure = error instanceof Error ? error : new Error(String(error));
				this.onFailure(this.failure);
			});
	}
	async flush(): Promise<ConversationMessagePart[]> {
		this.saveNow();
		await this.chain;
		if (this.failure) throw this.failure;
		return this.latest;
	}
}

export async function runTurn(input: RunTurnInput): Promise<ConversationMessagePart[]> {
	const { deps, turn, session, signal, publish } = input;
	const ai = deps.ai!;
	const outbound = new TransformStream<UIMessageChunk, UIMessageChunk>();
	const writer = outbound.writable.getWriter();
	let closed = false;
	let remaining: number = CHAT_LIMITS.answerCharacters;
	const emit = (chunk: UIMessageChunk) => {
		if (closed) return;
		if (chunk.type === 'text-delta') remaining -= chunk.delta.length;
		publish(chunk);
		// readUIMessageStream keeps data chunks as parts and mutates them in place
		// when an id repeats; hand it a copy so the published chunk stays intact.
		void writer.write({ ...chunk }).catch(() => {});
	};
	const abort = new AbortController();
	const persister = new PartsPersister(
		turn.saveParts,
		(error) => abort.abort(error),
		ai.chat?.saveThrottleMs ?? DEFAULT_CHAT_CONFIG.saveThrottleMs,
	);
	const initial: ChatUIMessage = {
		id: turn.assistantMessageId,
		role: 'assistant',
		metadata: { created_at: input.createdAt },
		parts: [],
	};
	const persisted = (async () => {
		for await (const message of readUIMessageStream<ChatUIMessage>({
			stream: outbound.readable,
			message: initial,
			onError: () => abort.abort(new UnavailableError(INVALID_RESPONSE)),
		})) {
			persister.update(toStoredParts(message));
		}
	})();
	const turnSignal = AbortSignal.any([signal, abort.signal]);
	let parts: ConversationMessagePart[];
	const emitText = (text: string) => {
		if (text.length > remaining) return;
		const id = crypto.randomUUID();
		emit({ type: 'text-start', id });
		emit({ type: 'text-delta', id, delta: text });
		emit({ type: 'text-end', id });
	};
	try {
		emit({ type: 'start', messageId: turn.assistantMessageId });
		emit({ type: 'message-metadata', messageMetadata: { created_at: input.createdAt } });
		const { runtime, agentContext } = input;
		const selections = turn.selections ?? {};
		if (selections.repositories?.length) requireCapability(runtime.capabilities, 'repositories');
		let skills = resolveChatSkills(agentContext?.skills, deps.deploymentSkills);
		if (skills.size > 0) requireCapability(runtime.capabilities, 'skills');
		// An early interruption can leave a pinned request without a reply.
		// Only the originating task may recover it and its attachments.
		const history = input.messages.filter((message, index, messages) => {
			if (message.metadata.skill_issue) return false;
			if (
				message.role !== 'user' ||
				index === messages.length - 1 ||
				message.id === turn.resumeMessageId
			)
				return true;
			const reply = messages[index + 1];
			if (reply.role === 'assistant') return !reply.metadata.skill_issue;
			return !message.metadata.requested_skills?.length;
		});
		if (history.some((message) => message.metadata.attachments?.length))
			requireCapability(runtime.capabilities, 'attachments');
		const catalog = await withAbortSignal(
			runtimeSkillReferences(skills, selections.skills),
			turnSignal,
		);
		const { references, unavailable } = catalog;
		if (unavailable.length > 0) {
			await turn.checkpoint({
				type: 'skill_issue',
				value: { reason: 'unavailable', names: unavailable },
			});
			throw new ValidationError('A selected skill is unavailable or has changed. Select it again.');
		}
		const selectedNames = selections.skills?.map((skill) => skill.name) ?? [];
		let confirmedSelection = false;
		const recordLoaded = async (
			names: string[],
			explicit: boolean,
			beforeConfirm?: () => Promise<void>,
		) => {
			await turn.checkpoint({
				type: 'loaded_skills',
				value: names.map((name) => catalog.pins.get(name)!),
				confirm: async (snapshot) => {
					const visible = await input.authorizeSkillLoad(explicit, runtimeSignal);
					await beforeConfirm?.();
					runtimeSignal.throwIfAborted();
					if (explicit) confirmedSelection = true;
					if (visible)
						emit({ type: 'message-metadata', messageMetadata: { loaded_skills: snapshot } });
				},
			});
		};
		const previews = new Map<string, string>();
		const repositories = selections.repositories ?? [];
		const hasPins = repositories.some(isPinnedRepository);
		if (runtime.capabilities.has('externalTools')) {
			const warnings = await session.discoverExternal(
				turnSignal,
				skillToolCount(skills, input.toolContext),
				input.toolContext.conversationId,
				hasPins,
			);
			if (warnings.length > 0) emitText(`${warnings.join('\n')}\n\n`);
		}
		const answerLimit = new AbortController();
		const execution = new AbortController();
		const runSignal = AbortSignal.any([turnSignal, answerLimit.signal]);
		const runtimeSignal = AbortSignal.any([runSignal, execution.signal]);
		const runtimeSelections = selections.skills?.map(({ name, revision }) => ({ name, revision }));
		const tools = session.buildTools({
			...input.toolContext,
			turn,
			emit,
			signal: runtimeSignal,
			fileNames: [
				...pinnedFileNames(repositories),
				...history.flatMap(({ metadata }) => metadata.attachments?.map((file) => file.name) ?? []),
			],
			skillPins: catalog.pins,
			async onSkillUpdated(review, revision) {
				const updated = new Map(skills);
				applySkillUpdate(updated, review, revision);
				const refreshed = await runtimeSkillReferences(updated);
				// Publish bodies, cache keys and pins together, even with concurrent read-only calls.
				skills = updated;
				references.splice(0, references.length, ...refreshed.references);
				for (const [name, pin] of refreshed.pins) catalog.pins.set(name, pin);
				for (const selection of runtimeSelections ?? []) {
					if (selection.revision !== undefined)
						selection.revision = catalog.pins.get(selection.name)!.revision;
				}
				const inherited = [...skills.values()].filter((skill) => 'integration' in skill);
				const description = skillUpdateDescription(inherited);
				if (description) tools.propose_skill_update.description = description;
			},
		});
		if (hasPins)
			Object.assign(tools, repositoryTools(repositories, input, session, runtimeSignal, previews));
		if (skills.size > 0) {
			tools.load_agent_skill = {
				source: 'hub',
				readOnly: true,
				description:
					'Load the complete instructions by name. Supply a relative references/ path to read one text reference. Assets require a sandbox. Imported scripts cannot run here.',
				inputSchema: {
					type: 'object',
					properties: {
						name: { type: 'string', enum: [...skills.keys()] },
						path: { type: 'string', maxLength: MAX_SUPPORT_PATH },
					},
					required: ['name'],
					additionalProperties: false,
				},
				execute: async (value, toolCallId) => {
					runtimeSignal.throwIfAborted();
					const exhausted = reserveToolCall(session.state);
					if (exhausted) return exhausted;
					const callDeps = await session.authorizeCall(runtimeSignal);
					const args = isRecord(value) ? value : {};
					const skill = typeof args.name === 'string' ? skills.get(args.name) : undefined;
					if (!skill) throw new Error('Unknown agent skill.');
					let content = skill.content;
					await recordLoaded([skill.name], false, async () => {
						if ('path' in args) {
							content = await loadSkillReference(
								{
									deps: callDeps,
									pid: input.pid,
									principal: input.principal,
									signal: runtimeSignal,
								},
								skill,
								args.path,
							);
						}
					});
					previews.set(toolCallId, 'Skill loaded');
					input.toolContext.telemetry?.tool(
						'load_agent_skill',
						toolCallId,
						value,
					)('complete', content);
					return content;
				},
			};
		}
		await session.authorizeCall(runtimeSignal);
		const activeText = new Set<string>();
		// Runtime IDs can restart at each step. The UI, previews and permission cards
		// all need the same unique ID over the entire assistant message.
		const stepIds = new Map<string, string>();
		const usedIds = new Set<string>();
		const transcriptId = (id: string) => {
			const existing = stepIds.get(id);
			if (existing !== undefined) return existing;
			const next = usedIds.has(id) ? crypto.randomUUID() : id;
			usedIds.add(next);
			stepIds.set(id, next);
			return next;
		};
		let visible = false;
		const request: RuntimeInput = {
			instructions: {
				rules: ai.rules,
				inherited: agentContext?.instructions,
				projectContext: input.context,
			},
			skills: references,
			selections: {
				skills: runtimeSelections,
				repositories: structuredClone(selections.repositories),
			},
			messages: history.map((message) =>
				filterSkillHistory(message, { catalog: false, reviews: false }),
			),
			continuation: turn.continuation,
			resumeMessageId: turn.resumeMessageId,
			review: turn.review,
			tools,
			budgets: {
				deadlineMs: input.deadlineMs,
				maxAnswerCharacters: remaining,
				maxOutputTokens: Math.min(ai.maxTokens ?? 8192, 65536),
				maxContextCharacters: MAX_TURN_CHARACTERS,
				maxSteps: MAX_PROVIDER_STEPS,
				maxToolCalls: CHAT_LIMITS.toolCallsPerTurn,
			},
		};
		const host: RuntimeHost = {
			signal: runtimeSignal,
			toolLimitReached: () => session.state.toolLimit,
			readSelectedSkills: async () => {
				if (selectedNames.length === 0) return [];
				await input.authorizeSkillLoad(true, runtimeSignal);
				return selectedNames.map((name) => ({
					name,
					content: skills.get(name)!.content,
				}));
			},
			confirmSelectedSkills: async () => {
				runtimeSignal.throwIfAborted();
				if (selectedNames.length > 0) await recordLoaded(selectedNames, true);
			},
			readAttachment: async (id) => {
				runtimeSignal.throwIfAborted();
				const file = await withAbortSignal(input.readAttachment(id), runtimeSignal);
				await session.authorizeCall(runtimeSignal);
				return { bytes: file.bytes };
			},
			emit: (event) => {
				runtimeSignal.throwIfAborted();
				if (event.type === 'start-step') visible = false;
				if (event.type === 'finish-step') stepIds.clear();
				if (event.type === 'text-start') {
					if (activeText.has(event.id)) throw new UnavailableError(INVALID_RESPONSE);
					activeText.add(event.id);
				}
				if (event.type === 'text-end') activeText.delete(event.id);
				if (event.type === 'text-delta') {
					if (event.delta.length > remaining) {
						const end =
							remaining >= TRUNCATED_MARKER.length
								? remaining - TRUNCATED_MARKER.length
								: remaining;
						const delta = event.delta.slice(0, end).replace(/[\uD800-\uDBFF]$/, '');
						if (delta) emit({ type: 'text-delta', id: event.id, delta });
						emit({ type: 'text-end', id: event.id });
						answerLimit.abort();
						return;
					}
					if (event.delta.trim()) visible = true;
				}
				const part =
					'toolCallId' in event ? { ...event, toolCallId: transcriptId(event.toolCallId) } : event;
				if (part.type === 'tool-output-available' && previews.has(part.toolCallId))
					part.output = previews.get(part.toolCallId);
				const chunk = sanitizeChunk(part);
				if (chunk) emit(chunk);
			},
		};
		// A detached tool can still be waiting on consent when the adapter returns.
		const pending = new Set<Promise<unknown>>();
		for (const tool of Object.values(tools)) {
			const execute = tool.execute;
			tool.execute = (args, id) => {
				const call = execute(args, transcriptId(id));
				pending.add(call);
				const settled = () => pending.delete(call);
				void call.then(settled, settled);
				return call;
			};
		}
		const run = async () => {
			try {
				return await runtime.run(request, host);
			} finally {
				execution.abort();
			}
		};
		let result: RuntimeResult;
		try {
			result = await withAbortSignal(run(), runSignal);
		} catch (error) {
			if (!answerLimit.signal.aborted) throw error;
			result = { type: 'paused', reason: 'context_limit', truncated: true };
		} finally {
			await Promise.allSettled(pending);
		}
		turnSignal.throwIfAborted();
		if (result.type === 'failed' || (result.type === 'complete' && activeText.size > 0))
			throw new UnavailableError(INVALID_RESPONSE);
		if (result.type === 'paused') {
			if (result.reason === 'context_limit' && selectedNames.length > 0 && !confirmedSelection)
				await turn.checkpoint({ type: 'skill_issue', value: { reason: 'context_limit' } });
			await turn.checkpoint({ type: 'paused', reason: result.reason });
			emitText(
				result.truncated && (visible || answerLimit.signal.aborted)
					? TRUNCATED_MARKER
					: LIMIT_MESSAGE,
			);
		} else if (!visible) {
			throw new UnavailableError('The AI provider ended without a final answer');
		}
	} catch (error) {
		if (turn.stopSignal.aborted)
			throw turn.stopSignal.reason instanceof ChatTurnStoppedError
				? turn.stopSignal.reason
				: new ChatTurnStoppedError();
		if (signal.aborted && signal.reason instanceof Error) throw signal.reason;
		throw error;
	} finally {
		closed = true;
		await writer.close().catch(() => {});
		await persisted;
		parts = await persister.flush();
	}
	turnSignal.throwIfAborted();
	return parts.map((part) => (part.type === 'text' ? { ...part, state: 'done' as const } : part));
}
