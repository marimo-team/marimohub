import { z } from 'zod';
import { serviceUrlField } from './common';
import { defineIntegration } from '../sdk';
import { zSecret } from '../secretFields';

export const mcpServerConfig = z.strictObject({
	url: serviceUrlField()
		.max(2048)
		.regex(/^https:\/\//, 'Use an HTTPS endpoint')
		.describe('Streamable HTTP endpoint'),
	allowed_tools: z
		.array(z.strictObject({ name: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/) }))
		.max(64)
		.optional()
		.describe('Exact tool names available in project chat. An empty list exposes no tools.'),
	bearer_token: zSecret().optional().describe('Shared server credential'),
	send_user_identity: z
		.boolean()
		.optional()
		.describe('Send a signed user and project assertion with approved tool calls'),
});

export const mcpServer = defineIntegration({
	kind: 'mcp_server',
	title: 'MCP server',
	description: 'Use selected tools from a remote MCP server in project chat.',
	category: 'other',
	brand: { color: '#475569' },
	schemaVersion: 1,
	configSchema: mcpServerConfig,
	uiHints: { bearer_token: { widget: 'password' } },
	render: () => ({}),
});
