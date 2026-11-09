import { describe, expect, it, vi } from 'vitest';
import type { RenderSnapshot } from '@marimo-hub/host-protocol/bridge';
import { ACTOR, setupTestEnv } from '../../testing/fixtures';
import { sha256Hex } from '../../internal/sha256';
import { paths } from '../../paths';

async function setup() {
	const env = await setupTestEnv();
	const project = await env.projects.createProject({ name: 'Renders', description: '' }, ACTOR);
	const notebook = await env.notebooks.createNotebook(
		project.id,
		{ title: 'N', description: '', code: 'old' },
		ACTOR,
	);
	const render: RenderSnapshot = {
		format: 1,
		captured_at: '2026-11-06T00:00:00.000Z',
		source_sha256: await sha256Hex('saved'),
		marimo_version: 'preview',
		document: {
			notebook_id: 'saved',
			order: [],
			app_config: {},
			etag: 'd',
			saved_etag: 'd',
			order_etag: 'o',
			app_config_etag: 'a',
			version: 1,
		},
		cells: [],
		executions: [],
		console: [],
		displays: [],
	};
	return {
		...env,
		project,
		notebook,
		render,
		save: (code = 'saved', snapshot = render) =>
			env.notebooks.commitSession(project.id, notebook.id, { code, render: snapshot }, ACTOR),
		read: () => env.notebooks.getRenderSnapshot(project.id, notebook.id),
	};
}

describe('version-bound renders', () => {
	it('deduplicates unchanged captures without blob or descriptor writes', async () => {
		const env = await setup();
		const first = await env.save();
		const previous = await env.read();
		const put = vi.spyOn(env.bucket, 'put');
		const remove = vi.spyOn(env.bucket, 'delete');
		await env.save('saved', { ...env.render, captured_at: '2026-11-06T00:01:00.000Z' });
		expect(
			put.mock.calls.filter(([key]) => key.includes('/renders/') || key.endsWith('/version.json')),
		).toEqual([]);
		expect(remove).not.toHaveBeenCalled();
		expect((await env.read())?.descriptor).toEqual(previous?.descriptor);
		const key = paths
			.project(env.project.id)
			.notebook(env.notebook.id)
			.version(first!.versionId)
			.render(previous!.descriptor.digest);
		expect(await (await env.bucket.get(key))!.text()).not.toContain('captured_at');
	});
	it('reuses a previous digest after an A to B to A change', async () => {
		const env = await setup();
		await env.save();
		const first = await env.read();
		await env.save('saved', {
			...env.render,
			captured_at: '2026-11-06T00:01:00.000Z',
			marimo_version: 'preview-next',
		});
		await env.save('saved', { ...env.render, captured_at: '2026-11-06T00:02:00.000Z' });
		expect((await env.read())?.descriptor.digest).toBe(first?.descriptor.digest);
	});

	it.each(['new-version', 'deleted'] as const)(
		'discards a snapshot if its notebook changes during the read: %s',
		async (change) => {
			const env = await setup();
			await env.save();
			const get = env.bucket.get.bind(env.bucket);
			let raced = false;
			vi.spyOn(env.bucket, 'get').mockImplementation(async (key, ...args) => {
				const result = await get(key, ...args);
				if (!raced && key.includes('/renders/')) {
					raced = true;
					if (change === 'deleted')
						await env.notebooks.deleteNotebook(env.project.id, env.notebook.id, ACTOR);
					else await env.save('changed code');
				}
				return result;
			});
			expect(await env.read()).toBeNull();
		},
	);
	it('preserves a published artifact when its CAS acknowledgement is lost', async () => {
		const env = await setup();
		await env.notebooks.commitSession(env.project.id, env.notebook.id, { code: 'saved' }, ACTOR);
		const put = env.bucket.put.bind(env.bucket);
		vi.spyOn(env.bucket, 'put').mockImplementation(async (key, ...args) => {
			const result = await put(key, ...args);
			if (key.endsWith('/version.json') && args[1]?.onlyIfEtagMatches)
				throw new Error('acknowledgement lost');
			return result;
		});
		await expect(env.save()).resolves.toMatchObject({ newVersion: false });
		expect((await env.read())?.render).toEqual(env.render);
	});
	it('keeps the prior snapshot when descriptor publication fails before the write', async () => {
		const env = await setup();
		await env.save();
		const put = env.bucket.put.bind(env.bucket);
		vi.spyOn(env.bucket, 'put').mockImplementation(async (key, ...args) => {
			if (key.endsWith('/version.json') && args[1]?.onlyIfEtagMatches)
				throw new Error('storage offline');
			return put(key, ...args);
		});
		await env.save('saved', {
			...env.render,
			captured_at: '2026-11-06T00:01:00.000Z',
			marimo_version: 'preview-next',
		});
		expect((await env.read())?.render).toEqual(env.render);
	});
	it('publishes a digest-verified artifact and never falls back to an older version', async () => {
		const env = await setup();
		expect(await env.read()).toBeNull();
		const committed = await env.save();
		expect(await env.read()).toMatchObject({ versionId: committed!.versionId, render: env.render });
		await env.save('new source');
		expect(await env.read()).toBeNull();
	});
	it('updates same-code renders, rejects older captures, and retains reusable blobs', async () => {
		const env = await setup();
		const first = await env.save();
		const previous = await env.read();
		const newer = {
			...env.render,
			captured_at: '2026-11-06T00:01:00.000Z',
			marimo_version: 'preview-next',
		};
		expect((await env.save('saved', newer))!.versionId).toBe(first!.versionId);
		await env.save();
		expect((await env.read())!.render.captured_at).toBe(newer.captured_at);
		expect(
			await env.bucket.get(
				paths
					.project(env.project.id)
					.notebook(env.notebook.id)
					.version(first!.versionId)
					.render(previous!.descriptor.digest),
			),
		).not.toBeNull();
	});
	it('does not fail a save when artifact storage fails', async () => {
		const env = await setup();
		const put = env.bucket.put.bind(env.bucket);
		vi.spyOn(env.bucket, 'put').mockImplementation((key, ...args) => {
			if (key.includes('/renders/')) throw new Error('storage unavailable');
			return put(key, ...args);
		});
		await expect(env.save()).resolves.toMatchObject({ newVersion: true });
		expect(await env.notebooks.getNotebookContent(env.project.id, env.notebook.id)).toBe('saved');
		expect(await env.read()).toBeNull();
	});
	it('falls back on corrupt artifacts', async () => {
		const env = await setup();
		const saved = await env.save();
		const read = await env.read();
		await env.bucket.put(
			paths
				.project(env.project.id)
				.notebook(env.notebook.id)
				.version(saved!.versionId)
				.render(read!.descriptor.digest),
			'{}',
		);
		expect(await env.read()).toBeNull();
	});

	it('keeps the newer descriptor when an older capture publishes late', async () => {
		const env = await setup();
		await env.notebooks.commitSession(env.project.id, env.notebook.id, { code: 'saved' }, ACTOR);
		let release!: () => void;
		let entered!: () => void;
		const paused = new Promise<void>((resolve) => {
			release = resolve;
		});
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const put = env.bucket.put.bind(env.bucket);
		let pause = true;
		vi.spyOn(env.bucket, 'put').mockImplementation(async (key, ...args) => {
			const result = await put(key, ...args);
			if (pause && key.includes('/renders/')) {
				pause = false;
				entered();
				await paused;
			}
			return result;
		});
		const older = env.save();
		await started;
		const newer = {
			...env.render,
			captured_at: '2026-11-06T00:01:00.000Z',
			marimo_version: 'preview-next',
		};
		await env.save('saved', newer);
		release();
		await older;
		expect((await env.read())!.render.captured_at).toBe(newer.captured_at);
	});
});
