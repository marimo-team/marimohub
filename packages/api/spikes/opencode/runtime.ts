import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { readFile } from 'node:fs/promises';
import { sha256Hex } from '@marimo-hub/core/sha256';
import { messageText } from '@marimo-hub/core/chat';
import type { ChatRuntime, RuntimeHost, RuntimeInput } from '../../src/chat/runtime';
import type { Workspace } from './workspace';
import { listen, workspace } from './workspace';

export const pin = {
	repository: 'fixture/counter',
	ref: '4ad822a11be805fa7e2296ed3666cd2131c55479241bef65514da753fd538067',
};
const allowlist = ['load_agent_skill', 'list_catalog', 'mcp__weather__forecast', 'create_notebook'];

function toolBridge(input: RuntimeInput, host: RuntimeHost) {
	const exposed = allowlist.filter((name) => Object.hasOwn(input.tools, name));
	let calls = 0;
	return async ({ method, params }: { method: string; params: Record<string, unknown> }) => {
		host.signal.throwIfAborted();
		switch (method) {
			case 'initialize':
				return {
					protocolVersion: params.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: 'hub', version: '1' },
				};
			case 'notifications/initialized':
				return;
			case 'tools/list':
				return {
					tools: exposed.map((name) => {
						const { description, inputSchema } = input.tools[name];
						return { name, description, inputSchema };
					}),
				};
			case 'tools/call': {
				const { name, arguments: args } = params;
				if (
					typeof name !== 'string' ||
					!exposed.includes(name) ||
					host.toolLimitReached() ||
					++calls > input.budgets.maxToolCalls
				)
					throw new Error('Tool unavailable');
				const toolCallId = crypto.randomUUID();
				host.emit({ type: 'tool-input-available', toolName: name, toolCallId, input: args });
				let output: unknown;
				try {
					output = await input.tools[name].execute(args, toolCallId);
				} catch {
					host.signal.throwIfAborted();
					const errorText = 'Hub tool failed. Check the result before retrying.';
					host.emit({ type: 'tool-output-error', toolCallId, errorText });
					return { isError: true, content: [{ type: 'text', text: errorText }] };
				}
				host.emit({ type: 'tool-output-available', toolCallId, output });
				return { content: [{ type: 'text', text: JSON.stringify(output) }] };
			}
			default:
				throw new Error(`Unexpected MCP method ${method}`);
		}
	};
}

async function localActivity(response: Response, session: string, host: RuntimeHost) {
	if (!response.ok || !response.body) throw new Error('Event stream unavailable');
	const seen = new Set<string>();
	const lines = createInterface({ input: Readable.from(response.body) });
	for await (const line of lines) {
		if (!line.startsWith('data:')) continue;
		const event = JSON.parse(line.slice(5));
		if (event.type !== 'message.part.updated') continue;
		const part = event.properties.part;
		if (
			part.sessionID !== session ||
			part.type !== 'tool' ||
			!['read', 'edit', 'write'].includes(part.tool)
		)
			continue;
		if (!['completed', 'error'].includes(part.state.status) || seen.has(part.id)) continue;
		seen.add(part.id);
		host.emit({
			type: 'tool-input-available',
			toolName: part.tool,
			toolCallId: part.id,
			input: { filePath: part.state.input.filePath },
		});
		if (part.state.status === 'error') {
			host.emit({
				type: 'tool-output-error',
				toolCallId: part.id,
				errorText: 'Private workspace operation failed.',
			});
			continue;
		}
		host.emit({
			type: 'tool-output-available',
			toolCallId: part.id,
			output: 'Completed in private workspace',
		});
	}
}

export interface Fixture {
	token: string;
	proxy: (authorization: string, body: string, signal: AbortSignal) => Promise<Response>;
	inspect: (repo: string, messages: unknown) => Promise<void>;
	onAbort: (ok: boolean) => void;
}

export function runtime(fixture: Fixture): ChatRuntime {
	return {
		capabilities: new Set(['skills', 'externalTools', 'repositories']),
		async run(input, host) {
			const repositories = input.selections.repositories;
			if (
				repositories?.length !== 1 ||
				repositories[0].repository !== pin.repository ||
				repositories[0].ref !== pin.ref
			)
				throw new Error('Expected exactly one pinned fixture');
			const remaining = input.budgets.deadlineMs - Date.now();
			if (remaining <= 0) throw new Error('Turn deadline exceeded');
			const signal = AbortSignal.any([host.signal, AbortSignal.timeout(remaining)]);
			signal.throwIfAborted();
			const key = crypto.randomUUID();
			const dispatch = toolBridge(input, host);
			let steps = 0;
			const started = performance.now();
			async function handle(req: IncomingMessage, res: ServerResponse) {
				try {
					if (req.method !== 'POST') return void res.writeHead(405).end();

					const auth = req.headers.authorization ?? '';
					if (req.url === '/v1/chat/completions') {
						if (
							auth !== `Bearer ${fixture.token}` ||
							signal.aborted ||
							++steps > input.budgets.maxSteps
						)
							return void res.writeHead(403).end();
						const reply = await fixture.proxy(auth, await text(req), signal);
						res
							.writeHead(reply.status, { 'content-type': reply.headers.get('content-type')! })
							.end(await reply.text());
						return;
					}
					if (signal.aborted || req.url !== '/mcp' || auth !== `Bearer ${key}`)
						return void res.writeHead(403).end();
					const body = JSON.parse(await text(req));
					signal.throwIfAborted();
					const result = await dispatch(body);
					if (!result) return void res.writeHead(202).end();
					res
						.writeHead(200, { 'content-type': 'application/json' })
						.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
				} catch {
					res.writeHead(500).end();
				}
			}
			const server = createServer((req, res) => {
				void handle(req, res);
			});
			const port = await listen(server);
			const base = `http://127.0.0.1:${port}`;
			const config = {
				enabled_providers: ['fixture'],
				model: 'fixture/configured-model',
				share: 'disabled',
				autoupdate: false,
				provider: {
					fixture: {
						npm: '@ai-sdk/openai-compatible',
						name: 'Fixture',
						options: { baseURL: `${base}/v1`, apiKey: fixture.token },
						models: {
							'configured-model': {
								name: 'Fixture',
								limit: { context: 64000, output: input.budgets.maxOutputTokens },
							},
						},
					},
				},
				mcp: {
					hub: {
						type: 'remote',
						url: `${base}/mcp`,
						oauth: false,
						headers: { Authorization: `Bearer ${key}` },
					},
				},
				permission: {
					'*': 'deny',
					read: 'allow',
					edit: 'allow',
					'hub_*': 'allow',
					bash: 'deny',
					external_directory: 'deny',
				},
			};
			async function runSession({ repo, request }: Workspace) {
				signal.throwIfAborted();
				if ((await sha256Hex(await readFile(`${repo}/example.py`, 'utf8'))) !== pin.ref)
					throw new Error('Wrong snapshot');
				const created = await request('/session', { title: 'Counter' }, signal);
				if (!created.ok) throw new Error('Session creation failed');
				const session = (await created.json()) as { id: string };
				if (!/^ses_[A-Za-z0-9]+$/.test(session.id)) throw new Error('Invalid session');
				const path = `/session/${session.id}`;
				process.stdout.write(`Chat session ready ${Math.round(performance.now() - started)} ms\n`);
				const events = new AbortController();
				const activity = localActivity(
					await request('/event', undefined, AbortSignal.any([signal, events.signal])),
					session.id,
					host,
				).catch((error: unknown) => {
					if (!events.signal.aborted && !signal.aborted) events.abort(error);
				});
				try {
					const reply = await request(
						`${path}/message`,
						{
							system: [
								input.instructions.rules,
								input.instructions.inherited,
								input.instructions.projectContext,
								JSON.stringify(input.selections),
							].join('\n'),
							parts: [{ type: 'text', text: messageText(input.messages.at(-1)!) }],
						},
						signal,
					);
					const { parts, info } = (await reply.json()) as {
						parts: { type: string; text: string }[];
						info: { error?: unknown };
					};
					if (!reply.ok || info.error) throw new Error('OpenCode failed to complete the message');
					events.signal.throwIfAborted();
					await fixture.inspect(
						repo,
						await (await request(`${path}/message`, undefined, signal)).json(),
					);
					const delta = parts
						.filter((p) => p.type === 'text')
						.map((p) => p.text)
						.join('');
					host.emit({ type: 'text-start', id: 'answer' });
					host.emit({ type: 'text-delta', id: 'answer', delta });
					host.emit({ type: 'text-end', id: 'answer' });
				} finally {
					events.abort();
					await activity;
					if (signal.aborted)
						fixture.onAbort(
							await request(`${path}/abort`, {}).then(
								(r) => r.ok,
								() => false,
							),
						);
				}
			}
			try {
				await workspace({ bridge: port, config, signal }, runSession);
				return { type: 'complete' };
			} finally {
				server.close();
				server.closeAllConnections();
			}
		},
	};
}
