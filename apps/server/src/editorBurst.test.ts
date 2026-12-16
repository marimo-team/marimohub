import { it, expect } from 'vitest';
import { observeRuntimeSave } from '@marimo-hub/api';
import {
	createInitializedBucket,
	createTestApi,
	expectCreatedSession,
	expectOk,
} from '@marimo-hub/api/testing';
import { NotFoundError } from '@marimo-hub/core';
import type { SandboxId, SandboxInstance, SandboxProvider } from '@marimo-hub/core';
import { ACTOR, makeFakeSandbox } from '@marimo-hub/core/testing';
import { DeferredWorkQueue } from './backgroundWork';
import { WideEventMetrics } from './metrics';

function provider() {
	const live = new Map<SandboxId, SandboxInstance>();
	let loseCommit = true;
	const compute: SandboxProvider = {
		create(id) {
			const { instance } = makeFakeSandbox();
			live.set(id, instance);
			instance.destroy = async () => {
				live.delete(id);
			};
			let unavailable = false;
			instance.requestLifecycle = async (directory, request) => {
				if (unavailable) return JSON.stringify({ ok: false, code: 'CAPTURE_UNAVAILABLE' });
				const token = String(request.token);
				if (request.action === 'prepare') {
					const checkpoint = `${directory}/captures/${token}`;
					const source = await instance.readFile('/workspace/notebook.py');
					if (!source.success) throw new Error('Missing source');
					await instance.writeFiles([
						{ path: `${checkpoint}/notebook.py`, content: source.content },
					]);
					return JSON.stringify({ ok: true, state: 'paused', token, checkpoint });
				}
				if (request.action === 'commit-stop') {
					if (loseCommit) {
						loseCommit = false;
						unavailable = true;
						await instance.writeFiles([
							{
								path: `${directory}/stop.json`,
								content: JSON.stringify({ token, state: 'stopped', processes: {} }),
							},
						]);
						return JSON.stringify({ ok: false, code: 'CAPTURE_UNAVAILABLE' });
					}
					return JSON.stringify({ ok: true, state: 'stopped', token });
				}
				return JSON.stringify({ ok: true, state: 'running', generation: 0 });
			};
			return instance;
		},
		connectExisting(id) {
			const instance = live.get(id);
			if (!instance) throw new NotFoundError('Sandbox absent');
			return instance;
		},
		listActive: async () => [...live.keys()].map((id) => ({ id })),
		proxy: async () => null,
	};
	return { compute, live };
}

it.each([8, 16, 32])(
	'restores the last save after a lost stop response among %i editors',
	async (count) => {
		const bucket = await createInitializedBucket();
		const { compute, live } = provider();
		const metrics = new WideEventMetrics();
		const queue = new DeferredWorkQueue(metrics);
		const replica = () => {
			const api = createTestApi({ bucket, compute, deps: { backgroundWork: queue, metrics } });
			api.deps.sandbox.bucket.mountable = false;
			return api;
		};
		const api = replica();
		const other = replica();
		const { notebooks, projects, sessions } = api.deps.services;
		const editors = [];
		for (let i = 0; i < count; i++) {
			const project = await projects.createProject(
				{ name: `Project ${i}`, description: '' },
				ACTOR,
			);
			const notebook = await notebooks.createNotebook(
				project.id,
				{ title: 'Editor', description: '', code: '# initial' },
				ACTOR,
			);
			const path = `/projects/${project.id}/notebooks/${notebook.id}/sessions`;
			editors.push({ path, projectId: project.id, code: `# editor ${i}` });
		}
		const opened = await Promise.all(
			editors.map(async (editor) => {
				const { session_id } = await expectCreatedSession(await api.request('POST', editor.path));
				const session = await sessions.getSession(editor.projectId, session_id);
				return { ...editor, sessionId: session_id, sandboxId: session.sandbox_id! };
			}),
		);
		const request = new Request('http://runtime/api/kernel/save', { method: 'POST' });
		for (let round = 1; round <= 3; round++) {
			await Promise.all(
				opened.map(async ({ projectId, sessionId, sandboxId, code }) => {
					await live
						.get(sandboxId)!
						.writeFiles([{ path: '/workspace/notebook.py', content: `${code} save ${round}` }]);
					await observeRuntimeSave(api.deps, request, new Response(), {
						kind: 'forward',
						projectId,
						sessionId,
						targetUrl: request.url,
					});
				}),
			);
		}
		await queue.drain();
		for (const editor of opened) {
			const saved = await sessions.getSession(editor.projectId, editor.sessionId);
			expect(saved.save_dirty).toBeUndefined();
			expect(saved.last_durable_capture).toBeDefined();
			expect(await notebooks.getNotebookContent(saved.project_id, saved.notebook_id)).toBe(
				`${editor.code} save 3`,
			);
		}
		const statuses = await Promise.all(
			opened.map(async (editor) => {
				const path = `${editor.path}/${editor.sessionId}?wait=true`;
				const response = await api.request('DELETE', path);
				if (response.status === 202) await expectOk(await other.request('DELETE', path));
				else await expectOk(response);
				return response.status;
			}),
		);
		expect(statuses.filter((status) => status === 202)).toHaveLength(1);
		expect(live.size).toBe(0);
		await Promise.all(
			opened.map(async (editor) => {
				const { session_id } = await expectCreatedSession(await other.request('POST', editor.path));
				const fresh = await sessions.getSession(editor.projectId, session_id);
				expect(session_id).not.toBe(editor.sessionId);
				expect(fresh.sandbox_id).not.toBe(editor.sandboxId);
				expect(await live.get(fresh.sandbox_id!)!.readFile('/workspace/notebook.py')).toMatchObject(
					{ success: true, content: `${editor.code} save 3` },
				);
				await expectOk(await other.request('DELETE', `${editor.path}/${session_id}?wait=true`));
			}),
		);
		await queue.drain();
		expect(live.size).toBe(0);
	},
);
