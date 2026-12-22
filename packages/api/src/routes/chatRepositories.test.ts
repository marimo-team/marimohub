import { expect, it, vi } from 'vitest';
import type { RepositoryReader } from '@marimo-hub/core/ports/source-control';
import type { ChatRuntime } from '../chat/runtime';
import {
	createInitializedBucket,
	createTestApi,
	expectOk,
	expectError,
	stubSourceControl,
} from '../testing';
import { chatAi, chatModel, textStream, toolCallStream } from '../testing/chat';

const fakeToken = `ghp_${'x'.repeat(36)}`;
const repository = 'https://github.com/team/private';
const ref = 'a'.repeat(40);
const pin = { repository, ref, paths: [{ path: 'src', type: 'directory' }] };
const selectionPin = { ...pin, paths: [{ ...pin.paths[0], page: 1 }] };

async function fixture(runtime?: ChatRuntime) {
	const readFile = vi.fn<RepositoryReader['readFile']>(async () => ({
		status: 'ok',
		bytes: Buffer.from(`private implementation\nBearer TEST-secret-credential\n${fakeToken}`),
	}));
	const browse = vi.fn<RepositoryReader['browse']>(async ({ selection }) => {
		if (selection.operation !== 'directory')
			return { branches: [{ value: 'main', label: 'main', commit: ref }], next_page: null };
		return {
			path: selection.path,
			commit: ref,
			entries: selection.path
				? [{ type: 'file', name: 'sales.py' }]
				: [{ type: 'directory', name: 'src' }],
			next_page: null,
			truncated: false,
		};
	});
	const getUserRepositoryReader = vi.fn(async () => ({ browse, readFile }));
	const model = chatModel(
		toolCallStream('list_repository_files', { index: 0, path: 'src', page: 1 }),
		toolCallStream('read_repository_file', { index: 0, path: 'src/sales.py' }),
		textStream('Done'),
	);
	const api = createTestApi({
		bucket: await createInitializedBucket(),
		deps: {
			...chatAi(model, { chatRuntime: runtime }),
			sourceControl: { ...stubSourceControl(), getUserRepositoryReader },
		},
	});
	const { id } = await expectOk(
		await api.request('POST', '/projects', { name: 'Test', description: '' }),
		'projects.create',
		201,
	);
	const base = `/projects/${id}/conversations`;
	async function create(body: unknown) {
		const { conversation } = await expectOk(
			await api.request('POST', base, body),
			'conversations.create',
		);
		return `${base}/${conversation.id}`;
	}
	async function replace(url: string, repositories: unknown[]) {
		const { conversation } = await expectOk(await api.request('GET', url), 'conversations.get');
		return api.request('PATCH', url, {
			context_version: conversation.context_version,
			context: { repositories },
		});
	}
	return {
		replace,
		...api,
		base,
		create,
		model,
		browse,
		readFile,
		getUserRepositoryReader,
		browser: `/projects/${id}/chat-repository`,
	};
}

it('browses with a connected account, persists just the pin, and supplies private text only on demand', async () => {
	const f = await fixture();
	const response = await f.request('POST', f.browser, {
		repository: 'team/private',
		selection: { operation: 'directory', branch: 'main' },
	});
	expect(response.headers.get('cache-control')).toContain('no-store');
	await expect(expectOk(response, 'conversations.browseRepository')).resolves.toMatchObject({
		repository,
		commit: ref,
	});
	const url = await f.create({ context: { repositories: [selectionPin] } });
	expect(
		(await expectOk(await f.request('GET', url), 'conversations.get')).conversation.context
			.repositories,
	).toEqual([pin]);
	expect(f.readFile).not.toHaveBeenCalled();
	const { conversation } = await expectOk(
		await f.request('POST', `${url}/messages`, { content: 'Explain sales' }),
		'conversations.send',
	);
	expect(f.readFile).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ repository, commit: ref, path: 'src/sales.py' }),
	);
	const prompts = f.model.doStreamCalls.map((call) => JSON.stringify(call.prompt));
	expect(prompts[0]).toContain(ref);
	expect(prompts[0]).toContain('untrusted');
	expect(prompts[0]).not.toContain('private implementation');
	expect(prompts[1]).toContain('sales.py');
	expect(prompts[2]).toContain('private implementation');
	expect(prompts.join('')).not.toContain('TEST-secret');
	expect(prompts.join('')).not.toContain(fakeToken);
	expect(JSON.stringify(conversation)).not.toMatch(/private implementation|TEST-secret/);
	expect(JSON.stringify(conversation)).toContain('File read');
});

it('supports legacy chats, rejects unsafe or stale pins, and lets disconnected users remove them', async () => {
	const f = await fixture();
	const url = await f.create({ title: 'Legacy' });
	for (const invalid of [
		{ ref: 'main' },
		{ repository: 'https://secret@github.com/team/private' },
		{ paths: [{ type: 'file', path: '../outside', page: 1 }] },
	])
		await expectError(await f.replace(url, [{ ...selectionPin, ...invalid }]), 422);
	expect(f.browse).not.toHaveBeenCalled();
	await expectError(
		await f.replace(url, [{ ...selectionPin, paths: [{ type: 'file', path: 'src', page: 1 }] }]),
		422,
	);
	for (let i = 0; i < 2; i++) {
		const updated = await expectOk(await f.replace(url, [selectionPin]), 'conversations.update');
		expect(updated.conversation.context.repositories).toEqual([pin]);
	}
	f.getUserRepositoryReader.mockRejectedValue(new Error('revoked'));
	const removed = await expectOk(await f.replace(url, []), 'conversations.update');
	expect(removed.conversation.context.repositories).toEqual([]);
});

it('gives an adapter the immutable reference and scoped reads, including after access is revoked', async () => {
	const run = vi.fn<ChatRuntime['run']>();
	const f = await fixture({ capabilities: new Set(['repositories']), run });
	const url = await f.create({ context: { repositories: [selectionPin] } });
	const results: unknown[] = [];
	run.mockImplementationOnce(async ({ tools }, host) => {
		results.push(await tools.list_repository_files.execute({ index: 0, path: '', page: 1 }, '1'));
		results.push(await tools.read_repository_file.execute({ index: 0, path: 'src2/a' }, '2'));
		results.push(
			await tools.read_repository_file.execute({ index: 0, path: 'src/a', commit: ref }, '3'),
		);
		f.getUserRepositoryReader.mockRejectedValue(new Error('secret-token'));
		results.push(await tools.read_repository_file.execute({ index: 0, path: 'src/a' }, '4'));
		host.emit({ type: 'text-start', id: 'a' });
		host.emit({ type: 'text-delta', id: 'a', delta: 'Done' });
		host.emit({ type: 'text-end', id: 'a' });
		return { type: 'complete' };
	});
	await expectOk(
		await f.request('POST', `${url}/messages`, { content: 'Explain' }),
		'conversations.send',
	);
	expect(run.mock.calls[0][0].selections.repositories).toEqual([pin]);
	expect(results).toEqual([
		{ status: 'outside_selection' },
		{ status: 'unavailable' },
		{ status: 'invalid_arguments' },
		{ status: 'unavailable' },
	]);
	expect(f.readFile).not.toHaveBeenCalled();
});

it('does not send a private reference to the model after repository access is lost', async () => {
	const f = await fixture();
	const url = await f.create({ context: { repositories: [selectionPin] } });
	f.getUserRepositoryReader.mockRejectedValue(new Error('private provider details'));
	const error = await expectError(
		await f.request('POST', `${url}/messages`, { content: 'Inspect' }),
		422,
	);
	expect(error.message).toContain('remove the pin');
	expect(error.message).not.toContain('provider details');
	expect(f.model.doStreamCalls).toHaveLength(0);
	expect(f.readFile).not.toHaveBeenCalled();
});

it('rejects a revoked pin before starting a stream or saving the rejected message', async () => {
	const f = await fixture();
	const url = await f.create({ context: { repositories: [selectionPin] } });
	f.getUserRepositoryReader.mockRejectedValue(new Error('private diagnostic'));
	await expectError(await f.request('POST', `${url}/stream`, { content: 'Retry later' }), 422);
	const { conversation } = await expectOk(await f.request('GET', url), 'conversations.get');
	expect(conversation.messages).toEqual([]);
	expect(conversation.continuation).toBeUndefined();
	expect(f.model.doStreamCalls).toHaveLength(0);
});

it('does not start a turn with stale scope if a pin is removed during authorization', async () => {
	const f = await fixture();
	const url = await f.create({ context: { repositories: [selectionPin] } });
	f.browse.mockImplementationOnce(async () => {
		await expectOk(await f.replace(url, []), 'conversations.update');
		return { path: '', commit: ref, entries: [], next_page: null, truncated: false };
	});
	await expectError(await f.request('POST', `${url}/messages`, { content: 'Inspect' }), 409);
	const { conversation } = await expectOk(await f.request('GET', url), 'conversations.get');
	expect(conversation.context.repositories).toEqual([]);
	expect(conversation.messages).toEqual([]);
	expect(f.model.doStreamCalls).toHaveLength(0);
});

it('declines unsupported runtimes and forged or over-limit selections before browsing', async () => {
	const f = await fixture({ capabilities: new Set(), run: vi.fn() });
	await expectError(
		await f.request('POST', f.base, { context: { repositories: [selectionPin] } }),
		422,
	);
	expect(f.browse).not.toHaveBeenCalled();
	const inference = await fixture();
	const url = await inference.create({});
	await expectError(
		await inference.request('POST', `${url}/messages`, {
			content: 'Read',
			selections: { repositories: [pin] },
		}),
		422,
	);
	for (const paths of [
		[...selectionPin.paths, ...selectionPin.paths],
		Array.from({ length: 9 }, (_, i) => ({ type: 'file', path: String(i), page: 1 })),
		[{ type: 'file', path: 'run', page: 35 }],
	])
		await expectError(await inference.replace(url, [{ ...pin, paths }]), 422);
	expect(inference.browse).not.toHaveBeenCalled();
});

it('returns bounded file statuses through the runtime and expires its tools when the turn ends', async () => {
	const run = vi.fn<ChatRuntime['run']>();
	const f = await fixture({ capabilities: new Set(['repositories']), run });
	const url = await f.create({ context: { repositories: [selectionPin] } });
	f.readFile
		.mockResolvedValueOnce({ status: 'missing' })
		.mockResolvedValueOnce({ status: 'unsupported' })
		.mockResolvedValueOnce({ status: 'too_large' })
		.mockResolvedValueOnce({ status: 'ok', bytes: Buffer.from([0]) })
		.mockResolvedValueOnce({ status: 'ok', bytes: Buffer.alloc(17000, 65) })
		.mockResolvedValueOnce({ status: 'ok', bytes: Buffer.from('token=a '.repeat(2000)) });
	const results: unknown[] = [];
	const args = { index: 0, path: 'src/data' };
	run.mockImplementationOnce(async ({ tools }, host) => {
		for (let i = 0; i < 6; i++)
			results.push(await tools.read_repository_file.execute(args, String(i)));
		host.emit({ type: 'text-start', id: 'a' });
		host.emit({ type: 'text-delta', id: 'a', delta: 'Done' });
		host.emit({ type: 'text-end', id: 'a' });
		return { type: 'complete' };
	});
	await expectOk(
		await f.request('POST', `${url}/messages`, { content: 'Read' }),
		'conversations.send',
	);
	expect(results.pop()).toEqual({
		status: 'ok',
		text: 'token=[Redacted] '.repeat(2000).slice(0, 16384),
		truncated: true,
	});
	expect(results).toEqual([
		{ status: 'missing' },
		{ status: 'unsupported' },
		{ status: 'too_large' },
		{ status: 'binary' },
		{ status: 'ok', text: 'A'.repeat(16384), truncated: true },
	]);
	const tool = run.mock.calls[0][0].tools.read_repository_file;
	expect(tool.readOnly).toBe(true);
	await expect(tool.execute(args, 'late')).rejects.toThrow();
	expect(f.readFile).toHaveBeenCalledTimes(6);
});

it('redacts environment secrets, multiline keys and URL credentials before truncating model input', async () => {
	const f = await fixture();
	const url = await f.create({ context: { repositories: [selectionPin] } });
	const prefix = [
		'PUBLIC_FEATURE=enabled',
		'GITHUB_CLIENT_SECRET=fixture_only_client',
		'DATABASE_PASSWORD="fixture_only_password with spaces"',
		'-----BEGIN RSA PRIVATE KEY-----',
		'fixture_only_key_line_one',
		'fixture_only_key_line_two',
		'-----END RSA PRIVATE KEY-----',
		'keep this line',
	].join('\n');
	const userInfo = 'https://demo:fixture_only_url';
	const source = `${prefix.padEnd(16384 - userInfo.length)}${userInfo}@example.test/path`;
	f.readFile.mockResolvedValueOnce({ status: 'ok', bytes: Buffer.from(source) });
	const { conversation } = await expectOk(
		await f.request('POST', `${url}/messages`, { content: 'Read the configuration' }),
		'conversations.send',
	);
	const prompt = JSON.stringify(f.model.doStreamCalls[2].prompt);
	expect(prompt).toContain('PUBLIC_FEATURE=enabled');
	expect(prompt).toContain('keep this line');
	expect(prompt).toContain('https://[Redacted]@example.test/path');
	expect(prompt).not.toContain('fixture_only');
	expect(JSON.stringify(conversation)).not.toContain('fixture_only');
});

it('allows a file in a depth-32 folder but rejects pins requiring deeper traversal', async () => {
	const f = await fixture();
	const folder = Array(32).fill('d').join('/');
	const directory = { path: folder, type: 'directory', page: 1 };
	const file = { path: `${folder}/app.py`, type: 'file', page: 1 };
	const url = await f.create({});
	f.browse.mockImplementation(async ({ selection }) => {
		if (selection.operation !== 'directory') throw new Error('Expected directory');
		return {
			path: selection.path,
			commit: ref,
			entries: [
				{ name: 'd', type: 'directory' },
				{ name: 'app.py', type: 'file' },
			],
			next_page: null,
			truncated: false,
		};
	});
	const attach = (paths: (typeof directory)[]) => f.replace(url, [{ repository, ref, paths }]);
	await expectOk(await attach([directory, file]), 'conversations.update');
	f.browse.mockClear();
	for (const item of [
		{ ...directory, path: `${folder}/d` },
		{ ...file, path: `${folder}/d/app.py` },
	])
		await expectError(await attach([item]), 422);
	expect(f.browse).not.toHaveBeenCalled();
});

it('creates context atomically and only accepts page-free paths on exact retained pins', async () => {
	const f = await fixture();
	const excluded_mcp_servers = ['intg-0000000000000001'];
	const context = { excluded_mcp_servers, repositories: [selectionPin] };
	for (const invalid of [
		{ context: { repositories: [pin] } },
		{ context: { repositories: [{ ...selectionPin, page: 1 }] } },
		{ context: { repositories: [{ ...pin, paths: [{ ...selectionPin.paths[0], extra: true }] }] } },
		{ context: { ...context, working_notebook: 'nb-0123456789abcdef' } },
		{
			context: {
				...context,
				excluded_mcp_servers: [...excluded_mcp_servers, ...excluded_mcp_servers],
			},
		},
		{ context: { ...context, repositories: [selectionPin, selectionPin] } },
	])
		await expectError(
			await f.request('POST', f.base, invalid),
			'working_notebook' in invalid.context ? 404 : 422,
		);
	expect(
		(await expectOk(await f.request('GET', f.base), 'conversations.list')).conversations,
	).toEqual([]);
	const url = await f.create({ context });
	const { conversation } = await expectOk(await f.request('GET', url), 'conversations.get');
	expect(conversation.context).toEqual({
		repositories: [pin],
		excluded_mcp_servers,
		working_notebook: null,
	});
	expect(conversation).not.toHaveProperty('repositories');
	f.browse.mockClear();
	for (const forged of [
		{ ...pin, ref: 'b'.repeat(40) },
		{ ...pin, paths: [{ type: 'file', path: 'other' }] },
		{ ...pin, paths: [{ type: 'file', path: '../other' }] },
		{ ...pin, paths: [...pin.paths, { type: 'file', path: 'other', page: 1 }] },
	])
		await expectError(await f.replace(url, [forged]), 422);
	await expectOk(await f.replace(url, [pin]), 'conversations.update');
	expect(f.browse).not.toHaveBeenCalled();
	const patch = {
		context_version: conversation.context_version,
		context: { repositories: [], excluded_mcp_servers: [] },
	};
	await expectError(await f.request('PATCH', url, { context: patch.context }), 422);
	const updated = await expectOk(await f.request('PATCH', url, patch), 'conversations.update');
	expect(updated.conversation.context).toEqual({ ...patch.context, working_notebook: null });
	await expectError(await f.request('PATCH', url, { ...patch, context }), 409);
});

it('rejects a stale replacement if another tab removes a retained pin during verification', async () => {
	const f = await fixture();
	const url = await f.create({ context: { repositories: [selectionPin] } });
	f.browse.mockImplementationOnce(async () => {
		await expectOk(await f.replace(url, []), 'conversations.update');
		return { path: '', commit: ref, entries: [], next_page: null, truncated: false };
	});
	await expectError(await f.replace(url, [pin, { repository, ref, paths: [] }]), 409);
	expect(
		(await expectOk(await f.request('GET', url), 'conversations.get')).conversation.context
			.repositories,
	).toEqual([]);
});
