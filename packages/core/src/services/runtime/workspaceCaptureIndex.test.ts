import { describe, expect, it, vi } from 'vitest';
import { PreconditionFailedError } from '../../errors';
import { createNotebookId, createProjectId } from '../../ids';
import { sha256Hex } from '../../internal/sha256';
import { paths } from '../../paths';
import { MemoryBucket } from '@marimo-hub/core/testing/memory-bucket';
import { openWorkspaceCaptureIndex } from './workspaceCaptureIndex';

const bytes = (value: string) => new TextEncoder().encode(value);

function fixture() {
	const bucket = new MemoryBucket();
	const pid = createProjectId();
	const nid = createNotebookId();
	const nb = paths.project(pid).notebook(nid);
	const open = async (generation?: string) => {
		const { objects } = await bucket.list({ prefix: nb.workspaceAt(generation).workspacePrefix });
		return openWorkspaceCaptureIndex(
			bucket,
			pid,
			nid,
			generation,
			new Map(objects.map((o) => [o.key, o])),
		);
	};
	const key = nb.workspaceFile('dir/file');
	const save = async (value = 'ABC') => {
		const index = await open();
		await index.put(key, bytes(value));
		await index.finish();
		return (await bucket.head(key))!.etag;
	};
	return { bucket, open, nb, key, save };
}

describe('workspace capture index', () => {
	it('reuses verified content across reopens and rewrites only edited files', async () => {
		const { bucket, open, nb, key } = fixture();
		const empty = nb.workspaceFile('__proto__');
		const marker = nb.workspaceFile('empty/.marimohub-directory');
		const save = async (value: string) => {
			const index = await open();
			await index.put(key, bytes(value));
			await index.put(empty, bytes(''));
			await index.put(marker, bytes(''));
			await index.finish();
			const objects = await bucket.list();
			return new Map(objects.objects.map(({ key, etag }) => [key, etag]));
		};
		const initial = await save('a');
		expect(await save('a')).toEqual(initial);
		const edited = await save('b');
		expect(edited.get(key)).not.toBe(initial.get(key));
		expect(edited.get(empty)).toBe(initial.get(empty));
		expect(edited.get(marker)).toBe(initial.get(marker));
		expect(await (await bucket.get(key))!.text()).toBe('b');
	});

	it('does not trust a missing, externally changed or interrupted object', async () => {
		const { bucket, key, open, save } = fixture();
		await save();
		const interrupted = await open();
		await interrupted.put(key, bytes('XYZ'));
		expect((await open()).previous(key)).toBeUndefined();
		await save();
		expect(await (await bucket.get(key))!.text()).toBe('ABC');
		await bucket.delete(key);
		expect((await open()).previous(key)).toBeUndefined();
		await save();
		expect(await (await bucket.get(key))!.text()).toBe('ABC');
	});

	it('does not reuse an index when the store cannot validate ETags', async () => {
		const { bucket, save, key, open } = fixture();
		const first = await save();
		const list = bucket.list.bind(bucket);
		bucket.list = async (options) => {
			const page = await list(options);
			return { ...page, objects: page.objects.map((object) => ({ ...object, etag: '' })) };
		};
		expect((await open()).previous(key)).toBeUndefined();
		expect(await save()).not.toBe(first);
	});

	it('keeps the latest contents if a stale writer races creation or replacement', async () => {
		const { bucket, open, key, save } = fixture();
		for (const value of ['first', 'second']) {
			const stale = await open();
			await save(value);
			await expect(stale.put(key, bytes('old'))).rejects.toBeInstanceOf(PreconditionFailedError);
			expect(await (await bucket.get(key))!.text()).toBe(value);
		}
	});

	it('never lets delayed publication replace a newer completed index', async () => {
		const { bucket, key, open, save, nb } = fixture();
		const interrupted = await open();
		await interrupted.put(key, bytes('first'));
		await save('second');
		const head = await bucket.head(nb.workspaceCaptureIndex);
		using log = vi.spyOn(console, 'error').mockImplementation(() => {});
		await interrupted.finish();
		expect(log).toHaveBeenCalledOnce();
		expect(await bucket.head(nb.workspaceCaptureIndex)).toEqual(head);
		expect((await open()).previous(key)?.sha256).toBe(await sha256Hex('second'));
	});

	it('rejects an index from a different generation and forgets removed entries', async () => {
		const { bucket, open, key, nb, save } = fixture();
		await save();
		const next = await open('01ARZ3NDEKTSV4RRFFQ69G5FAV');
		expect(next.previous(key)).toBeUndefined();
		const moved = nb.workspaceFile('moved');
		const capture = await open();
		await capture.put(moved, bytes('ABC'));
		await bucket.delete(key);
		await capture.finish();
		const fresh = await open();
		expect(fresh.previous(moved)?.sha256).toBe(await sha256Hex('ABC'));
		expect(fresh.previous(key)).toBeUndefined();
	});

	it('keeps stream and regular digests distinct, even when sizes and hashes coincide', async () => {
		const { bucket, open, key, save } = fixture();
		const index = await open();
		const object = await bucket.put(key, 'XYZ');
		index.record(key, object, await sha256Hex('ABC'), 'blocks');
		await index.finish();
		const next = await open();
		expect(next.previous(key)?.kind).toBe('blocks');
		next.retain(key);
		await next.finish();
		expect((await open()).previous(key)?.kind).toBe('blocks');
		await save();
		expect(await (await bucket.get(key))!.text()).toBe('ABC');
	});

	it.each(['missing', 'invalid', 'corrupt'])('recaptures after a %s index', async (failure) => {
		const { bucket, nb, key, open, save } = fixture();
		await save('XYZ');
		const path = nb.workspaceCaptureIndex;
		const original = await (await bucket.get(path))!.text();
		if (failure === 'missing') await bucket.delete(path);
		else
			await bucket.put(
				path,
				failure === 'invalid'
					? '{'
					: original.replace(await sha256Hex('XYZ'), await sha256Hex('ABC')),
			);
		expect((await open()).previous(key)).toBeUndefined();
		await save();
		expect(await (await bucket.get(key))!.text()).toBe('ABC');
		expect((await open()).previous(key)?.sha256).toBe(await sha256Hex('ABC'));
	});
});
