const PREFIX = 'marimohub.chat.last-conversation.';

/**
 * Remembers the conversation each tab had open per user and project.
 *
 * Session storage scopes the memory to the tab: a return in the same tab
 * reopens the conversation, a new tab starts at home. Browsers can block
 * storage access, so every failure reads as "nothing remembered".
 */
export const lastConversation = {
	recall(owner: string, pid: string): string | null {
		return attempt(() => sessionStorage.getItem(storageKey(owner, pid)));
	},
	remember(owner: string, pid: string, cid: string | null): void {
		attempt(() =>
			cid
				? sessionStorage.setItem(storageKey(owner, pid), cid)
				: sessionStorage.removeItem(storageKey(owner, pid)),
		);
	},
};

function attempt<T>(action: () => T): T | null {
	try {
		return action();
	} catch {
		return null;
	}
}

function storageKey(owner: string, pid: string) {
	return PREFIX + JSON.stringify([owner, pid]);
}
