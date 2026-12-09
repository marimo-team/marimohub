import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { expectError, expectOk, expectPage } from './index';

const success = (data: unknown) => Response.json({ success: true, data });

describe('response helpers', () => {
	it('checks each item against the route schema and keeps extra wire fields visible', async () => {
		await expect(
			expectPage(success({ items: [{}], next_cursor: null }), 'projects.list'),
		).rejects.toThrow('projects.list/200');
		expect(
			await expectOk(success({ items: [], next_cursor: null, extra: 1 }), 'projects.list'),
		).toHaveProperty('extra', 1);
	});
	it('checks the cursor and invokes a private endpoint decoder for each item', async () => {
		await expect(expectPage(success({ items: [] }))).rejects.toThrow();
		await expect(
			expectPage(success({ items: [42], next_cursor: null }), z.string().parse),
		).rejects.toThrow();
	});
	it('rejects invalid success and error envelopes', async () => {
		await expect(expectOk(Response.json({ data: {} }))).rejects.toThrow();
		await expect(
			expectError(Response.json({ success: false, error: {} }, { status: 400 }), 400),
		).rejects.toThrow();
	});
});
