import type { CreateIntegrationInput } from '@marimo-hub/core';

export const DEV_INTEGRATION = {
	kind: 'custom_env',
	name: 'local-development',
	config: { vars: { LOCAL_DEV_EXAMPLE: 'true' } },
	change_note: 'Seeded by pnpm dev',
} satisfies CreateIntegrationInput;

// Fixed endpoints from scripts/dev-services/compose.yaml (`pnpm dev:services`).
const DEV_S3_ENDPOINT = 'http://127.0.0.1:19000';
const DEV_ICEBERG_URI = 'http://127.0.0.1:18181';
const DEV_SERVICE_CREDENTIALS = { access_key_id: 'minioadmin', secret_access_key: 'minioadmin' };

export const connections = {
	sales: 'sales-warehouse',
	events: 'product-events',
	files: 'sample-files',
} as const;

export const DEV_SERVICE_INTEGRATIONS: CreateIntegrationInput[] = [
	{
		kind: 'postgres',
		name: connections.sales,
		config: {
			host: '127.0.0.1',
			port: 15432,
			database: 'analytics',
			username: 'analyst',
			password: 'local-reader',
			ssl: { mode: 'disable' },
			ambient_env: false,
		},
	},
	{
		kind: 's3',
		name: connections.files,
		config: {
			bucket: 'dev-data',
			broker_read_locations: [{ bucket: 'dev-data', prefix: 'samples' }],
			region: 'us-east-1',
			endpoint_url: DEV_S3_ENDPOINT,
			allow_insecure_transport: true,
			path_style: true,
			ambient_env: false,
			auth: { method: 'static', ...DEV_SERVICE_CREDENTIALS },
		},
	},
	{
		kind: 'iceberg_rest',
		name: connections.events,
		config: {
			uri: DEV_ICEBERG_URI,
			allow_insecure_transport: true,
			auth: { method: 'none' },
			access_delegation: 'none',
			// The fixture vends no client S3 config, so readers need the endpoint,
			// credentials, and broker authorization prefix spelled out.
			storage: {
				scheme: 's3',
				region: 'us-east-1',
				endpoint: DEV_S3_ENDPOINT,
				credentials: { method: 'static', ...DEV_SERVICE_CREDENTIALS },
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'demo' }],
			},
		},
	},
];

export const DEV_PROJECT_INTEGRATIONS: CreateIntegrationInput[] = [
	{
		name: 'analytics-playbook',
		kind: 'agent_context',
		config: {
			instructions:
				'Report sales in USD. Keep the monthly sales and product event samples separate because they cover different periods.',
			skills: [
				{
					name: 'monthly-sales',
					content: `---
name: monthly-sales
description: Compare monthly revenue, orders, and average order value.
---

Use ${connections.sales} and the monthly_sales view. Ask for approval before running
a read-only query. Sort by month and show revenue and average order value in USD.
Compute average order value from total revenue divided by total orders.`,
				},
				{
					name: 'event-mix',
					content: `---
name: event-mix
description: Inspect the product event catalog and identify available event fields.
---

Inspect demo.events in ${connections.events}. Describe the timestamp, event type and value.
Count events by name if the user requests a breakdown. Only purchase values are
dollar amounts. Avoid inferring a conversion rate without user identifiers.`,
				},
			],
		},
	},
	{
		name: 'report-typography',
		kind: 'custom_css',
		config: { css: ':root { --marimo-heading-font: Georgia, serif; }' },
	},
];
