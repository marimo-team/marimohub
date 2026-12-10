import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

import { isReadOnlyTool } from './permissions/policies';

export function createChatMcpClient() {
	return new Client({ name: 'marimohub-chat', version: '1' });
}

export function describeMcpTool(tool: Tool) {
	return {
		name: tool.name,
		description: tool.description ?? tool.name,
		inputSchema: tool.inputSchema,
		annotations: tool.annotations,
		readOnly: isReadOnlyTool(tool),
	};
}
