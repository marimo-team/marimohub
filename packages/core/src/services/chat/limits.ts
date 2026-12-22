/** Hard ceilings shared by the service, the API turn runner, and the UI. */
export const CHAT_LIMITS = {
	messageCharacters: 8000,
	answerCharacters: 24000,
	conversationCharacters: 96000,
	/** Messages per conversation before sends are refused; the schema allows one more turn. */
	messagesPerConversation: 78,
	toolCallsPerTurn: 24,
	repositories: 4,
	repositoryPaths: 8,
	repositoryPathCharacters: 512,
	repositoryDirectoryPages: 34,
	skillsPerTurn: 16,
	conversationsPerProject: 50,
	previewCharacters: 2000,
	consentDetailCharacters: 20_000,
	conversationRecordCharacters: 480_000,
	rememberedGrants: 200,
} as const;

export function truncateChatTitle(value: string): string {
	return value.slice(0, 120).replace(/[\uD800-\uDBFF]$/, '');
}
