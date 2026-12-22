import type {
	Conversation,
	ConversationContinuation,
	ConversationSelections,
} from '@marimo-hub/core/chat';
import type { SkillRequirement } from '@marimo-hub/core/skill-bundle';
import { ValidationError } from '@marimo-hub/core/errors';

export type ChatSelections = ConversationSelections;
export type SkillSelection = NonNullable<ChatSelections['skills']>[number];

export interface SkillReference {
	name: string;
	revision: string;
	cacheKey: string;
	description?: string;
	directory?: string;
	requirements?: readonly SkillRequirement[];
}

export type ChatCapability = 'skills' | 'attachments' | 'repositories' | 'externalTools';

export function requireCapability(
	capabilities: ReadonlySet<ChatCapability>,
	capability: ChatCapability,
) {
	if (!capabilities.has(capability))
		throw new ValidationError(`The chat runtime does not support ${capability}.`);
}

export interface RuntimeTool {
	source: 'hub' | 'external';
	description: string;
	inputSchema: Record<string, unknown>;
	readOnly: boolean;
	execute(input: unknown, toolCallId: string): Promise<unknown>;
}

export interface RuntimeInput {
	instructions: { rules?: string; inherited?: string; projectContext: string };
	skills: readonly SkillReference[];
	selections: {
		skills?: readonly Omit<SkillSelection, 'ref'>[];
		repositories?: ChatSelections['repositories'];
	};
	messages: Conversation['messages'];
	continuation?: ConversationContinuation;
	resumeMessageId?: string;
	review?: ConversationContinuation;
	tools: Readonly<Record<string, RuntimeTool>>;
	budgets: {
		deadlineMs: number;
		maxOutputTokens: number;
		maxAnswerCharacters: number;
		maxContextCharacters: number;
		maxSteps: number;
		maxToolCalls: number;
	};
}

type ToolInput = { toolCallId: string; toolName: string };

// Permission cards, metadata and stream lifecycle events originate exclusively in Hub.
export type RuntimeEvent =
	| { type: 'text-start' | 'text-end'; id: string }
	| { type: 'text-delta'; id: string; delta: string }
	| { type: 'start-step' | 'finish-step' }
	| ({ type: 'tool-input-start' } & ToolInput)
	| ({ type: 'tool-input-available'; input: unknown } & ToolInput)
	| ({ type: 'tool-input-error'; input: unknown; errorText: string } & ToolInput)
	| { type: 'tool-output-available'; toolCallId: string; output: unknown }
	| { type: 'tool-output-error'; toolCallId: string; errorText: string };

export interface RuntimeHost {
	signal: AbortSignal;
	emit(event: RuntimeEvent): void;
	readSelectedSkills(): Promise<{ name: string; content: string }[]>;
	confirmSelectedSkills(): Promise<void>;
	readAttachment(id: string): Promise<{ bytes: Uint8Array }>;
	toolLimitReached(): boolean;
}

export type RuntimeResult =
	| { type: 'complete' }
	| { type: 'paused'; reason: 'context_limit' | 'tool_limit'; truncated?: boolean }
	| { type: 'failed' };

export interface ChatRuntime {
	readonly capabilities: ReadonlySet<ChatCapability>;
	run(input: RuntimeInput, host: RuntimeHost): Promise<RuntimeResult>;
}
