import { describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { jsonError, jsonOk } from '@/test/render';
import type { setupUser } from '@/test/render';
import {
	deferred,
	installChatPageHooks,
	record,
	saved,
	setup,
	stopPath,
	streamPath,
	textbox,
	textMessage,
	uiStream,
} from './ChatPage.testWorld';
import type { Write } from './ChatPage.testWorld';
import { conversationKeys } from '@/api/conversations';

installChatPageHooks();

describe('ChatPage', () => {
	describe('queueing and stopping a running response', () => {
		const secondChunks = [
			{ type: 'start', messageId: 'reply-2' },
			{ type: 'text-start', id: 't2' },
			{ type: 'text-delta', id: 't2', delta: 'Second answer' },
			{ type: 'text-end', id: 't2' },
			{ type: 'finish' },
		];
		const completed = {
			...record,
			messages: [
				...record.messages,
				textMessage('user-2', 'user', 'First question'),
				textMessage('reply-1', 'assistant', 'First answer'),
			],
		};
		function heldTurn(nextReply = () => uiStream(secondChunks)) {
			const hold = deferred<void>();
			let finished = false;
			let streams = 0;
			const options = {
				route: saved,
				streamResponse: () => {
					streams += 1;
					if (streams > 1) return nextReply();
					return uiStream(
						[
							{ type: 'start', messageId: 'reply-1' },
							{ type: 'text-start', id: 't1' },
							{ type: 'text-delta', id: 't1', delta: 'First answer' },
						],
						{
							hold: hold.promise,
							rest: [{ type: 'text-end', id: 't1' }, { type: 'finish' }],
							onDone: () => {
								finished = true;
							},
						},
					);
				},
				detailResponse: () => jsonOk({ conversation: finished ? completed : record }),
			};
			return { hold, options };
		}
		async function startTurn(user: ReturnType<typeof setupUser>) {
			await screen.findByText('Persisted project findings');
			await user.type(textbox(), 'First question{Enter}');
			await screen.findByRole('button', { name: 'Stop response' });
		}
		const streamWrites = (writes: Write[]) => writes.filter((write) => write.path === streamPath);

		it('keeps a failed queued submission available without overwriting a newer draft', async () => {
			const { hold, options } = heldTurn();
			const pins = ['audit', 'quality'].map((name) => ({
				name,
				ref: `project:source:${name}`,
				revision: '2',
			}));
			let attempts = 0;
			const { user, writes } = setup({
				...options,
				skillResponse: () =>
					jsonOk({
						skills: pins.map((pin) => ({
							...pin,
							access: { can_read: false },
							source: { kind: 'deployment' },
						})),
					}),
				streamResponse: () =>
					++attempts === 2
						? jsonError('CONFLICT', 'Another response is running', 409)
						: options.streamResponse(),
			});
			await startTurn(user);
			for (const pin of pins) await selectSkill(user, pin.name);
			await user.type(textbox(), 'Review this{Enter}Newer draft');
			const queued = screen.getByRole('region', { name: 'Queued messages' });
			expect(within(queued).getByText('/audit /quality')).toBeVisible();
			await act(async () => hold.resolve());
			await screen.findByText('Another response is running');
			const expected = {
				content: 'Review this',
				skills: pins.map(({ ref, revision }) => ({ ref, revision })),
			};
			expect(streamWrites(writes)[1]?.body).toEqual(expected);
			expect(textbox()).toHaveValue('Newer draft');
			await user.click(await screen.findByRole('button', { name: 'Retry message' }));
			await waitFor(() => expect(streamWrites(writes)[2]?.body).toEqual(expected));
			expect(textbox()).toHaveValue('Newer draft');
		});

		const pin = { name: 'setup', ref: 'deployment:setup', revision: '2' };
		const task = 'Create my report';
		const request = {
			...textMessage('request', 'user', task),
			metadata: { created_at: record.created_at, requested_skills: [pin] },
		};
		const skillResponse = () =>
			jsonOk({ skills: [{ ...pin, access: { can_read: false }, source: { kind: 'deployment' } }] });

		const salesFile = { name: 'sales.csv', mediaType: 'text/csv', data: btoa('a,b') };
		async function attachSales(user: ReturnType<typeof setupUser>) {
			await user.upload(
				screen.getByLabelText('Choose attachments'),
				new File(['a,b'], salesFile.name, { type: salesFile.mediaType }),
			);
			await screen.findByRole('button', { name: 'Remove sales.csv' });
		}
		async function selectSkill(user: ReturnType<typeof setupUser>, name: string) {
			await user.type(textbox(), `/${name}`);
			await screen.findByRole('option', { name: new RegExp(name) });
			await user.keyboard('{Enter}');
		}
		async function sendPinned(user: ReturnType<typeof setupUser>, name = pin.name) {
			await screen.findByText('Persisted project findings');
			await selectSkill(user, name);
			await user.keyboard(`${task}{Enter}`);
		}

		it('keeps a first submission recoverable when creation fails behind a newer draft', async () => {
			const creation = deferred<Response>();
			let attempts = 0;
			const { user, writes } = setup({
				createResponse: () =>
					++attempts === 1 ? creation.promise : jsonOk({ conversation: record }),
				skillResponse,
			});
			await screen.findByRole('textbox', { name: 'Message the project assistant' });
			await attachSales(user);
			await selectSkill(user, pin.name);
			await user.keyboard(`${task}{Enter}Newer draft`);
			await act(async () => creation.resolve(jsonError('UNAVAILABLE', 'Chat unavailable')));
			await screen.findByText('Chat unavailable');
			expect(textbox()).toHaveValue('Newer draft');
			const restore = await screen.findByRole('button', { name: 'Restore draft' });
			expect(restore).toBeDisabled();
			await user.click(screen.getByRole('button', { name: 'Add context' }));
			await user.click(screen.getByRole('menuitem', { name: 'Open notebook beside chat' }));
			await screen.findByText('Persisted project findings');
			expect(textbox()).toHaveValue('Newer draft');
			await user.clear(textbox());
			await user.click(screen.getByRole('button', { name: 'Restore draft' }));
			expect(textbox()).toHaveValue(task);
			expect(screen.getByRole('button', { name: 'Remove sales.csv' })).toBeVisible();
			expect(screen.getByRole('button', { name: 'Remove skill setup' })).toBeVisible();
			expect(writes).toHaveLength(2);
			expect(streamWrites(writes)).toEqual([]);
		});

		it('waits for a revoked repository pin to be removed before retrying a queued draft', async () => {
			const { hold, options } = heldTurn();
			const removal = deferred<Response>();
			const repository = {
				repository: 'https://github.com/team/analytics',
				ref: 'a'.repeat(40),
				paths: [{ type: 'file', path: 'sales.py' }],
			};
			let attempts = 0;
			const { user, writes } = setup({
				...options,
				skillResponse,
				detailResponse: () =>
					jsonOk({
						conversation: {
							...(attempts > 1 ? completed : record),
							context: { ...record.context, repositories: [repository] },
						},
					}),
				patchResponse: () => removal.promise,
				streamResponse: () =>
					++attempts === 2
						? jsonError('VALIDATION_ERROR', 'A pinned GitHub repository is unavailable.', 422)
						: options.streamResponse(),
			});
			await startTurn(user);
			const remove = screen.getByRole('button', { name: /Remove repository team/ });
			expect(remove).toBeDisabled();
			await attachSales(user);
			await sendPinned(user);
			await user.type(textbox(), 'Newer draft');
			await act(async () => hold.resolve());
			await screen.findByText('A pinned GitHub repository is unavailable.');
			const retry = await screen.findByRole('button', { name: 'Retry message' });
			await user.click(remove);
			await waitFor(() =>
				expect(writes.at(-1)?.body).toEqual({
					context_version: record.context_version,
					context: { repositories: [] },
				}),
			);
			expect(retry).toBeDisabled();
			expect(streamWrites(writes)).toHaveLength(2);
			await act(async () => removal.resolve(jsonOk({ conversation: completed })));
			await waitFor(() => expect(retry).toBeEnabled());
			await user.click(retry);
			await waitFor(() => expect(streamWrites(writes)).toHaveLength(3));
			for (const write of streamWrites(writes).slice(1))
				expect(write.body).toEqual({
					content: task,
					attachments: [salesFile],
					skills: [{ ref: pin.ref, revision: pin.revision }],
				});
			expect(textbox()).toHaveValue('Newer draft');
		});

		const unavailableChunks = [
			{ type: 'start', messageId: 'issue' },
			{ type: 'message-metadata', messageMetadata: { created_at: record.created_at } },
			{ type: 'error', errorText: 'A selected skill is unavailable.' },
		];
		function rejectedSelection(selected: typeof pin, id = 'issue') {
			return [
				{ ...request, metadata: { ...request.metadata, requested_skills: [selected] } },
				{
					id,
					role: 'assistant',
					parts: [],
					metadata: {
						created_at: record.created_at,
						skill_issue: { reason: 'unavailable', names: [selected.name] },
					},
				},
			];
		}

		it.each(['', 'Newer draft'])(
			'recovers a disconnected queued draft only after refresh, keeping "%s"',
			async (newer) => {
				const { hold, options } = heldTurn();
				const refreshed = deferred<Response>();
				let attempts = 0;
				const { user, writes } = setup({
					...options,
					skillResponse,
					detailResponse: () => (attempts === 2 ? refreshed.promise : options.detailResponse()),
					streamResponse: () => {
						if (++attempts === 2) throw new TypeError('Failed to fetch');
						return options.streamResponse();
					},
				});
				await startTurn(user);
				await attachSales(user);
				await sendPinned(user);
				if (newer) await user.type(textbox(), newer);
				await act(async () => hold.resolve());
				await screen.findByText('Failed to fetch');
				expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument();
				await act(async () => refreshed.resolve(options.detailResponse()));
				const restore = await screen.findByRole('button', { name: 'Restore draft' });
				expect(screen.queryByRole('button', { name: 'Retry message' })).not.toBeInTheDocument();
				expect(textbox()).toHaveValue(newer);
				if (newer) {
					expect(restore).toBeDisabled();
					await user.clear(textbox());
				}
				await user.click(restore);
				expect(textbox()).toHaveValue(task);
				expect(screen.getByRole('button', { name: 'Remove sales.csv' })).toBeVisible();
				expect(screen.getByRole('button', { name: 'Remove skill setup' })).toBeVisible();
				expect(streamWrites(writes)).toHaveLength(2);
				await user.click(screen.getByRole('button', { name: 'Send message' }));
				await waitFor(() =>
					expect(streamWrites(writes)[2]?.body).toEqual({
						content: task,
						skills: [{ ref: pin.ref, revision: pin.revision }],
						attachments: [salesFile],
					}),
				);
			},
		);
		it('retains a disconnected draft when the first reconciliation request also fails', async () => {
			let offline = false;
			const { user, writes } = setup({
				route: saved,
				skillResponse,
				streamResponse: () => {
					offline = true;
					throw new TypeError('Failed to fetch');
				},
				detailResponse: () =>
					offline
						? jsonError('SERVICE_UNAVAILABLE', 'Unavailable', 503)
						: jsonOk({ conversation: record }),
			});
			await sendPinned(user);
			const retry = await screen.findByRole('button', { name: 'Retry' });
			expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument();
			offline = false;
			await user.click(retry);
			await user.click(await screen.findByRole('button', { name: 'Restore draft' }));
			expect(textbox()).toHaveValue(task);
			expect(streamWrites(writes)).toHaveLength(1);
		});

		it('preserves a queued sibling skill and its file when approval invalidates the pin', async () => {
			const hold = deferred<void>();
			const sibling = { name: 'audit', ref: 'project:source:audit', revision: '2' };
			const tool = { toolCallId: 'write', dynamic: true };
			const permission = {
				type: 'data-permission',
				id: 'permission',
				data: {
					id: 'permission',
					tool_call_id: tool.toolCallId,
					kind: 'skill_update',
					status: 'open',
					action: 'Update skill review',
					details: [],
					can_remember: false,
					expires_at: '2099-01-01T00:00:00Z',
					scope: { key: 'propose_skill_update', label: 'this project' },
					skill_review: {
						review_id: 'proposal',
						source_name: 'Team',
						integration_id: 'source',
						skill_name: 'review',
						expected_revision: '2',
						previous_content: 'Old',
						content: 'New',
						reason: 'Clarify',
					},
				},
			};
			const approved = {
				...permission,
				data: { ...permission.data, status: 'allowed', saved_revision: '3' },
			};
			let current = record;
			let attempts = 0;
			const { user, writes } = setup({
				route: saved,
				detailResponse: () => jsonOk({ conversation: current }),
				skillResponse: () =>
					jsonOk({
						skills: [
							{
								...sibling,
								revision: current === record ? '2' : '3',
								source: { kind: 'agent_context', id: 'source', name: 'Team' },
								access: { can_read: true },
							},
						],
					}),
				streamResponse: () => {
					if (++attempts === 1)
						return uiStream(
							[
								{ type: 'start', messageId: 'reply-1' },
								{
									type: 'tool-input-available',
									...tool,
									toolName: 'propose_skill_update',
									input: '{}',
								},
								permission,
							],
							{
								hold: hold.promise,
								rest: [
									approved,
									{ type: 'tool-output-available', ...tool, output: 'Saved' },
									{ type: 'finish' },
								],
								onDone: () => {
									current = completed;
								},
							},
						);
					if (attempts > 2) return uiStream(secondChunks);
					current = {
						...completed,
						messages: [...completed.messages, ...rejectedSelection(sibling)],
					};
					return uiStream(unavailableChunks);
				},
			});
			await startTurn(user);
			const approve = await screen.findByRole('button', { name: 'Approve update' });
			await attachSales(user);
			await sendPinned(user, sibling.name);
			await user.type(textbox(), 'Newer draft');
			await user.click(approve);
			await waitFor(() =>
				expect(writes.at(-1)).toEqual({
					method: 'POST',
					path: '/api/v1/projects/sales/conversations/conversation-1/permissions/permission',
					body: { type: 'skill_update', decision: 'approve', review_id: 'proposal' },
				}),
			);
			await act(async () => hold.resolve());
			const restore = await screen.findByRole('button', { name: 'Restore draft' });
			expect(restore).toBeDisabled();
			expect(textbox()).toHaveValue('Newer draft');
			expect(screen.queryByRole('button', { name: 'Retry message' })).not.toBeInTheDocument();
			await user.clear(textbox());
			await user.click(restore);
			expect(textbox()).toHaveValue(task);
			expect(screen.getByRole('button', { name: 'Remove sales.csv' })).toBeVisible();
			const stale = screen.getByRole('button', {
				name: 'Remove skill audit (changed or unavailable)',
			});
			expect(streamWrites(writes)).toHaveLength(2);
			await user.click(stale);
			await user.type(textbox(), ' ');
			await selectSkill(user, sibling.name);
			await user.keyboard('{Enter}');
			const body = {
				content: task,
				attachments: [salesFile],
			};
			await waitFor(() =>
				expect(streamWrites(writes).map((w) => w.body)).toEqual([
					{ content: 'First question' },
					{ ...body, skills: [{ ref: sibling.ref, revision: sibling.revision }] },
					{ ...body, skills: [{ ref: sibling.ref, revision: '3' }] },
				]),
			);
		});

		it.each(['empty', 'file only', 'different reply'])(
			'recovers only a matching skill rejection after refresh (%s)',
			async (scenario) => {
				const refreshed = deferred<Response>();
				let sent = false;
				const { user } = setup({
					route: saved,
					skillResponse,
					detailResponse: () => (sent ? refreshed.promise : jsonOk({ conversation: record })),
					streamResponse: () => {
						sent = true;
						return uiStream(unavailableChunks);
					},
				});
				await sendPinned(user);
				await screen.findByText('A selected skill is unavailable.');
				expect(textbox()).toHaveValue('');
				if (scenario === 'file only') await attachSales(user);
				const id = scenario === 'different reply' ? 'other' : 'issue';
				const conversation = {
					...record,
					messages: [...record.messages, ...rejectedSelection(pin, id)],
				};
				await act(async () => refreshed.resolve(jsonOk({ conversation })));
				await screen.findByText(/Changed or unavailable skills/);
				if (scenario === 'different reply') {
					expect(textbox()).toHaveValue('');
					expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument();
					return;
				}
				if (scenario === 'file only') {
					const restore = await screen.findByRole('button', { name: 'Restore draft' });
					expect(restore).toBeDisabled();
					await user.click(screen.getByRole('button', { name: 'Remove sales.csv' }));
					await user.click(restore);
				}
				await waitFor(() => expect(textbox()).toHaveValue(task));
				expect(
					await screen.findByRole('button', {
						name: 'Remove skill setup (changed or unavailable)',
					}),
				).toBeVisible();
				expect(screen.queryByRole('button', { name: 'Retry message' })).not.toBeInTheDocument();
			},
		);

		it.each(['interrupted', 'disconnected', 'uncertain', 'gateway'])(
			'uses saved task recovery after a pinned write (%s)',
			async (mode) => {
				const hold = deferred<void>();
				let accepted = false;
				const review = mode === 'uncertain';
				const call = { name: 'create_notebook', id: 'write' };
				const tool = { toolName: call.name, toolCallId: call.id };
				const output = { id: 'notebook-1' };
				const result = JSON.stringify(output);
				const part = {
					type: 'dynamic-tool',
					...tool,
					...(review
						? { state: 'input-available' }
						: { state: 'output-available', output: result }),
				};
				const reply = {
					id: 'reply-1',
					role: 'assistant',
					metadata: { created_at: record.created_at, loaded_skills: [pin] },
					parts: [part],
				};
				const interrupted = {
					...record,
					messages: [...record.messages, request, reply],
					continuation: {
						task,
						status: review ? 'needs_review' : 'paused',
						reason: 'interrupted',
						observations: review ? [] : [{ ...call, result }],
						unresolved_calls: review ? [call] : [],
					},
				};
				const { user, writes } = setup({
					route: saved,
					skillResponse,
					detailResponse: () => jsonOk({ conversation: accepted ? interrupted : record }),
					streamResponse: async () => {
						if (accepted) return uiStream(secondChunks);
						if (mode === 'disconnected' || mode === 'gateway') {
							await hold.promise;
							accepted = true;
							if (mode === 'gateway') return new Response('Bad gateway', { status: 502 });
							throw new TypeError('Failed to fetch');
						}
						const chunks: unknown[] = [
							{ type: 'start', messageId: reply.id },
							{ type: 'tool-input-available', ...tool, input: { title: 'Report' }, dynamic: true },
						];
						if (!review)
							chunks.push({ type: 'tool-output-available', toolCallId: call.id, output });
						return uiStream(chunks, {
							hold: hold.promise,
							rest: [{ type: 'error', errorText: 'Provider failed' }],
							onDone: () => {
								accepted = true;
							},
						});
					},
				});
				await sendPinned(user);
				await user.type(textbox(), 'Newer draft');
				await act(async () => hold.resolve());
				const action = await screen.findByRole('button', {
					name: review ? 'Review and continue' : 'Continue task',
				});
				expect(textbox()).toHaveValue('Newer draft');
				expect(screen.queryByRole('button', { name: 'Retry message' })).not.toBeInTheDocument();
				expect(screen.queryByRole('button', { name: 'Restore draft' })).not.toBeInTheDocument();
				expect(streamWrites(writes).map((w) => w.body)).toEqual([
					{ content: task, skills: [{ ref: pin.ref, revision: pin.revision }] },
				]);
				await user.click(action);
				if (review) {
					expect(streamWrites(writes)).toHaveLength(1);
					await user.click(await screen.findByRole('button', { name: /I checked the outcome/ }));
				}
				await waitFor(() =>
					expect(streamWrites(writes)[1]?.body).toEqual({
						resume: true,
						acknowledge_uncertain: review,
					}),
				);
				expect(textbox()).toHaveValue('Newer draft');
			},
		);

		it.each(['pending', 'manager_required', 'denied', 'saved only'])(
			'handles follow-ups queued before setup consent (%s)',
			async (result) => {
				const offer = deferred<void>();
				const finish = deferred<void>();
				const denied = result === 'denied';
				const tool = { toolCallId: 'connect', dynamic: true };
				const call = { toolName: 'start_connection_setup', input: '{"kind":"postgres"}' };
				const permission = {
					id: 'permission',
					tool_call_id: tool.toolCallId,
					kind: 'tool',
					action: 'Start connection setup',
					details: [],
					scope: { key: 'tool:start_connection_setup', label: 'starting setup' },
					can_remember: false,
					expires_at: '2099-01-01T00:00:00Z',
				};
				const card = (status: string) => ({
					type: 'data-permission',
					id: permission.id,
					data: { ...permission, status },
				});
				const output = JSON.stringify(
					denied
						? { permission: 'denied' }
						: { status: result === 'saved only' ? 'pending' : result },
				);
				const savedTool = {
					...call,
					type: 'dynamic-tool',
					toolCallId: tool.toolCallId,
					state: 'output-available',
					output,
				};
				const savedReply = { ...textMessage('reply-1', 'assistant', ''), parts: [savedTool] };
				const savedSetup = {
					...completed,
					messages: [...completed.messages.slice(0, -1), savedReply],
				};
				let current = record;
				let turns = 0;
				const { user, writes } = setup({
					route: saved,
					detailResponse: () => jsonOk({ conversation: current }),
					streamResponse: async () => {
						if (++turns > 1) {
							current = completed;
							return uiStream(secondChunks);
						}
						await offer.promise;
						return uiStream(
							[
								{ type: 'start', messageId: 'reply-1' },
								{ type: 'tool-input-available', ...tool, ...call },
								card('open'),
							],
							{
								hold: finish.promise,
								rest: [
									card(denied ? 'denied' : 'allowed'),
									...(result === 'saved only'
										? []
										: [{ type: 'tool-output-available', ...tool, output }]),
									{ type: 'finish' },
								],
								onDone: () => {
									current = result === 'saved only' ? savedSetup : completed;
								},
							},
						);
					},
				});
				await startTurn(user);
				await user.type(textbox(), 'List orders{Enter}');
				await act(async () => offer.resolve());
				const decide = await screen.findByRole('button', {
					name: denied ? 'Do not allow' : 'Allow once',
				});
				if (!denied) await user.type(textbox(), 'Group by region{Enter}');
				await user.type(textbox(), 'Newer draft');
				await user.click(decide);
				await waitFor(() =>
					expect(writes.at(-1)?.body).toEqual({
						type: 'tool',
						decision: denied ? 'deny' : 'allow',
					}),
				);
				await act(async () => finish.resolve());
				if (denied) {
					await waitFor(() => expect(streamWrites(writes)).toHaveLength(2));
					return;
				}
				await screen.findByRole('button', { name: 'Send message' });
				expect(streamWrites(writes)).toHaveLength(1);
				const queued = within(screen.getByRole('region', { name: 'Queued messages' }));
				const sendNext = () => queued.getByRole('button', { name: 'Send queued message 1' });
				expect(queued.getByText('Group by region')).toBeVisible();
				await user.click(sendNext());
				await waitFor(() =>
					expect(streamWrites(writes)[1]?.body).toEqual({ content: 'List orders' }),
				);
				await waitFor(() => expect(sendNext()).toBeEnabled());
				expect(streamWrites(writes)).toHaveLength(2);
				expect(textbox()).toHaveValue('Newer draft');
				await user.click(sendNext());
				await waitFor(() =>
					expect(streamWrites(writes)[2]?.body).toEqual({ content: 'Group by region' }),
				);
			},
		);

		it('queues a message typed during a response and sends it when the turn ends', async () => {
			const { hold, options } = heldTurn();
			const { user, writes } = setup(options);
			await startTurn(user);
			await user.type(textbox(), 'Second question{Enter}');
			const queued = screen.getByRole('region', { name: 'Queued messages' });
			expect(within(queued).getByText('Second question')).toBeInTheDocument();
			expect(streamWrites(writes)).toHaveLength(1);
			await act(async () => hold.resolve());
			await waitFor(() => expect(streamWrites(writes)).toHaveLength(2));
			expect(streamWrites(writes)[1]?.body).toEqual({ content: 'Second question' });
			await waitFor(() =>
				expect(screen.queryByRole('region', { name: 'Queued messages' })).not.toBeInTheDocument(),
			);
		});

		it('keeps streamed text and queued messages while the saved record still has a pending turn', async () => {
			const { hold, options } = heldTurn();
			let stale = false;
			const pending = { ...record, pending: { id: 'turn', expires_at: '2099-01-01T00:00:00Z' } };
			const { user, writes, client } = setup({
				...options,
				detailResponse: () => jsonOk({ conversation: stale ? pending : record }),
			});
			await startTurn(user);
			await user.type(textbox(), 'Second question{Enter}');
			stale = true;
			await act(async () => hold.resolve());
			const key = conversationKeys('user-1', 'sales').detail('conversation-1');
			await waitFor(() =>
				expect(client.getQueryData(key)).toMatchObject({
					conversation: { pending: pending.pending },
				}),
			);
			expect(screen.getByText('First answer')).toBeInTheDocument();
			expect(screen.getByRole('region', { name: 'Queued messages' })).toBeInTheDocument();
			expect(streamWrites(writes)).toHaveLength(1);
			await act(async () => client.setQueryData(key, { conversation: completed }));
			await waitFor(() => expect(streamWrites(writes)).toHaveLength(2));
		});

		it('discards queued messages when the user stops a turn', async () => {
			const { hold, options } = heldTurn();
			const { user, writes } = setup(options);
			await startTurn(user);
			await user.type(textbox(), 'Second question{Enter}');
			await user.click(screen.getByRole('button', { name: 'Stop response' }));
			await waitFor(() =>
				expect(screen.queryByRole('button', { name: 'Stop response' })).not.toBeInTheDocument(),
			);
			await act(async () => hold.resolve());
			expect(screen.queryByRole('region', { name: 'Queued messages' })).not.toBeInTheDocument();
			expect(streamWrites(writes)).toHaveLength(1);
		});

		it('waits for the new reply id if Stop is pressed before the stream opens', async () => {
			const response = deferred<Response>();
			const hold = deferred<void>();
			const { user, writes } = setup({ route: saved, streamResponse: response.promise });
			try {
				await startTurn(user);
				await user.click(screen.getByRole('button', { name: 'Stop response' }));
				expect(writes.map((write) => write.path)).toEqual([streamPath]);
				await act(async () =>
					response.resolve(
						uiStream([{ type: 'start', messageId: 'new-reply' }], { hold: hold.promise }),
					),
				);
				await waitFor(() =>
					expect(writes.at(-1)).toEqual({
						method: 'POST',
						path: stopPath,
						body: { expected_last_message_id: 'new-reply' },
					}),
				);
			} finally {
				hold.resolve();
			}
		});

		it('stops a running response', async () => {
			const { hold, options } = heldTurn();
			const { user, writes } = setup(options);
			try {
				await startTurn(user);
				await user.click(screen.getByRole('button', { name: 'Stop response' }));
				await waitFor(() => expect(writes.map((write) => write.path)).toContain(stopPath));
				expect(writes.map((write) => [write.method, write.path])).toEqual([
					['POST', streamPath],
					['POST', stopPath],
				]);
				expect(writes[1].body).toEqual({ expected_last_message_id: 'reply-1' });
				await user.type(textbox(), 'Next question');
				await waitFor(() =>
					expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled(),
				);
				expect(screen.queryByRole('button', { name: 'Stop response' })).not.toBeInTheDocument();
			} finally {
				await act(async () => hold.resolve());
			}
		});

		it('keeps streaming the next reply when Stop reports the previous turn already finished', async () => {
			const stop = deferred<Response>();
			const second = deferred<void>();
			const { hold, options } = heldTurn(() =>
				uiStream(secondChunks.slice(0, 3), {
					hold: second.promise,
					rest: secondChunks.slice(3),
				}),
			);
			const { user, writes } = setup({ ...options, stopResponse: stop.promise });
			try {
				await startTurn(user);
				await user.click(screen.getByRole('button', { name: 'Stop response' }));
				await waitFor(() => expect(writes.at(-1)?.path).toBe(stopPath));
				await act(async () => hold.resolve());
				await user.type(textbox(), 'Second question{Enter}');
				await screen.findByText('Second answer');
				expect(screen.getByRole('button', { name: 'Stop response' })).toBeVisible();
				await act(async () => stop.resolve(jsonOk({ stopped: false })));
				expect(screen.getByRole('button', { name: 'Stop response' })).toBeVisible();
				expect(screen.getByText('Second answer')).toBeVisible();
			} finally {
				second.resolve();
			}
		});

		it('removes a queued message', async () => {
			const { hold, options } = heldTurn();
			const { user, writes } = setup(options);
			await startTurn(user);
			await user.type(textbox(), 'Second question{Enter}');
			await user.click(screen.getByRole('button', { name: 'Remove queued message 1' }));
			expect(screen.queryByRole('region', { name: 'Queued messages' })).not.toBeInTheDocument();
			await user.type(textbox(), 'Next question');
			await act(async () => hold.resolve());
			await waitFor(() =>
				expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled(),
			);
			expect(streamWrites(writes)).toHaveLength(1);
		});
	});

	describe('leaving a streaming conversation', () => {
		it('does not leak an abandoned stream error or draft into the next conversation', async () => {
			const hold = deferred<void>();
			let streamDone = false;
			const { user, writes } = setup({
				route: saved,
				streamResponse: () =>
					uiStream(
						[
							{ type: 'start', messageId: 'reply-1' },
							{ type: 'text-start', id: 't1' },
							{ type: 'text-delta', id: 't1', delta: 'Partial' },
						],
						{
							hold: hold.promise,
							rest: [{ type: 'error', errorText: 'Model quota exceeded' }],
							onDone: () => {
								streamDone = true;
							},
						},
					),
			});
			await screen.findByText('Persisted project findings');
			await user.type(textbox(), 'Long question{Enter}');
			await screen.findByRole('button', { name: 'Stop response' });
			await user.click(screen.getByRole('button', { name: 'Switch conversation' }));
			await waitFor(() =>
				expect(screen.getByTestId('location')).toHaveTextContent('conversation=conversation-2'),
			);
			await act(async () => hold.resolve());
			await waitFor(() => expect(streamDone).toBe(true));
			expect(screen.queryByRole('alert')).not.toBeInTheDocument();
			expect(textbox()).toHaveValue('');
			expect(screen.queryByRole('button', { name: 'Stop response' })).not.toBeInTheDocument();
			// Leaving the tab's view does not stop the server turn.
			expect(writes.map((write) => write.path)).toEqual([streamPath]);
		});

		it('keeps the stop control available while the user types a follow-up', async () => {
			const hold = deferred<void>();
			const { user } = setup({
				route: saved,
				streamResponse: () =>
					uiStream([{ type: 'start', messageId: 'reply-1' }], {
						hold: hold.promise,
						rest: [{ type: 'finish' }],
					}),
			});
			await screen.findByText('Persisted project findings');
			await user.type(textbox(), 'First{Enter}');
			await screen.findByRole('button', { name: 'Stop response' });
			await user.type(textbox(), 'Second');
			expect(screen.getByRole('button', { name: 'Stop response' })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Queue message' })).toBeInTheDocument();
			await act(async () => hold.resolve());
		});
	});

	describe('reconnecting to a running reply', () => {
		const pendingRecord = {
			...record,
			pending: { id: 'turn', expires_at: '2099-01-01T00:00:00Z' },
			messages: [
				...record.messages,
				textMessage('user-2', 'user', 'Long task'),
				{
					id: 'reply-1',
					role: 'assistant',
					metadata: { created_at: '2026-10-14T01:01:00Z' },
					parts: [{ type: 'text', text: 'Partial so far', state: 'streaming' }],
				},
			],
		};

		it('replays the live stream from this instance and shows the stop control', async () => {
			const hold = deferred<void>();
			let finished = false;
			const { writes } = setup({
				route: saved,
				detailResponse: () =>
					jsonOk({
						conversation: finished
							? {
									...record,
									messages: [
										...pendingRecord.messages.slice(0, -1),
										textMessage('reply-1', 'assistant', 'Partial so far and done'),
									],
								}
							: pendingRecord,
					}),
				reconnectResponse: () =>
					uiStream(
						[
							{ type: 'start', messageId: 'reply-1' },
							{ type: 'text-start', id: 't1' },
							{ type: 'text-delta', id: 't1', delta: 'Partial so far' },
						],
						{
							hold: hold.promise,
							rest: [
								{ type: 'text-delta', id: 't1', delta: ' and done' },
								{ type: 'text-end', id: 't1' },
								{ type: 'finish' },
							],
							onDone: () => {
								finished = true;
							},
						},
					),
			});
			expect(await screen.findByRole('button', { name: 'Stop response' })).toBeInTheDocument();
			expect(await screen.findAllByText('Partial so far')).toHaveLength(1);
			await act(async () => hold.resolve());
			expect(await screen.findByText('Partial so far and done')).toBeInTheDocument();
			await waitFor(() => expect(screen.getByRole('button', { name: 'New chat' })).toBeEnabled());
			expect(writes).toEqual([]);
		});

		it('replaces the saved partial reply even when the replay uses another message id', async () => {
			const { writes } = setup({
				route: saved,
				detailResponse: () => jsonOk({ conversation: pendingRecord }),
				reconnectResponse: () =>
					uiStream([
						{ type: 'start', messageId: 'reply-renamed' },
						{ type: 'text-start', id: 't1' },
						{ type: 'text-delta', id: 't1', delta: 'Partial so far and done' },
						{ type: 'text-end', id: 't1' },
						{ type: 'finish' },
					]),
			});
			expect(await screen.findByText('Partial so far and done')).toBeInTheDocument();
			expect(screen.queryByText(/^Partial so far$/)).not.toBeInTheDocument();
			expect(screen.getAllByRole('article', { name: 'Assistant message' })).toHaveLength(2);
			expect(writes).toEqual([]);
		});

		it('can stop a pending turn on another instance when reconnect returns 204', async () => {
			const { user, writes } = setup({
				route: saved,
				detailResponse: () => jsonOk({ conversation: pendingRecord }),
				reconnectResponse: () => new Response(null, { status: 204 }),
			});
			await screen.findByText('Partial so far');
			await user.click(screen.getByRole('button', { name: 'Stop response' }));
			await waitFor(() =>
				expect(writes).toEqual([
					{ method: 'POST', path: stopPath, body: { expected_last_message_id: 'reply-1' } },
				]),
			);
		});

		it('falls back to the saved record when no instance is streaming', async () => {
			let polls = 0;
			setup({
				route: saved,
				detailResponse: () => {
					polls += 1;
					return jsonOk({
						conversation:
							polls > 2
								? {
										...record,
										messages: [
											...pendingRecord.messages.slice(0, -1),
											textMessage('reply-1', 'assistant', 'Finished elsewhere'),
										],
									}
								: pendingRecord,
					});
				},
			});
			expect(await screen.findByText('Partial so far')).toBeInTheDocument();
			expect(screen.getByText(/Planning the next step|Preparing a response/)).toBeInTheDocument();
			expect(await screen.findByText('Finished elsewhere')).toBeInTheDocument();
			await waitFor(() =>
				expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled(),
			);
		});
	});

	describe('notebook pane', () => {
		it('submits the visible choice when the saved notebook is missing from the picker', async () => {
			const { user, writes } = setup({ route: saved, workingNotebook: 'notebook-removed' });
			await user.click(await screen.findByRole('button', { name: 'Change' }));
			const picker = screen.getByRole('combobox', { name: 'Notebook to open' });
			expect(picker).toHaveDisplayValue('Sales report');
			await user.click(screen.getByRole('button', { name: 'Open notebook' }));

			await waitFor(() => expect(writes).toHaveLength(1));
			expect(writes[0]).toMatchObject({
				method: 'PATCH',
				body: { context: { working_notebook: 'notebook-1' } },
			});
		});

		it('keeps the starting screen for an existing chat with no messages', async () => {
			const { user, writes } = setup({
				route: saved,
				detailResponse: () => jsonOk({ conversation: { ...record, messages: [] } }),
			});
			await screen.findByRole('heading', { name: 'What should we build, Ada?' });
			await user.click(screen.getByRole('button', { name: 'Add context' }));
			await user.click(screen.getByRole('menuitem', { name: 'Open notebook beside chat' }));
			await screen.findByRole('combobox', { name: 'Notebook to open' });
			expect(screen.getByRole('heading', { name: 'What should we build, Ada?' })).toBeVisible();
			await user.type(textbox(), 'Explain this notebook');
			await user.click(screen.getByRole('button', { name: 'Send message' }));
			await waitFor(() => expect(writes.map((write) => write.path)).toEqual([streamPath]));
		});

		it('opens the notebook picker from the empty composer without sending or clearing its draft', async () => {
			const { user, writes } = setup();
			await screen.findByRole('heading', { name: 'What should we build, Ada?' });
			await user.type(textbox(), 'Explain this notebook');
			await user.click(screen.getByRole('button', { name: 'Add context' }));
			expect(writes).toEqual([]);
			await user.click(screen.getByRole('menuitem', { name: 'Open notebook beside chat' }));
			await screen.findByRole('combobox', { name: 'Notebook to open' });
			expect(textbox()).toHaveValue('Explain this notebook');
			expect(writes.map((write) => write.path)).toEqual(['/api/v1/projects/sales/conversations']);
			await user.click(screen.getByRole('button', { name: 'Open notebook' }));
			await screen.findByRole('button', { name: 'Hide notebook Sales report' });
			expect(textbox()).toHaveValue('Explain this notebook');
		});

		it('does not show a late notebook chat creation error in another conversation', async () => {
			const pending = deferred<Response>();
			const { user, writes } = setup({
				createResponse: pending.promise,
				detailResponse: (cid) => jsonOk({ conversation: { ...record, id: cid } }),
			});
			await user.click(await screen.findByRole('button', { name: 'Add context' }));
			await user.click(screen.getByRole('menuitem', { name: 'Open notebook beside chat' }));
			await waitFor(() => expect(writes).toHaveLength(1));
			await user.click(screen.getByRole('button', { name: 'Switch conversation' }));
			await screen.findByText('Persisted project findings');

			await act(async () => pending.resolve(jsonError('UNAVAILABLE', 'Notebook chat failed')));
			expect(screen.getByTestId('location')).toHaveTextContent('conversation=conversation-2');
			expect(screen.queryByText('Notebook chat failed')).not.toBeInTheDocument();
		});

		it('keeps the draft and reports a failure to open a notebook chat', async () => {
			const { user } = setup({
				createResponse: Promise.resolve(jsonError('UNAVAILABLE', 'Chat unavailable')),
			});
			await screen.findByRole('heading', { name: 'What should we build, Ada?' });
			await user.type(textbox(), 'Keep this question');
			await user.click(screen.getByRole('button', { name: 'Add context' }));
			await user.click(screen.getByRole('menuitem', { name: 'Open notebook beside chat' }));
			expect(await screen.findByRole('alert')).toHaveTextContent('Chat unavailable');
			expect(textbox()).toHaveValue('Keep this question');
			expect(screen.getByRole('button', { name: 'Add context' })).toBeEnabled();
		});

		it('opens the notebook from the composer when the inspector is in front of it', async () => {
			const { user } = setup({
				route: `${saved}&inspect=missing-call`,
				workingNotebook: 'notebook-1',
			});
			await screen.findByText('This tool call is not in this conversation.');
			await user.click(screen.getByRole('button', { name: 'Add context' }));
			await user.click(screen.getByRole('menuitem', { name: 'Open notebook beside chat' }));
			await screen.findByTitle('Notebook Sales report');
			expect(screen.getByTestId('location')).not.toHaveTextContent('inspect=');
			await user.click(screen.getByRole('button', { name: 'Add context' }));
			await user.click(screen.getByRole('menuitem', { name: 'Hide notebook pane' }));
			expect(
				screen.queryByRole('complementary', { name: 'Notebook pane' }),
			).not.toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Show notebook Sales report' })).toBeVisible();
		});

		it('opens the saved working notebook beside the chat and lets the user close or change it', async () => {
			const { user, writes } = setup({ route: saved, workingNotebook: 'notebook-1' });
			const frame = await screen.findByTitle('Notebook Sales report');
			expect(frame).toHaveAttribute('src', '/projects/sales/notebooks/notebook-1');
			await user.click(screen.getByRole('button', { name: 'Change' }));
			await user.selectOptions(
				screen.getByRole('combobox', { name: 'Notebook to open' }),
				'notebook-2',
			);
			await user.click(screen.getByRole('button', { name: 'Open notebook' }));
			await waitFor(() =>
				expect(writes).toContainEqual({
					method: 'PATCH',
					path: '/api/v1/projects/sales/conversations/conversation-1',
					body: { context: { working_notebook: 'notebook-2' } },
				}),
			);
			expect(await screen.findByTitle('Notebook Costs')).toBeInTheDocument();
			await user.click(screen.getByRole('button', { name: 'Close notebook pane' }));
			expect(
				screen.queryByRole('complementary', { name: 'Notebook pane' }),
			).not.toBeInTheDocument();
			expect(screen.getByTestId('location')).toHaveTextContent('notebook=0');
			await user.click(screen.getByRole('button', { name: 'Show notebook Costs' }));
			expect(await screen.findByTitle('Notebook Costs')).toBeInTheDocument();
		});

		it('keeps the saved notebook switch when an older conversation refresh arrives late', async () => {
			const stale = deferred<Response>();
			const withNotebook = (id: string) => ({
				...record,
				context: { ...record.context, working_notebook: id },
			});
			const original = withNotebook('notebook-1');
			let current = original;
			let delayNextRead = false;
			const { user, client } = setup({
				route: saved,
				detailResponse: () => {
					if (!delayNextRead) return jsonOk({ conversation: current });
					delayNextRead = false;
					return stale.promise;
				},
				patchResponse: () => {
					current = withNotebook('notebook-2');
					return jsonOk({ conversation: current });
				},
			});
			await screen.findByTitle('Notebook Sales report');
			delayNextRead = true;
			const queryKey = conversationKeys('user-1', 'sales').detail(record.id);
			const refresh = client.invalidateQueries({ queryKey });
			await user.click(screen.getByRole('button', { name: 'Change' }));
			await user.selectOptions(
				screen.getByRole('combobox', { name: 'Notebook to open' }),
				'notebook-2',
			);
			await user.click(screen.getByRole('button', { name: 'Open notebook' }));
			await screen.findByTitle('Notebook Costs');
			await act(async () => {
				stale.resolve(jsonOk({ conversation: original }));
				await refresh;
			});
			expect(client.getQueryData(queryKey)).toMatchObject({
				conversation: { context: { working_notebook: 'notebook-2' } },
			});
			expect(screen.getByTitle('Notebook Costs')).toBeVisible();
		});

		it('resizes with the keyboard and remembers the width', async () => {
			setup({ route: saved, workingNotebook: 'notebook-1' });
			const divider = await screen.findByRole('separator', { name: 'Notebook pane width' });
			fireEvent.keyDown(divider, { key: 'ArrowLeft' });
			expect(divider).toHaveAttribute('aria-valuenow', '55');
			expect(localStorage.getItem('marimohub.chat.notebook-pane-width')).toBe('55');
		});
	});
});
