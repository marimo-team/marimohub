import { act } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { jsonOk, renderHookWithClient } from '@/test/render';
import { useConnectionSetup } from './integrationSetup';

afterEach(() => vi.unstubAllGlobals());

it.each([{ id: 'intg-saved' }, {}, null])(
	'keeps drafts private and blocks replay with receipt %j',
	async (receipt) => {
		const fetch = vi.fn(async () => jsonOk(receipt, { status: 201 }));
		vi.stubGlobal('fetch', fetch);
		const { client, result } = renderHookWithClient(() => useConnectionSetup('pid', 'actor'));
		const save = () => result.current.save('postgres', 'sales', { password: 'private-fixture' });
		await act(save);
		if (receipt?.id) expect(result.current.savedId).toBe(receipt.id);
		else expect(result.current.failure).toBe(0);
		await act(save);
		expect(fetch).toHaveBeenCalledOnce();
		const cached = [...client.getQueryCache().getAll(), ...client.getMutationCache().getAll()];
		expect(JSON.stringify(cached.map((entry) => entry.state))).not.toContain('private-fixture');
	},
);
