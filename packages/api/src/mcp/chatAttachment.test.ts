import { expect, it } from 'vitest';
import { SandboxId } from '@marimo-hub/core';
import { ConversationService } from '@marimo-hub/core/chat';
import { fakeComputeFrom, makeFakeSandbox } from '@marimo-hub/core/testing';
import { connectMcpClient, createMcpSession, mcpPrincipal, mcpRequest } from '../testing/mcp';

async function setup() {
	const { instance, calls } = makeFakeSandbox();
	instance.resolveProcessPath = (path) => `/local${path}`;
	const { deps, project, session } = await createMcpSession(undefined, {
		compute: fakeComputeFrom(instance),
	});
	const created = await deps.services.sessions.createSession({
		project_id: project.id,
		notebook_id: session.notebook_id,
		user_id: mcpPrincipal.id,
		sandbox_id: SandboxId.create(),
	});
	await deps.services.sessions.setRunning(project.id, created.session_id, 'https://kernel.example');
	const service = new ConversationService(deps.bucket);
	const conversation = await service.create(project.id, mcpPrincipal.id);
	const saved = await service.send(
		project.id,
		mcpPrincipal.id,
		conversation.id,
		'Explore this file',
		async () => [{ type: 'text', text: 'Ready' }],
		{
			attachments: [
				{ name: 'data.parquet', mediaType: 'application/vnd.apache.parquet', data: 'AP8=' },
			],
		},
	);
	const client = await connectMcpClient(deps, mcpPrincipal, {
		...mcpRequest,
		attachmentContext: { pid: project.id, cid: conversation.id },
	});
	return {
		client,
		calls,
		deps,
		project,
		sessionId: created.session_id,
		cid: conversation.id,
		fileId: saved.messages[0].metadata.attachments![0].id,
	};
}

it('copies private bytes into the edit session and returns its process-visible path', async () => {
	const { client, calls, sessionId, fileId } = await setup();
	const reply = await client.callTool({
		name: 'load_chat_attachment',
		arguments: {
			attachment_id: fileId,
			session_id: sessionId,
		},
	});
	expect(reply.isError).not.toBe(true);
	const file = calls.writeFiles.at(-1)?.[0];
	expect(file).toMatchObject({
		path: expect.stringMatching(/^\/tmp\/chat-.*-data\.parquet$/),
		content: new Uint8Array([0, 255]),
	});
	expect(reply.structuredContent).toMatchObject({ path: `/local${file?.path}` });
});

it('rejects files from another conversation and unavailable sessions before writing to the sandbox', async () => {
	const { client, calls, deps, project, sessionId, fileId } = await setup();
	const other = await new ConversationService(deps.bucket).create(project.id, mcpPrincipal.id);
	const otherClient = await connectMcpClient(deps, mcpPrincipal, {
		...mcpRequest,
		attachmentContext: { pid: project.id, cid: other.id },
	});
	const call = (connection: typeof client, session: string, attachment: string) =>
		connection.callTool({
			name: 'load_chat_attachment',
			arguments: { session_id: session, attachment_id: attachment },
		});
	expect((await call(otherClient, sessionId, fileId)).isError).toBe(true);
	expect((await call(client, sessionId, crypto.randomUUID())).isError).toBe(true);
	expect((await call(client, 'missing-session', fileId)).isError).toBe(true);
	await deps.services.sessions.markTerminated(project.id, sessionId);
	expect((await call(client, sessionId, fileId)).isError).toBe(true);
	expect(calls.writeFiles).toHaveLength(0);
});
