import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_CHAT_CONFIG } from '@marimo-hub/api';
import type { ApiDeps, RuntimeHost, RuntimeInput } from '@marimo-hub/api';
import { messageText } from '@marimo-hub/core/chat';
import { z } from 'zod';
import { connections } from './devIntegrations';
import { salesDashboard as dashboard } from './devTemplates';

const salesQuery =
	'SELECT month, revenue, orders, average_order_value FROM monthly_sales ORDER BY month;';
const sales = z.object({
	rows: z.array(z.tuple([z.string(), z.coerce.number(), z.coerce.number(), z.coerce.number()])),
});
const catalog = z.object({
	projects: z.array(z.object({ notebooks: z.array(z.object({ title: z.string() })) })),
});
const integrationList = z.object({ items: z.array(z.object({ name: z.string() })) });

const actions = new Map([
	['monthly-sales', 'compare monthly sales'],
	['event-mix', 'inspect events'],
	['review-notebook', 'explain a notebook'],
	['project-tour', 'explore this project'],
	['explore-data', 'show data connections'],
]);

async function reply({ messages, tools }: RuntimeInput, host: RuntimeHost) {
	const user = messages.findLast((message) => message.role === 'user');
	const selected = await host.readSelectedSkills();
	if (selected.length > 0) await host.confirmSelectedSkills();
	const text = user ? messageText(user) : '';
	const prompt =
		actions.get(selected[0]?.name) ??
		text
			.trim()
			.toLowerCase()
			.replace(/[.!?]$/, '');

	async function call(toolName: string, input: Record<string, unknown>) {
		const toolCallId = randomUUID();
		host.emit({ type: 'tool-input-available', toolName, toolCallId, input });
		try {
			const output = await tools[toolName].execute(input, toolCallId);
			host.emit({ type: 'tool-output-available', toolCallId, output });
			return output;
		} catch (error) {
			host.emit({
				type: 'tool-output-error',
				toolCallId,
				errorText: 'Tool request did not complete.',
			});
			throw error;
		}
	}

	if (
		/^create (a |a new )?notebook$/.test(prompt) ||
		prompt === 'create a new notebook in this project that loads a sample dataset and plots it'
	) {
		const output = await call('create_notebook', {
			code: dashboard.code,
			tags: dashboard.tags,
			description: dashboard.description,
			title: 'Sales by region',
		});
		return z.object({ notebook_id: z.string() }).safeParse(output).success
			? 'Created **Sales by region**. Change the month to update the chart and order count.'
			: 'Notebook creation was not confirmed. Check the project before retrying.';
	}
	if (/explain|read a notebook/.test(prompt)) {
		const result = z
			.object({ code: z.string() })
			.parse(await call('get_notebook', { notebook: dashboard.title }));
		if (result.code === dashboard.code)
			return '**Regional sales dashboard** reads the sample CSV, filters by the selected month, and sorts the four regions by revenue. The cards show total revenue and orders. Each block in the chart represents about $1,000.';
		return 'The dashboard has been edited. This scripted demo can only explain the original sample.';
	}
	if (/data|sql|connection|integration|revenue|sales|events/.test(prompt)) {
		const { items } = integrationList.parse(await call('list_integrations', {}));
		const names = items.map(({ name }) => name);
		const hasSales = names.includes(connections.sales);
		const hasEvents = names.includes(connections.events);
		if (hasEvents && prompt === 'inspect events') {
			const schema = await call('get_table_schema', {
				integration: connections.events,
				namespace: ['demo'],
				table: 'events',
			});
			const { columns } = z
				.object({ columns: z.array(z.object({ name: z.string(), type: z.string() })) })
				.parse(schema);
			return [
				`**${connections.events} → demo.events**`,
				...columns.map(({ name, type }) => `- \`${name}\` (${type})`),
				'',
				'Group by **name** to count actions. Filter to purchases before summing **value** in dollars. The sample has no user identifier, so it cannot measure conversion per user.',
			].join('\n');
		}
		if (hasSales && prompt === 'compare monthly sales') {
			const { rows } = sales.parse(
				await call('run_query', { integration: connections.sales, sql: salesQuery }),
			);
			const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
			return [
				'**Monthly sales**',
				'',
				'| Month | Revenue | Orders | Average order |',
				'| --- | ---: | ---: | ---: |',
				...rows.map(
					([month, revenue, orders, average]) =>
						`| ${month} | ${dollars.format(revenue)} | ${orders} | ${dollars.format(average)} |`,
				),
			].join('\n');
		}
		const tips = names.map((name) => `- ${name}`);
		if (hasSales) tips.push('', 'Ask **Compare monthly sales** to query **monthly_sales**.');
		if (hasEvents) tips.push('', 'Ask **Inspect events** to see the Iceberg table schema.');
		if (names.includes(connections.files))
			tips.push('', `Preview **${connections.files} → Browse objects → samples → reports.csv**.`);
		if (!hasSales || !hasEvents)
			tips.push('', 'For the sample tables, run `pnpm dev:services` and restart `pnpm dev`.');
		return ['**Project connections**', ...tips].join('\n');
	}
	const { projects } = catalog.parse(await call('list_catalog', { include_sessions: false }));
	const titles = projects.flatMap((project) => project.notebooks.map((n) => `- ${n.title}`));
	return [
		'**Project notebooks**',
		...titles,
		'',
		'Try **Explain a notebook**, **Show data connections**, or **Create a notebook**.',
	].join('\n');
}

export function scriptedAi(): NonNullable<ApiDeps['ai']> {
	return {
		model: 'local-demo',
		signingSecret: randomBytes(32).toString('base64'),
		upstreamBaseUrl: 'https://demo.invalid/v1',
		upstreamFetch: async (request) =>
			new URL(request.url).pathname === '/v1/models'
				? Response.json({ object: 'list', data: [] })
				: new Response('Only scripted project chat is available.', { status: 501 }),
		chat: DEFAULT_CHAT_CONFIG,
		chatRuntime: {
			capabilities: new Set(['skills']),
			async run(input, host) {
				const answer = await reply(input, host).catch(
					() =>
						'I couldn’t complete that tool request. Check the activity above or try “Explore this project”.',
				);
				const id = randomUUID();
				host.emit({ type: 'text-start', id });
				for (const delta of `*Local demo · scripted reply*\n\n${answer}`.match(/\S+\s*/g) ?? []) {
					await delay(30, undefined, { signal: host.signal });
					host.emit({ type: 'text-delta', id, delta });
				}
				host.emit({ type: 'text-end', id });
				return { type: 'complete' };
			},
		},
	};
}
