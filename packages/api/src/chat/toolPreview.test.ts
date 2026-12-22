import { describe, expect, it } from 'vitest';
import {
	boundedOutput,
	redactSecrets,
	redactSecretText,
	toolErrorSummary,
	toolPreview,
	toolOutputPreview,
} from './toolPreview';

describe('toolPreview', () => {
	it('redacts credential-like keys by segment and keeps look-alikes', () => {
		const preview = JSON.parse(
			toolPreview({
				access_token: 'abc',
				apiKey: 'k',
				connection_string: 'postgres://x',
				url: 'https://x',
				tokens: 42,
				security: 'high',
				curl: 'yes',
				token_count: 7,
				label: 'Bearer abc.def https://example.com/x',
				private_key: '-----BEGIN',
				accessKeyId: 'AKIA',
				passphrase: 'open sesame',
				note: 'see postgres://user:pw@db.internal/app',
			}),
		) as Record<string, unknown>;
		expect(preview.private_key).toBe('[Redacted or omitted]');
		expect(preview.accessKeyId).toBe('[Redacted or omitted]');
		expect(preview.passphrase).toBe('[Redacted or omitted]');
		expect(preview.note).toBe('see [URL omitted]');
		expect(preview.access_token).toBe('[Redacted or omitted]');
		expect(preview.apiKey).toBe('[Redacted or omitted]');
		expect(preview.connection_string).toBe('[Redacted or omitted]');
		expect(preview.url).toBe('[Redacted or omitted]');
		expect(preview.tokens).toBe(42);
		expect(preview.security).toBe('high');
		expect(preview.curl).toBe('yes');
		expect(preview.token_count).toBe('[Redacted or omitted]');
		expect(preview.label).toBe('Bearer [Redacted] [URL omitted]');
	});

	it('omits payload fields but keeps error codes', () => {
		const preview = JSON.parse(
			toolPreview({ code: 'NOT_FOUND', source: 'print(1)', stdout: 'x', message: 'Missing' }),
		) as Record<string, unknown>;
		expect(preview.code).toBe('NOT_FOUND');
		expect(preview.source).toBe('[Redacted or omitted]');
		expect(preview.stdout).toBe('[Redacted or omitted]');
		expect(preview.message).toBe('Missing');
		const code = JSON.parse(toolPreview({ code: 'import os', command: 'ls -la' })) as Record<
			string,
			unknown
		>;
		expect(code.code).toBe('[Redacted or omitted]');
		expect(code.command).toBe('[Redacted or omitted]');
	});

	it('bounds depth, width, and length', () => {
		const deep = { a: { b: { c: { d: { e: { f: { g: 'too deep' } } } } } } };
		expect(toolPreview(deep)).toContain('[Omitted]');
		const wide = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, i]));
		expect(Object.keys(JSON.parse(toolPreview(wide)) as object)).toHaveLength(20);
		const many = Object.fromEntries(
			Array.from({ length: 10 }, (_, i) => [`t${i}`, 'x'.repeat(400)]),
		);
		const capped = toolPreview(many);
		expect(capped).toHaveLength(2000);
		expect(capped.endsWith('…')).toBe(true);
		expect(toolPreview('y'.repeat(5000))).toMatch(/…"$/);
	});

	it('names the Python exception behind a failed execution', () => {
		const preview = JSON.parse(
			toolPreview({ success: false, stderr: 'Traceback\nValueError: bad\n' }),
		) as Record<string, unknown>;
		expect(preview.error_type).toBe('ValueError');
	});

	it('masks inline credentials in free text and keeps links for the model', () => {
		const text =
			'Basic dXNlcjpwYXNz then token=abc123 and api_key: "k-9" at postgres://bob:hunter2@db.internal/app; token_count=7';
		const secrets = redactSecrets({
			note: text,
			password: 'p',
			nested: [{ accessKeyId: 'AKIA', href: 'https://hub.example.com/x' }],
		}) as Record<string, unknown>;
		expect(secrets.password).toBe('[Redacted]');
		expect(secrets.nested).toEqual([
			{ accessKeyId: '[Redacted]', href: 'https://hub.example.com/x' },
		]);
		expect(secrets.note).toBe(
			'Basic [Redacted] then token=[Redacted] and api_key=[Redacted] at postgres://[Redacted]@db.internal/app; token_count=7',
		);
		expect(toolErrorSummary(text)).toContain('[URL omitted]');
		expect(toolErrorSummary(text)).not.toContain('hunter2');
	});

	it('masks quoted assignments and case-insensitive authentication schemes in diagnostics', () => {
		expect(
			redactSecrets(String.raw`password="two words" token='one\' two' and bEaReR abc.def`),
		).toBe('password=[Redacted] token=[Redacted] and bEaReR [Redacted]');
	});

	it('masks prefixed environment assignments and private keys, including an unfinished block', () => {
		expect(
			redactSecrets(
				'GITHUB_CLIENT_SECRET=fixture_only DATABASE_PASSWORD=fixture_only TOKEN_COUNT=7',
			),
		).toBe('GITHUB_CLIENT_SECRET=[Redacted] DATABASE_PASSWORD=[Redacted] TOKEN_COUNT=7');
		const source = [
			'-----BEGIN PRIVATE KEY-----',
			'fixture_only',
			'-----END PRIVATE KEY-----',
			'public text',
			'-----BEGIN OPENSSH PRIVATE KEY-----',
			'fixture_only',
		].join('\n');
		expect(redactSecrets(source)).toBe('[Redacted]\npublic text\n[Redacted]');
	});

	it.each(['|-', '|+', '>+', '>-', '|2-', '>+2', '>', '|', '!!str |-', '&secret >-'])(
		'masks YAML credential blocks with %s without swallowing neighboring settings',
		(indicator) => {
			const text = [
				`  - "api key": ${indicator} # folded`,
				'      LemonPoppy!',
				'',
				'      MorePrivate!',
				`    public: ${indicator}`,
				'      public value',
				`  database_password: ${indicator}`,
				'    ThirdPrivate!',
			].join('\r\n');
			const result = redactSecrets(text);
			expect(result).not.toMatch(/LemonPoppy|MorePrivate|ThirdPrivate/);
			expect(result).toContain('public value');
			expect(result).toContain('[Redacted]');
		},
	);

	it.each([
		'password:\n  |-\n    LemonPoppy!',
		'password: # from vault\r\n\r\n  >+\r\n    LemonPoppy!',
		'credentials:\n  nested:\n    password: \n      LemonPoppy!',
		'password: !!str\n  LemonPoppy!',
		'password: plain\n  LemonPoppy!',
	])('omits indented credential data regardless of scalar style (%#)', (block) => {
		const redacted = redactSecretText(`${block}\npublic: keep`);
		expect(redacted).not.toContain('LemonPoppy!');
		expect(redacted).toContain('[Redacted]');
		expect(redacted).toContain('public: keep');
	});

	it('masks OAuth credentials in URLs and diagnostic assignments', () => {
		expect(redactSecrets('https://hub.example/?access_token=a&limit=2')).toBe(
			'https://hub.example/?access_token=[Redacted]&limit=2',
		);
		expect(toolErrorSummary('clientSecret="a b" refresh_token=c id_token=d')).toBe(
			'clientSecret=[Redacted] refresh_token=[Redacted] id_token=[Redacted]',
		);
	});

	it('masks quoted Python credentials including escapes and spaces', () => {
		expect(redactSecrets(String.raw`{'token': 'one\' two', 'info': 'kept'}`)).toBe(
			"{'token': '[Redacted]', 'info': 'kept'}",
		);
	});

	it('summarizes errors briefly and safely', () => {
		expect(toolErrorSummary({ code: 'FORBIDDEN', message: 'No https://secret.example/x' })).toBe(
			'FORBIDDEN: No [URL omitted]',
		);
		expect(toolErrorSummary('Bearer abc')).toBe('Bearer [Redacted]');
		expect(toolErrorSummary('TOOL_FAILED: The tool failed.\nTraceback: private source')).toBe(
			'TOOL_FAILED: The tool failed.',
		);
		expect(toolErrorSummary({ nope: 1 })).toBeUndefined();
		expect(toolErrorSummary({ message: 'x'.repeat(500) })?.length).toBe(160);
	});

	it('caps what the model receives and lists the trimmed paths', () => {
		const output = boundedOutput({
			long: 'x'.repeat(13_000),
			many: Array.from({ length: 120 }, (_, i) => i),
		});
		expect(String(output.long)).toContain('[Remaining content omitted]');
		expect(output.many).toHaveLength(100);
		expect(output.truncated_paths).toEqual(['$.long', '$.many']);
		const wide = boundedOutput({
			rows: Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`k${i}`, i])),
		});
		expect(Object.keys(wide.rows as object)).toHaveLength(100);
		expect(wide.truncated_paths).toEqual(['$.rows']);
	});

	it('drops the cursor when the budget cuts a page and keeps other top-level values', () => {
		const items = Array.from({ length: 100 }, (_, i) => ({
			name: `item-${i}`,
			doc: 'x'.repeat(500),
		}));
		const output = boundedOutput({
			items,
			next_cursor: 'opaque-cursor',
			total: 250,
			truncated: false,
		});
		const kept = output.items as unknown[];
		expect(kept.length).toBeGreaterThan(0);
		expect(kept.length).toBeLessThan(100);
		expect(kept).toEqual(items.slice(0, kept.length));
		expect(output).not.toHaveProperty('next_cursor');
		expect(output).toMatchObject({ total: 250, truncated: false, truncated_paths: ['$.items'] });
	});

	it('drops the cursor when an external MCP page exceeds the item count limit', () => {
		const items = Array.from({ length: 101 }, (_, i) => `table-${i}`);
		const output = boundedOutput({ items, next_cursor: 'after-table-100' });
		expect(output.items).toEqual(items.slice(0, 100));
		expect(output.truncated_paths).toEqual(['$.items']);
		expect(output).not.toHaveProperty('next_cursor');
	});

	it('never truncates a long cursor', () => {
		const output = boundedOutput({ items: [1, 2], next_cursor: 'c'.repeat(30_000) });
		expect(output).toEqual({ items: [1, 2], next_cursor: 'c'.repeat(30_000) });
	});
});

it('preserves bounded tables while redacting credential columns and nested cells', () => {
	const output = JSON.parse(
		toolOutputPreview({
			columns: ['id', 'access_token', 'nested'],
			rows: [[1, 'private-token', { secret: 'hidden' }]],
		}),
	);
	expect(output).toMatchObject({ rows: [[1, '[Redacted]', '[Omitted]']] });
	const capped = toolOutputPreview({
		columns: ['value'],
		rows: Array.from({ length: 100 }, () => ['x'.repeat(200)]),
	});
	expect(capped.length).toBeLessThanOrEqual(2000);
	expect(JSON.parse(capped)).toMatchObject({ truncated: true });
});

it.each([
	{ columns: ['value'], rows: [['x'.repeat(201)]] },
	{ columns: ['x'.repeat(101)], rows: [[1]] },
	{ columns: ['value'], rows: [[{ nested: true }]] },
	{ columns: ['a', 'b'], rows: [[1]] },
	{ columns: ['a'], rows: [[1, 2]] },
])('marks altered table structure or content as partial: %j', (data) => {
	expect(JSON.parse(toolOutputPreview(data))).toMatchObject({ truncated: true });
});

it('redacts secret-like columns regardless of casing and preserves harmless scalar values', () => {
	const output = toolOutputPreview({
		columns: ['apiKey', 'access_token', 'Password', 'tokens', 'zero', 'false'],
		rows: [['private-a', 'private-b', 'private-c', 42, 0, false]],
	});
	expect(JSON.parse(output)).toMatchObject({
		rows: [['[Redacted]', '[Redacted]', '[Redacted]', 42, 0, false]],
	});
	expect(output).not.toContain('private-');
});

it('preserves earlier rows when the model output budget replaces later rows', () => {
	const bounded = boundedOutput({
		columns: ['id', 'description'],
		rows: [
			[1, 'Keep this row'],
			[2, 'x'.repeat(12000)],
			[3, 'y'.repeat(12000)],
			[4, 'Omitted row'],
		],
	});
	expect(bounded.rows).toContain('[Content omitted]');
	expect(JSON.parse(toolOutputPreview(bounded))).toMatchObject({
		columns: ['id', 'description'],
		rows: [
			[1, 'Keep this row'],
			[2, expect.any(String)],
			[3, expect.any(String)],
		],
		truncated: true,
	});
});

it('renders an empty partial table when all rows are omitted', () => {
	expect(JSON.parse(toolOutputPreview({ columns: ['id'], rows: ['[Content omitted]'] }))).toEqual({
		columns: ['id'],
		rows: [],
		truncated: true,
	});
});
