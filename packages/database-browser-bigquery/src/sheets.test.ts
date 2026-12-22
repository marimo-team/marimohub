import { beforeAll, expect, it, vi } from 'vitest';
import { exportPKCS8, generateKeyPair, jwtVerify } from 'jose';
import { ResourceExhaustedError } from '@marimo-hub/core/errors';
import type { GoogleSheetsConnectionCapability } from '@marimo-hub/core/ports/database-browser';
import type { IntegrationProbe } from '@marimo-hub/core/ports/integrations';
import { browseContract } from '@marimo-hub/core/testing/browse-contract';
import { GoogleSheetsBrowser } from './sheets';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const sheetUrl = 'https://sheets.googleapis.com/v4/spreadsheets/demo_123';
const title = "Q1's ! Sales & costs";
const source: GoogleSheetsConnectionCapability = {
	provider: 'google_sheets',
	spreadsheet_id: 'demo_123',
	credentials_json: '',
};
let publicKey: CryptoKey;
beforeAll(async () => {
	const keys = await generateKeyPair('RS256', { extractable: true });
	publicKey = keys.publicKey;
	source.credentials_json = JSON.stringify({
		type: 'service_account',
		client_email: 'reader@example.com',
		private_key: await exportPKCS8(keys.privateKey),
		token_uri: tokenUrl,
	});
});

const tabs = {
	sheets: [title, 'July'].map((name) => ({ properties: { title: name, sheetType: 'GRID' } })),
};
const values = [['Amount', '', 'Amount'], ['$1,100.00', '', '12%', '001'], [], ['=1+2', '1/2/25']];
const sample = {
	columns: ['Amount', '', 'Amount', ''],
	rows: [
		['$1,100.00', '', '12%', '001'],
		['', '', '', ''],
		['=1+2', '1/2/25', '', ''],
	],
};
function world(body?: unknown, status = 200) {
	const fetch = vi.fn<IntegrationProbe['fetch']>(async (url) => {
		if (url === tokenUrl)
			return {
				ok: true,
				status: 200,
				json: async () => ({ access_token: 'secret-token', expires_in: 3600 }),
			};
		return {
			ok: status === 200,
			status,
			json: async () =>
				body ?? (url.includes('/values:batchGet') ? { valueRanges: [{ values }] } : tabs),
		};
	});
	const probe = { fetch, connect: vi.fn() };
	return { probe, fetch, browser: new GoogleSheetsBrowser({ probe, mode: 'full' }) };
}

browseContract('Google Sheets fixtures', () => {
	const { probe, browser } = world();
	return {
		config: source,
		probe,
		browse: {
			available: () => ({ ok: true }),
			snippet: () => '',
			listNamespaces: (config, _probe, request) => browser.listNamespaces(config, request),
			listTables: (config, _probe, namespace, request) =>
				browser.listTables(config, namespace, request),
			getTableSchema: (config, _probe, namespace, table, request) =>
				browser.getTableSchema(config, namespace, table, request),
			previewRows: (config, _probe, namespace, table, request) =>
				browser.previewRows(config, namespace, table, request),
		},
		setup: async () => ({
			hierarchy: 'flat',
			root: 'tabs',
			children: [],
			grandchild: '',
			table: title,
			expectedColumns: [],
			expectedPreview: sample,
		}),
		pageLimit: 1,
	};
});

it('requests only readonly Sheets scope and checks the configured ID without listing Drive or reading cells', async () => {
	const { browser, fetch } = world({ spreadsheetId: source.spreadsheet_id });
	expect(await browser.testConnection(source)).toMatchObject({ ok: true });
	expect(fetch.mock.calls.map(([url]) => url)).toEqual([
		tokenUrl,
		`${sheetUrl}?fields=spreadsheetId`,
	]);
	const assertion = new URLSearchParams(fetch.mock.calls[0][1]?.body).get('assertion')!;
	const { payload } = await jwtVerify(assertion, publicKey, { audience: tokenUrl });
	expect(payload.scope).toBe('https://www.googleapis.com/auth/spreadsheets.readonly');
	expect(fetch.mock.calls[1][1]?.headers?.Authorization).toBe('Bearer secret-token');
	expect((await world({ spreadsheetId: 'other' }).browser.testConnection(source)).ok).toBe(false);
});

it.each([403, 404])(
	'explains a missing share (%i) without forwarding provider errors',
	async (status) => {
		const { browser } = world({ error: 'secret-token' }, status);
		const result = await browser.testConnection(source);
		expect(result).toMatchObject({ ok: false, details: expect.stringContaining('Viewer') });
		expect(JSON.stringify(result)).not.toContain('secret-token');
	},
);

it('rejects personal credentials and arbitrary token or spreadsheet endpoints before I/O', async () => {
	const { browser, fetch } = world();
	for (const invalid of [
		{ ...source, credentials_json: '{"type":"authorized_user","refresh_token":"secret"}' },
		{
			...source,
			credentials_json: source.credentials_json.replace(tokenUrl, 'https://example.com'),
		},
		{ ...source, spreadsheet_id: '../other' },
	]) {
		const result = await browser.testConnection(invalid);
		expect(result.ok).toBe(false);
		expect(JSON.stringify(result)).not.toMatch(/secret|PRIVATE KEY|example.com/);
	}
	expect(fetch).not.toHaveBeenCalled();
});

it('quotes a tab by name regardless of position and fetches only the requested formatted range', async () => {
	const { browser, fetch } = world();
	expect(await browser.previewRows(source, ['tabs'], title, { limit: 3 })).toEqual(sample);
	const [url, init] = fetch.mock.calls[1];
	expect(init?.method ?? 'GET').toBe('GET');
	expect(url.split('?')[0]).toBe(`${sheetUrl}/values:batchGet`);
	expect(Object.fromEntries(new URL(url).searchParams)).toEqual({
		ranges: "'Q1''s ! Sales & costs'!A1:Z4",
		valueRenderOption: 'FORMATTED_VALUE',
		majorDimension: 'ROWS',
	});
});

it('reports stale tabs at metadata lookup and on a rename between selection and preview', async () => {
	await expect(world().browser.getTableSchema(source, ['tabs'], 'Gone')).rejects.toThrow('Refresh');
	await expect(
		world('secret-token', 400).browser.previewRows(source, ['tabs'], title, { limit: 1 }),
	).rejects.toThrow('Refresh');
});

it('redacts token endpoint and local probe quota errors', async () => {
	const { browser, fetch } = world();
	fetch.mockRejectedValueOnce(new ResourceExhaustedError('private assertion'));
	fetch.mockResolvedValueOnce({ ok: false, status: 429, json: async () => 'private assertion' });
	for (let attempt = 0; attempt < 2; attempt++) {
		await expect(browser.testConnection(source)).resolves.toMatchObject({
			ok: false,
			details: 'Too many integration requests. Try again later.',
		});
	}
});

it('maps provider quotas and sanitizes network failures', async () => {
	const { browser, fetch } = world('private', 429);
	await expect(browser.listTables(source, ['tabs'], { limit: 1 })).rejects.toMatchObject({
		status: 429,
		message: expect.stringContaining('quota'),
	});
	fetch.mockRejectedValueOnce(new Error('secret-token'));
	await expect(browser.listTables(source, ['tabs'], { limit: 1 })).rejects.toThrow(
		/^Google Sheets request failed\.$/,
	);
});

it('rejects large ranges before I/O and never reads cells in metadata mode', async () => {
	const { browser, probe, fetch } = world();
	for (const limit of [0, 1.5, 101])
		await expect(browser.previewRows(source, ['tabs'], title, { limit })).rejects.toThrow('limit');
	const restricted = new GoogleSheetsBrowser({ probe, mode: 'metadata' });
	await expect(restricted.previewRows(source, ['tabs'], title, { limit: 1 })).rejects.toThrow(
		'full',
	);
	expect(fetch).not.toHaveBeenCalled();
	await restricted.getTableSchema(source, ['tabs'], title);
	expect(new URL(fetch.mock.calls[1][0]).searchParams.get('fields')).toBe(
		'sheets(properties(title,sheetType))',
	);
});

it('bounds provider rows, columns and serialized preview bytes', async () => {
	for (const oversized of [[Array(27).fill('x')], [[], [], []]]) {
		await expect(
			world({ valueRanges: [{ values: oversized }] }).browser.previewRows(source, ['tabs'], title, {
				limit: 1,
			}),
		).rejects.toThrow('oversized');
	}
	const browser = new GoogleSheetsBrowser({
		probe: world().probe,
		mode: 'full',
		previewMaxBytes: 30,
	});
	await expect(browser.previewRows(source, ['tabs'], title, { limit: 3 })).rejects.toThrow(
		'byte limit',
	);
});

it('keeps the selected title after a reorder and excludes non-grid tabs', async () => {
	const { browser, fetch } = world();
	const first = await browser.listTables(source, ['tabs'], { limit: 1 });
	expect(first.items).toEqual([title]);
	fetch.mockResolvedValueOnce({
		ok: true,
		status: 200,
		json: async () => ({
			sheets: [
				{ properties: { title: 'Chart', sheetType: 'OBJECT' } },
				...tabs.sheets.toReversed(),
			],
		}),
	});
	const moved = await browser.listTables(source, ['tabs'], { limit: 5 });
	expect(moved.items).toEqual(['July', title]);
	expect(await browser.previewRows(source, ['tabs'], first.items[0], { limit: 3 })).toEqual(sample);
});

it('returns empty and header-only ranges without inventing data rows', async () => {
	for (const columns of [[], ['', 'Cost', 'Cost']]) {
		const { browser } = world({ valueRanges: [columns.length > 0 ? { values: [columns] } : {}] });
		expect(await browser.previewRows(source, ['tabs'], title, { limit: 10 })).toEqual({
			columns,
			rows: [],
		});
	}
});

it('cancels before sending credentials and stops stalled requests at the deadline', async () => {
	const { probe, fetch } = world();
	const browser = new GoogleSheetsBrowser({ probe, mode: 'full', metadataTimeoutMs: 25 });
	await expect(
		browser.listTables(source, ['tabs'], { limit: 10, signal: AbortSignal.abort() }),
	).rejects.toThrow('canceled');
	expect(fetch).not.toHaveBeenCalled();
	fetch.mockImplementationOnce(() => new Promise(() => {}));
	await expect(browser.listTables(source, ['tabs'], { limit: 10 })).rejects.toThrow('timed out');
});

it('rechecks sharing on every sample and discards a rejected token', async () => {
	const { browser, fetch } = world();
	await browser.previewRows(source, ['tabs'], title, { limit: 3 });
	for (const status of [403, 404, 401]) {
		const json = vi.fn(async () => ({ error: 'secret-token' }));
		fetch.mockResolvedValueOnce({ status, ok: false, json });
		await expect(browser.previewRows(source, ['tabs'], title, { limit: 3 })).rejects.toMatchObject({
			status: 403,
			message: expect.not.stringContaining('secret-token'),
		});
		expect(json).not.toHaveBeenCalled();
	}
	await browser.listTables(source, ['tabs'], { limit: 1 });
	expect(fetch.mock.calls.filter(([url]) => url === tokenUrl)).toHaveLength(2);
});

it('accepts the maximum dimensions and rejects the next byte even with multibyte text', async () => {
	const row = Array<string>(26).fill('€');
	const rows = Array<string[]>(100).fill(row);
	const bytes = new TextEncoder().encode(JSON.stringify({ columns: row, rows })).byteLength;
	const { probe, fetch } = world({ valueRanges: [{ values: [row, ...rows] }] });
	const read = (previewMaxBytes: number) =>
		new GoogleSheetsBrowser({ probe, mode: 'full', previewMaxBytes }).previewRows(
			source,
			['tabs'],
			title,
			{ limit: 100 },
		);
	expect((await read(bytes)).rows).toHaveLength(100);
	expect(new URL(fetch.mock.calls[1][0]).searchParams.get('ranges')).toMatch(/!A1:Z101$/);
	await expect(read(bytes - 1)).rejects.toThrow('byte limit');
});
