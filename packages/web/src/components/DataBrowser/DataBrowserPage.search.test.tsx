import { beforeAll, describe, expect, it } from 'vitest';
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import { deferred } from '@/test/deferred';
import { browseKeys, projectKeys } from '@/api/queryKeys';
import {
	createTestQueryClient,
	installRangeClientRects,
	jsonError,
	jsonOk,
	setupUser,
} from '@/test/render';
import { IID, PID, lakeEntry, setup, waitForSqlEditor } from './DataBrowserPage.testWorld';

const route = `/projects/${PID}/data/${IID}`;
const selectedRoute = `${route}?ns=sales&table=orders&q=ord`;
const originalLocation = 's3://warehouse/sales/orders';
const namespace = ['cat."west"', 'R&D + #1/雪'];
const encodedNamespace = namespace.join('\u001f');
const table = 'Orders "Q1" +&%';
const other = { ...lakeEntry, id: 'other', name: 'Other' };
const item = { integration_id: IID, namespace, table };
const searchButton = () => screen.findByRole('button', { name: 'Search source lake' });
const location = () => new URL(screen.getByTestId('location').textContent, 'http://test');

async function waitForSelectedTable() {
	await screen.findByTestId('browse-table');
	await screen.findByText(originalLocation);
}

function results(items: (typeof item)[], reason: string | null = null) {
	return jsonOk({
		items,
		coverage: { partial: !!reason, reason },
	});
}

describe('table source search', () => {
	beforeAll(installRangeClientRects);

	it('keeps running SQL and its result when a search hit changes the focused table', async () => {
		const user = setupUser();
		const pending = deferred<Response>();
		let signal: AbortSignal | null | undefined;
		setup(`${selectedRoute}&surface=query`, {
			role: 'manager',
			querySurface: { available: true },
			queryResponse: (requestSignal) => {
				signal = requestSignal;
				return pending.promise;
			},
			tableSearchResponse: () => results([item]),
		});
		const editor = await waitForSqlEditor();
		await user.click(screen.getByRole('button', { name: 'Run' }));
		await waitFor(() => expect(signal?.aborted).toBe(false));
		await user.click(await searchButton());
		await user.click(await screen.findByText(table));
		const params = location().searchParams;
		expect(params.get('surface')).toBe('query');
		expect(params.get('ns')).toBe(encodedNamespace);
		expect(params.get('table')).toBe(table);
		expect(params.has('q')).toBe(false);
		expect(editor).toBeInTheDocument();
		expect(signal?.aborted).toBe(false);
		pending.resolve(
			jsonOk({ columns: ['status'], rows: [['finished']], truncated: false, execution_ms: 1 }),
		);
		expect(await screen.findByText('finished')).toBeInTheDocument();
	});

	it.each(['search conflict', 'connection refresh'])(
		'discards SQL completions when the replacement schema fails after a %s',
		async (change) => {
			const user = setupUser();
			const entry = { ...lakeEntry };
			const client = createTestQueryClient();
			const fetch = setup(
				`${selectedRoute}&surface=query`,
				{
					entry,
					role: 'manager',
					querySurface: { available: true },
					tableSearchResponse: () => jsonError('CONFLICT', 'Connection changed', 409),
					catalogResponse: (target) => {
						if (
							target.pathname.endsWith('/query/schema') &&
							(entry.current_version !== lakeEntry.current_version ||
								entry.updated_at !== lakeEntry.updated_at)
						)
							return jsonError('SERVICE_UNAVAILABLE', 'Replacement unavailable', 503);
					},
				},
				client,
			);
			const editor = await waitForSqlEditor();
			if (change === 'search conflict') {
				entry.current_version++;
				await user.click(await searchButton());
			} else {
				entry.updated_at = '2026-02-01T00:00:00Z';
				await act(async () =>
					client.invalidateQueries({ queryKey: projectKeys.integrations(PID) }),
				);
			}
			await screen.findByText('SQL schema unavailable');
			expect(editor).not.toBeInTheDocument();
			expect(screen.getByText('Replacement unavailable')).toBeInTheDocument();
			const schemas = fetch.mock.calls.filter(([url]) =>
				String(url).includes('/browse/query/schema'),
			);
			expect(schemas.length).toBeGreaterThan(1);
			expect(schemas.at(-1)?.[1]?.cache).toBe('no-store');
		},
	);

	it('keeps focus from reopening the tree while the replacement revision is pending', async ({
		onTestFinished,
	}) => {
		const user = setupUser();
		const entry = { ...lakeEntry };
		const gate = deferred();
		const client = createTestQueryClient();
		const fetch = setup(
			selectedRoute,
			{
				entry,
				integrationsGate: () =>
					entry.current_version !== lakeEntry.current_version ? gate.promise : undefined,
				tableSearchResponse: () => {
					entry.current_version++;
					return jsonError('CONFLICT', 'Connection changed', 409);
				},
			},
			client,
		);
		const checks = () => fetch.mock.calls.filter(([url]) => String(url).endsWith('/browse'));
		onTestFinished(() => {
			gate.resolve();
			focusManager.setFocused(undefined);
		});
		await waitForSelectedTable();
		await user.click(await searchButton());
		await waitFor(() => expect(screen.queryByTestId('browse-namespace')).toBeNull());
		expect(client.isFetching({ queryKey: projectKeys.integrations(PID) })).toBe(1);
		await act(async () => {
			focusManager.setFocused(false);
			await client.invalidateQueries({
				queryKey: browseKeys.capability(PID, IID),
				refetchType: 'none',
			});
			focusManager.setFocused(true);
		});
		expect(checks()).toHaveLength(1);
		expect(screen.queryByLabelText('Filter loaded tables')).toBeNull();
		await act(async () => gate.resolve());
		await screen.findByTestId('browse-namespace');
		expect(checks()).toHaveLength(2);
	});

	it.each([true, false])(
		'requires reauthorization and a fresh SQL schema after denial (capability outage: %s)',
		async (outage) => {
			const user = setupUser();
			let denied = false;
			let capabilityDown = false;
			let schemaCalls = 0;
			setup(`${selectedRoute}&surface=query`, {
				role: 'manager',
				querySurface: { available: true },
				tableSearchResponse: () => {
					denied = true;
					capabilityDown = outage;
					return jsonError('FORBIDDEN', 'Search denied', 403);
				},
				connectionResponse: () =>
					capabilityDown ? jsonError('SERVICE_UNAVAILABLE', 'Access check failed', 503) : undefined,
				catalogResponse: (target) => {
					if (!target.pathname.endsWith('/query/schema')) return;
					schemaCalls++;
					if (denied) return jsonError('SERVICE_UNAVAILABLE', 'Schema refresh failed', 503);
				},
			});
			const editor = await waitForSqlEditor();
			await user.click(await searchButton());
			if (outage) {
				await screen.findByText('Access check failed');
				expect(editor).not.toBeInTheDocument();
				expect(screen.queryByTestId('browse-namespace')).toBeNull();
				expect(screen.queryByLabelText('Filter loaded tables')).toBeNull();
				expect(schemaCalls).toBe(1);
				capabilityDown = false;
				await user.click(screen.getByRole('button', { name: 'Retry' }));
			}
			await screen.findByText('SQL schema unavailable');
			expect(editor).not.toBeInTheDocument();
			await screen.findByText('Schema refresh failed');
			expect(schemaCalls).toBe(2);
			expect(screen.queryByRole('button', { name: 'Run' })).toBeNull();
			denied = false;
			await user.click(screen.getByRole('button', { name: 'Refresh' }));
			expect(await waitForSqlEditor()).not.toBe(editor);
		},
	);

	it('does not offer expanded or linked namespaces from an obsolete connection for a narrower search', async () => {
		const user = setupUser();
		const entry = { ...lakeEntry };
		const client = createTestQueryClient();
		const rootRevisions: (string | undefined)[] = [];
		setup(
			selectedRoute,
			{
				entry,
				tableSearchResponse: (target) => {
					if (entry.updated_at === lakeEntry.updated_at) {
						entry.updated_at = '2026-02-01T00:00:00Z';
						return jsonError('CONFLICT', 'Connection changed', 409);
					}
					if (target.searchParams.get('namespace') === 'current') return results([]);
					return results([], 'budget');
				},
				catalogResponse: (target) => {
					if (!target.pathname.endsWith('/namespaces') || target.searchParams.has('parent')) return;
					const connections = client.getQueryData<(typeof entry)[]>(projectKeys.integrations(PID));
					rootRevisions.push(connections?.[0]?.updated_at);
					const items =
						entry.updated_at === lakeEntry.updated_at ? [['sales'], ['archive']] : [['current']];
					return jsonOk({ items, next_cursor: null });
				},
			},
			client,
		);
		await waitForSelectedTable();
		await user.click(screen.getByText('archive'));
		await user.click(await searchButton());
		await user.click(await screen.findByText('current'));
		await user.click(await searchButton());
		expect(rootRevisions).toEqual([lakeEntry.updated_at, entry.updated_at]);
		const picker = await screen.findByLabelText('Search one namespace');
		expect(screen.queryByRole('option', { name: '"archive"' })).toBeNull();
		expect(screen.queryByRole('option', { name: '"sales"' })).toBeNull();
		await user.selectOptions(picker, 'current');
		await screen.findByText('No matching tables.');
	});

	it('drops the selected schema, tree and preview when search finds a disabled connection', async () => {
		const user = setupUser();
		const entry = { ...lakeEntry };
		setup(selectedRoute, {
			entry,
			capability: { metadata: true, preview: true },
			tableSearchResponse: () => {
				entry.enabled = false;
				return jsonError('VALIDATION_ERROR', 'Connection disabled', 422);
			},
		});
		await waitForSelectedTable();
		await user.click(screen.getByRole('tab', { name: 'Preview' }));
		await user.click(screen.getByRole('button', { name: 'Load preview' }));
		await screen.findByText('paid');
		await user.click(await searchButton());
		await screen.findByText('This connection is disabled.');
		expect(screen.queryByText('paid')).toBeNull();
		expect(screen.queryByTestId('browse-namespace')).toBeNull();
		expect(screen.queryByRole('tab', { name: 'Schema' })).toBeNull();
		expect(screen.queryByLabelText('Filter loaded tables')).toBeNull();
	});

	it('reloads only the changed catalog after a conflict, even for the same table name', async () => {
		const user = setupUser();
		const entry = { ...lakeEntry };
		const client = createTestQueryClient();
		const inactive = [...browseKeys.all, PID, IID, 'inactive-schema'];
		client.setQueryData(inactive, { columns: [] });
		const unrelated = [...browseKeys.all, PID, other.id, 'inactive-schema'];
		client.setQueryData(unrelated, { columns: [] });
		setup(
			selectedRoute,
			{
				entry,
				tableSearchResponse: () => {
					if (entry.current_version === lakeEntry.current_version) {
						entry.current_version++;
						return jsonError('CONFLICT', 'Connection changed', 409);
					}
					return results([{ integration_id: IID, namespace: ['sales'], table: 'orders' }]);
				},
				catalogResponse: (target) => {
					if (entry.current_version === lakeEntry.current_version) return;
					if (target.pathname.endsWith('/browse/schema'))
						return jsonOk({ columns: [{ name: 'replacement_id', type: 'long', nullable: false }] });
					if (target.pathname.endsWith('/tables'))
						return jsonOk({ items: ['orders', 'orders_archive'], next_cursor: null });
					if (target.pathname.endsWith('/namespaces') && !target.searchParams.has('parent'))
						return jsonOk({ items: [['sales'], ['finance']], next_cursor: null });
				},
			},
			client,
		);
		await waitForSelectedTable();
		await user.click(await searchButton());
		await user.click(await searchButton());
		await user.click(await screen.findByText('"sales"'));
		expect(await screen.findByText('replacement_id')).toBeInTheDocument();
		expect(screen.queryByText(originalLocation)).toBeNull();
		expect(await screen.findByText('orders_archive')).toBeInTheDocument();
		expect(await screen.findByText('finance')).toBeInTheDocument();
		expect(client.getQueryData(inactive)).toBeUndefined();
		expect(client.getQueryData(unrelated)).toEqual({ columns: [] });
		expect(client.getQueryState(unrelated)?.isInvalidated).toBe(false);
	});

	it.each([
		[409, 'CONFLICT'],
		[422, 'VALIDATION_ERROR'],
	] as const)(
		'discards the previous schema even when reloading after %i fails',
		async (status, code) => {
			const user = setupUser();
			let changed = false;
			setup(selectedRoute, {
				tableSearchResponse: () => {
					changed = true;
					return jsonError(code, 'Search unavailable', status);
				},
				catalogResponse: (target) =>
					changed && target.pathname.endsWith('/browse/schema')
						? jsonError('SERVICE_UNAVAILABLE', 'Schema unavailable', 503)
						: undefined,
			});
			await screen.findByText(originalLocation);
			await user.click(await searchButton());
			await screen.findByText('Schema unavailable');
			expect(screen.queryByText(originalLocation)).toBeNull();
		},
	);

	it('filters locally until submitted and restores the exact selected catalog and table on forward navigation', async () => {
		const user = setupUser();
		const fetch = setup(route, {
			tableSearchResponse: (url) => {
				expect(url.searchParams.get('q')).toBe('Ord');
				return results([
					item,
					{ ...item, namespace: ['east', namespace[1]] },
					{ ...item, integration_id: 'other', table: 'Ord foreign' },
				]);
			},
			catalogResponse: (target) => {
				if (target.pathname.endsWith('/namespaces')) {
					const parent = target.searchParams.getAll('parent');
					return jsonOk({
						items:
							parent.length === 0
								? [namespace.slice(0, 1)]
								: parent.length === 1 && parent[0] === namespace[0]
									? [namespace]
									: [],
						next_cursor: null,
					});
				}
				if (!target.pathname.endsWith('/tables')) return;
				return jsonOk({
					items:
						target.searchParams.getAll('namespace').join('\u001f') === encodedNamespace
							? [table]
							: [],
					next_cursor: null,
				});
			},
		});
		await user.type(await screen.findByPlaceholderText('Filter loaded tables…'), 'Ord');
		expect(fetch.mock.calls.some(([url]) => String(url).includes('/tables/search'))).toBe(false);
		await user.keyboard('{Enter}');
		expect(await screen.findAllByText(table)).toHaveLength(2);
		expect(screen.queryByText('Ord foreign')).toBeNull();
		await user.click(screen.getByText('"cat.""west"""."R&D + #1/雪"'));
		expect(location().pathname).toBe(route);
		expect(location().searchParams.get('ns')).toBe(encodedNamespace);
		expect(location().searchParams.get('table')).toBe(table);
		expect(location().searchParams.has('q')).toBe(false);
		expect(await screen.findByTestId('browse-table')).toHaveAttribute('aria-current', 'true');
		const schema = fetch.mock.calls.find(([url]) => String(url).includes('/browse/schema?'));
		const params = new URL(String(schema?.[0]), 'http://test').searchParams;
		expect(params.getAll('namespace')).toEqual(namespace);
		expect(params.get('table')).toBe(table);
		await user.click(screen.getByTestId('history-back'));
		expect(location().searchParams.get('q')).toBe('Ord');
		expect(location().searchParams.has('table')).toBe(false);
		await user.click(screen.getByTestId('history-forward'));
		expect(await screen.findByTestId('browse-table')).toHaveAttribute('aria-current', 'true');
	});

	it.each(['timeout', 'budget'])(
		'reports incomplete coverage on %s and narrows to an expanded namespace',
		async (reason) => {
			const user = setupUser();
			setup(`${route}?q=ord`, {
				tableSearchResponse: (url) => {
					return url.searchParams.get('namespace') === 'sales'
						? results([])
						: results([item], reason);
				},
			});
			await user.click(await screen.findByTestId('browse-namespace'));
			await user.click(await searchButton());
			expect(
				await screen.findByText(/Incomplete results.*more specific table name/),
			).toBeInTheDocument();
			expect(screen.getByText(table)).toBeInTheDocument();
			await user.selectOptions(screen.getByLabelText('Search one namespace'), 'sales');
			expect(await screen.findByText('No matching tables.')).toBeInTheDocument();
			expect(screen.queryByText(table)).toBeNull();
		},
	);

	it('preserves the full query and selected identifiers at the field boundary', async () => {
		const user = setupUser();
		const q = `${'界'.repeat(251)} +&%"`;
		const long = { ...item, table: `${q}  EU`, namespace: [`north.${'東'.repeat(300)}`, 'Q +&"'] };
		const queries: (string | null)[] = [];
		setup(`${route}?${new URLSearchParams({ q: `${q}x` })}`, {
			tableSearchResponse: (url) => {
				queries.push(url.searchParams.get('q'));
				return results([long]);
			},
		});
		const field = await screen.findByLabelText('Filter loaded tables');
		expect(field).toHaveValue(`${q}x`);
		expect(screen.getByText(/256 characters/)).toBeInTheDocument();
		await user.click(field);
		await user.keyboard('{Enter}');
		expect(queries).toEqual([]);
		await user.keyboard('{End}{Backspace}');
		await user.click(await searchButton());
		const result = await screen.findByRole('button', { name: /EU/ });
		expect(queries).toEqual([q]);
		expect(result.textContent).toContain(long.table);
		await user.click(result);
		expect(location().searchParams.get('table')).toBe(long.table);
		expect(location().searchParams.get('ns')).toBe(long.namespace.join('\u001f'));
	});

	it.each(['budget', 'bytes', 'timeout', 'cycle', 'limit'])(
		'does not claim an empty catalog after %s truncation',
		async (reason) => {
			const user = setupUser();
			setup(`${route}?q=ord`, {
				tableSearchResponse: () => results([], reason),
			});
			await user.click(await searchButton());
			expect(await screen.findByText(/Incomplete results/)).toBeInTheDocument();
			expect(screen.queryByText('No matching tables.')).toBeNull();
		},
	);

	it('keeps the second source selected when a late search for the same name settles', async () => {
		const user = setupUser();
		const pending = deferred<Response>();
		setup(`${route}?q=ord`, {
			entries: [lakeEntry, other],
			tableSearchResponse: (url) => {
				return url.pathname.includes('/other/')
					? results([{ ...item, integration_id: 'other', namespace: ['current'] }])
					: pending.promise;
			},
		});
		await user.click(await searchButton());
		await screen.findByText('Cancel');
		await user.click(screen.getByText('Other'));
		await user.type(await screen.findByLabelText('Filter loaded tables'), 'ord');
		await user.click(await screen.findByRole('button', { name: 'Search source Other' }));
		const result = await screen.findByText('"current"');
		await act(async () => pending.resolve(results([item])));
		expect(screen.getAllByText(table)).toHaveLength(1);
		await user.click(result);
		expect(location().pathname).toBe(`/projects/${PID}/data/other`);
		expect(location().searchParams.get('ns')).toBe('current');
		expect(location().searchParams.get('table')).toBe(table);
	});

	it.each(['edit', 'switch', 'demote'])(
		'aborts a stale request on %s and ignores late results',
		async (action) => {
			const user = setupUser();
			let role: 'editor' | 'viewer' = 'editor';
			let signal: AbortSignal | null | undefined;
			const pending = deferred<Response>();
			setup(`${route}?q=ord`, {
				role: () => role,
				entries: [lakeEntry, other],
				tableSearchResponse: (_url, requestSignal) => {
					signal = requestSignal;
					return pending.promise;
				},
			});
			await user.click(await searchButton());
			await waitFor(() => expect(signal?.aborted).toBe(false));
			if (action === 'edit') await user.type(screen.getByLabelText('Filter loaded tables'), 'x');
			else if (action === 'switch') await user.click(screen.getByText('Other'));
			else {
				role = 'viewer';
				await user.click(screen.getByRole('button', { name: 'Refresh' }));
				await screen.findByText(/read-only access/);
				expect(screen.queryByLabelText('Filter loaded tables')).toBeNull();
			}
			await waitFor(() => expect(signal?.aborted).toBe(true));
			await act(async () => pending.resolve(results([item])));
			expect(screen.queryByText(table)).toBeNull();
			expect(location().pathname).toBe(action === 'switch' ? `/projects/${PID}/data/other` : route);
			expect(location().searchParams.has('table')).toBe(false);
		},
	);

	it('removes the loaded tree and selected schema when a search discovers a role change', async () => {
		const user = setupUser();
		let role: 'editor' | 'viewer' = 'editor';
		setup(selectedRoute, {
			role: () => role,
			tableSearchResponse: () => {
				role = 'viewer';
				return jsonError('FORBIDDEN', 'Search denied', 403);
			},
		});
		await waitForSelectedTable();
		await user.click(await searchButton());
		await screen.findByText(/read-only access/);
		expect(screen.queryByTestId('browse-namespace')).toBeNull();
		expect(screen.queryByText(originalLocation)).toBeNull();
		expect(screen.queryByLabelText('Filter loaded tables')).toBeNull();
	});

	it('does not reuse results after a permission denial', async () => {
		const user = setupUser();
		let denied = false;
		setup(`${route}?q=ord`, {
			tableSearchResponse: () => {
				return denied ? jsonError('FORBIDDEN', 'Search denied', 403) : results([item]);
			},
		});
		await user.click(await searchButton());
		await screen.findByText(table);
		await user.click(screen.getByRole('button', { name: 'Close results' }));
		denied = true;
		await user.click(await searchButton());
		expect(await screen.findByText('Search denied')).toBeInTheDocument();
		expect(screen.queryByText(table)).toBeNull();
	});
});
