import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lastConversation } from './lastConversation';

const blocked = (method: 'getItem' | 'setItem' | 'removeItem') =>
	vi.spyOn(Storage.prototype, method).mockImplementation(() => {
		throw new DOMException('blocked', 'SecurityError');
	});

describe('lastConversation', () => {
	beforeEach(() => sessionStorage.clear());
	afterEach(() => vi.restoreAllMocks());

	it('keeps one remembered conversation per project', () => {
		lastConversation.remember('alice', 'sales', 'conversation-1');
		lastConversation.remember('alice', 'finance', 'conversation-2');
		expect(lastConversation.recall('alice', 'sales')).toBe('conversation-1');
		expect(lastConversation.recall('alice', 'finance')).toBe('conversation-2');
		expect(lastConversation.recall('alice', 'ops')).toBeNull();
		expect(lastConversation.recall('bob', 'sales')).toBeNull();
	});

	it('forgets a project when remembering null', () => {
		lastConversation.remember('alice', 'sales', 'conversation-1');
		lastConversation.remember('alice', 'sales', null);
		expect(lastConversation.recall('alice', 'sales')).toBeNull();
	});

	it('recalls nothing when storage reads throw', () => {
		blocked('getItem');
		expect(lastConversation.recall('alice', 'sales')).toBeNull();
	});

	it('swallows storage write failures', () => {
		blocked('setItem');
		blocked('removeItem');
		expect(() => lastConversation.remember('alice', 'sales', 'conversation-1')).not.toThrow();
		expect(() => lastConversation.remember('alice', 'sales', null)).not.toThrow();
	});
});
