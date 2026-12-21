import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import { projectKeys, userKeys } from '@/api/queryKeys';
import { createTestQueryClient, installRangeClientRects, setupUser } from '@/test/render';
import { sqlWorkspaceKey } from './sqlWorkspaceUtils';
import {
	IID,
	PID,
	lakeEntry,
	objectKind,
	setup,
	waitForSqlEditor,
} from './DataBrowserPage.testWorld';

const base = `/projects/${PID}/data/${IID}`;
const detail = `${base}?bucket=lake&prefix=data%2F&key=data%2Ffile.csv`;
const storageKey = sqlWorkspaceKey('user_1', PID, IID);
const s3 = {
	kind: objectKind,
	entry: { ...lakeEntry, kind: 's3' },
	role: 'manager',
	querySurface: { available: true },
} as const;
const button = (name: string) => screen.findByRole('button', { name });
const object = (key: string) => ({ kind: 'object', name: key, key, size: 20 });

function expectNoSqlRequests(fetch: ReturnType<typeof setup>) {
	expect(fetch.mock.calls.some(([url]) => String(url).includes('/browse/query'))).toBe(false);
}

function expectNoPosts(fetch: ReturnType<typeof setup>) {
	expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
}

function expectNoActions() {
	expect(screen.queryByRole('button', { name: /Copy SQL|Open in SQL/ })).not.toBeInTheDocument();
}

function storeDraft(draft: string, history: string[] = [], key = storageKey) {
	const stored = JSON.stringify({ draft, history });
	localStorage.setItem(key, stored);
	return stored;
}

describe('S3 file queries', () => {
	beforeAll(installRangeClientRects);
	afterEach(() => localStorage.clear());

	it.each([
		['csv', 'read_csv_auto'],
		['Parquet', 'read_parquet'],
	])(
		'copies and opens the identical exact %s query without running it',
		async (extension, reader) => {
			const user = setupUser();
			const key = `data/L'été 東京.${extension}`;
			const sql = `SELECT * FROM ${reader}('s3://lake/data/L''été 東京.${extension}', hive_partitioning = false) LIMIT 100;`;
			const fetch = setup(`${base}?bucket=lake&prefix=data%2F&key=${encodeURIComponent(key)}`, s3);
			await user.click(await button('Copy SQL'));
			expect(await navigator.clipboard.readText()).toBe(sql);
			expect(await screen.findByText('Copied')).toBeInTheDocument();
			expect(localStorage.getItem(storageKey)).toBeNull();
			expectNoSqlRequests(fetch);
			await user.click(await button('Open in SQL'));
			expect(await waitForSqlEditor()).toHaveTextContent(sql);
			expectNoPosts(fetch);
			await user.click(await button('Objects'));
			expect(await screen.findByText(`s3://lake/${key}`)).toBeInTheDocument();
			expect(screen.getByTestId('location')).toHaveTextContent('prefix=data%2F');
		},
	);

	it('keeps draft and history until insertion and does not replay on back/forward', async () => {
		const user = setupUser();
		const stored = { draft: 'SELECT 42', history: ['SELECT 1'] };
		localStorage.setItem(storageKey, JSON.stringify(stored));
		const fetch = setup(detail, { ...s3, queryFailure: 'SQL access changed.' });
		await user.click(await button('Copy SQL'));
		const sql = await navigator.clipboard.readText();
		await user.click(await button('Open in SQL'));
		expect(await waitForSqlEditor()).toHaveTextContent(stored.draft);
		await user.click(await button('Cancel'));
		expect(localStorage.getItem(storageKey)).toBe(JSON.stringify(stored));
		await user.click(screen.getByTestId('history-back'));
		await user.click(await button('Open in SQL'));
		await waitForSqlEditor();
		await user.click(await button('Insert'));
		const updated = JSON.stringify({ ...stored, draft: `${sql}\n\n${stored.draft}` });
		expect(localStorage.getItem(storageKey)).toBe(updated);
		await user.click(await button('Run'));
		await screen.findByText('SQL access changed.');
		const run = fetch.mock.calls.find(([url]) => String(url).endsWith('/browse/query'));
		expect(JSON.parse(String(run?.[1]?.body))).toEqual({ sql: sql.slice(0, -1) });
		await user.click(screen.getByTestId('history-back'));
		await button('Open in SQL');
		await user.click(screen.getByTestId('history-forward'));
		await waitForSqlEditor();
		expect(screen.queryByRole('button', { name: 'Insert' })).not.toBeInTheDocument();
		expect(localStorage.getItem(storageKey)).toBe(updated);
	});

	it('reports clipboard refusal without changing views', async ({ onTestFinished }) => {
		const user = setupUser();
		const write = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
		onTestFinished(() => write.mockRestore());
		setup(detail, s3);
		await user.click(await button('Copy SQL'));
		expect(await screen.findByText('Could not copy to clipboard')).toBeInTheDocument();
		expect(screen.queryByText('Copied')).not.toBeInTheDocument();
		expect(await button('Open in SQL')).toBeEnabled();
	});

	it.each([
		['photo.png', 'video.mp4', 'report.pdf', 'blob.bin'],
		['photo.png', 'file.csv'],
	])('preserves media browsing without query requests in %s and %s', async (...keys) => {
		const user = setupUser();
		const fetch = setup(base, { ...s3, objectEntries: keys.map(object) });
		for (const key of keys) {
			await user.click(await screen.findByText(key));
			await screen.findByText(`s3://lake/${key}`);
			if (key.endsWith('.csv')) expect(await button('Open in SQL')).toBeEnabled();
			else expectNoActions();
			expect(screen.getByRole('link', { name: 'Download' })).toBeInTheDocument();
			expect(await button('Copy snippet')).toBeEnabled();
			expect(await button('Open in Notebook')).toBeEnabled();
			expect(screen.getByRole('tab', { name: 'Preview' })).toBeInTheDocument();
			await user.click(await button('Close details'));
		}
		expectNoSqlRequests(fetch);
		expectNoPosts(fetch);
	});

	it.each([
		{ role: 'editor' as const },
		{ queryEnabled: false },
		{ querySurface: { available: false, reason: 'SQL disabled' } },
	])('keeps setup warnings and SQL actions out of Objects for %j', async (options) => {
		setup(detail, { ...s3, ...options });
		await screen.findByText('s3://lake/data/file.csv');
		expectNoActions();
		expect(screen.queryByText('Run SQL unavailable.')).not.toBeInTheDocument();
	});

	it('shows readiness on demand for a shared integration', async () => {
		const user = setupUser();
		setup(base, {
			...s3,
			entry: { ...s3.entry, scope: 'org' },
			querySurface: { available: false, reason: 'Missing read locations' },
		});
		await user.click(await button('Query'));
		expect(await screen.findByText('Missing read locations')).toBeInTheDocument();
		expect(screen.getByText(/Ask an organization administrator/)).toBeInTheDocument();
		await user.click(await button('Objects'));
		await screen.findByText('events.jsonl');
		expect(screen.queryByText('Missing read locations')).not.toBeInTheDocument();
	});

	it('copies just the focused file as SQL and retains the full URI selection', async () => {
		const user = setupUser();
		const fetch = setup(base, {
			...s3,
			objectEntries: [object('part[1].csv'), object('report.tsv')],
		});
		await user.click(await screen.findByText('part[1].csv'));
		await screen.findByText('s3://lake/part[1].csv');
		expectNoActions();
		await user.keyboard('{Control>}');
		await user.click(screen.getByText('report.tsv'));
		await user.keyboard('{/Control}');
		await user.click(await button('Copy SQL'));
		expect(await navigator.clipboard.readText()).toBe(
			"SELECT * FROM read_csv_auto('s3://lake/report.tsv', delim = '\\t', hive_partitioning = false) LIMIT 100;",
		);
		await user.click(await button('Copy 2 selected URIs'));
		expect(await navigator.clipboard.readText()).toBe(
			's3://lake/part[1].csv\ns3://lake/report.tsv',
		);
		expectNoSqlRequests(fetch);
	});

	it.each([true, false])(
		'checks whether a delete marker is current (latest=%s) even with cached metadata',
		async (isLatest) => {
			const user = setupUser();
			const fetch = setup(detail, {
				...s3,
				objectVersions: [
					{
						bucket: 'lake',
						key: 'data/file.csv',
						version_id: 'deleted',
						kind: 'delete-marker',
						is_latest: isLatest,
					},
				],
			});
			await button('Copy URI');
			await user.click(await screen.findByRole('tab', { name: 'Versions' }));
			expect(await screen.findByRole('button', { name: /Delete marker/ })).toBeDisabled();
			if (isLatest) expectNoActions();
			else expect(await button('Open in SQL')).toBeEnabled();
			expectNoSqlRequests(fetch);
		},
	);

	it('keeps SQL available without permission to list versions for a current object', async () => {
		const user = setupUser();
		setup(detail, { ...s3, role: 'admin', objectFailures: { versions: 'Cannot list versions' } });
		await user.click(await screen.findByRole('tab', { name: 'Versions' }));
		await screen.findByText('Cannot list versions');
		expect(await button('Open in SQL')).toBeEnabled();
		expect(await button('Copy SQL')).toBeEnabled();
	});

	it('withdraws actions on permission refresh without losing object details', async () => {
		const user = setupUser();
		const querySurface = { available: true, reason: 'Run SQL disabled' };
		setup(detail, { ...s3, querySurface });
		await button('Open in SQL');
		querySurface.available = false;
		await user.click(await button('Refresh'));
		await waitFor(expectNoActions);
		expect(screen.queryByText(querySurface.reason)).not.toBeInTheDocument();
		expect(await button('Copy URI')).toBeEnabled();
		querySurface.available = true;
		await user.click(await button('Refresh'));
		expect(await button('Open in SQL')).toBeEnabled();
	});

	it('discards a pending insertion when the user changes', async () => {
		const user = setupUser();
		const client = createTestQueryClient();
		const first = storeDraft('SELECT 11;');
		const secondKey = sqlWorkspaceKey('user_2', PID, IID);
		const second = storeDraft('SELECT 22;', [], secondKey);
		setup(detail, s3, client);
		await user.click(await button('Open in SQL'));
		await button('Insert');
		await act(async () => {
			client.setQueryData(userKeys.me(), { id: 'user_2' });
		});
		await waitFor(() =>
			expect(document.querySelector('.cm-content')).toHaveTextContent('SELECT 22;'),
		);
		expect(screen.queryByRole('button', { name: 'Insert' })).not.toBeInTheDocument();
		expect(localStorage.getItem(storageKey)).toBe(first);
		expect(localStorage.getItem(secondKey)).toBe(second);
	});

	it('returns to the selected object when a manager loses SQL while deciding about a draft', async () => {
		const user = setupUser();
		const client = createTestQueryClient();
		const stored = storeDraft('SELECT 1;');
		const fetch = setup(detail, s3, client);
		await user.click(await button('Open in SQL'));
		await button('Insert');
		await act(async () => {
			client.setQueryData(projectKeys.detail(PID), { id: PID, name: 'Demo', your_role: 'editor' });
		});
		await screen.findByText('s3://lake/data/file.csv');
		expectNoActions();
		expect(screen.queryByRole('button', { name: /^(Query|Run|Insert)$/ })).not.toBeInTheDocument();
		expect(localStorage.getItem(storageKey)).toBe(stored);
		expectNoPosts(fetch);
	});

	it('recovers from a failed SQL schema request without overwriting the draft or blocking Objects', async () => {
		const user = setupUser();
		const stored = storeDraft('SELECT 3;', ['SELECT 2;']);
		const fetch = setup(detail, { ...s3, querySchemaFailure: 'SQL unavailable' });
		await user.click(await button('Open in SQL'));
		await screen.findByText('SQL schema unavailable');
		expect(screen.queryByRole('button', { name: 'Run' })).not.toBeInTheDocument();
		await user.click(await button('Objects'));
		await user.click(await button('Copy URI'));
		expect(await navigator.clipboard.readText()).toBe('s3://lake/data/file.csv');
		expect(localStorage.getItem(storageKey)).toBe(stored);
		expectNoPosts(fetch);
	});

	it('hides SQL for historical versions', async () => {
		setup(`${detail}&version=v1`, s3);
		await screen.findByText('version v1');
		expectNoActions();
	});

	it('keeps a saved draft on direct Query access and offers the file chooser', async () => {
		const user = setupUser();
		storeDraft('SELECT 7;');
		setup(`${detail}&surface=query`, s3);
		expect(await waitForSqlEditor()).toHaveTextContent('SELECT 7;');
		expect(screen.queryByRole('button', { name: 'Insert' })).not.toBeInTheDocument();
		await user.click(await button('Choose file in Objects'));
		await screen.findByText('events.jsonl');
		expect(screen.queryByLabelText('Object details')).not.toBeInTheDocument();
	});

	it('offers a manual exact path starter without listing', async () => {
		const fetch = setup(`${base}?surface=query`, { ...s3, objectsAvailable: false });
		expect(await waitForSqlEditor()).toHaveTextContent(
			"read_parquet('s3://<bucket>/<prefix>/file.parquet', hive_partitioning = false)",
		);
		expect(await button('Query')).toHaveAttribute('aria-pressed', 'true');
		expect(screen.getByText(/without wildcards/)).toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Choose file in Objects' }),
		).not.toBeInTheDocument();
		expect(
			fetch.mock.calls.some(
				([url, init]) => String(url).includes('/browse/objects') || init?.method === 'POST',
			),
		).toBe(false);
	});

	it('allows returning to preview and download when access changes after opening', async () => {
		const user = setupUser();
		setup(detail, { ...s3, queryFailure: 'SQL cannot read this location.' });
		await user.click(await button('Open in SQL'));
		await waitForSqlEditor();
		await user.click(await button('Run'));
		expect(await screen.findByRole('alert')).toHaveTextContent('SQL cannot read this location.');
		expect(screen.queryByText('Run a query to see results.')).not.toBeInTheDocument();
		expect(screen.queryByText('Query an S3 file')).not.toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Open integration settings' })).toHaveAttribute(
			'href',
			`/projects/${PID}/integrations`,
		);
		await user.click(await button('Objects'));
		await user.click(await screen.findByRole('tab', { name: 'Preview' }));
		await user.click(await button('Load preview'));
		expect(await screen.findByText('hello object')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Download' })).toBeInTheDocument();
		expect(await button('Open in Notebook')).toBeEnabled();
	});
});
