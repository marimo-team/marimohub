import { execFileSync, exec } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { renameSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { directFiles, readFileRanges } from './fileStream';

let root: string;
let path: string;
let url: string;
let server: ReturnType<typeof createServer>;
const bytes = Buffer.alloc(1024 * 1024 + 3, 42);
let received: Buffer | undefined;
const headers = { 'if-match': '"one"' };
const files = directFiles(async (command, input) => {
	expect(command).not.toContain('private-token');
	return new Promise((resolve) => {
		// Some system Python builds ignore SSL_CERT_FILE.
		const withCA = command.replace(
			"python3 -I -c '",
			'python3 -I -c \'import ssl,os; ssl._create_default_https_context = lambda: ssl.create_default_context(cafile=os.environ["TEST_CA"]); ',
		);
		const child = exec(
			withCA,
			{
				env: { ...process.env, TEST_CA: join(root, 'cert.pem') },
			},
			(error, stdout, stderr) => {
				expect(stderr).not.toContain('private-token');
				resolve({ success: !error, stdout });
			},
		);
		child.stdin!.end(input);
	});
});

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'direct-files-')));
	path = join(root, "δ's file");
	execFileSync(
		'openssl',
		[
			'req',
			'-x509',
			'-newkey',
			'rsa:2048',
			'-nodes',
			'-days',
			'1',
			'-subj',
			'/CN=localhost',
			'-addext',
			'subjectAltName=IP:127.0.0.1',
			'-keyout',
			'key.pem',
			'-out',
			'cert.pem',
		],
		{ cwd: root, stdio: 'ignore' },
	);
	server = createServer(
		{
			cert: await readFile(join(root, 'cert.pem')),
			key: await readFile(join(root, 'key.pem')),
		},
		(req, res) => {
			const endpoint = req.url?.split('?')[0];
			if (req.method === 'PUT') {
				const chunks: Buffer[] = [];
				req.on('data', (chunk: Buffer) => chunks.push(chunk));
				req.on('end', () => {
					if (endpoint === '/edit' || endpoint === '/edit-disconnect') writeFileSync(path, 'two');
					if (endpoint === '/disconnect' || endpoint === '/edit-disconnect')
						return req.socket.destroy();
					if (endpoint === '/reject') return res.writeHead(403).end('private-token');
					received = Buffer.concat(chunks);
					res.end();
				});
				return;
			}
			if (endpoint === '/swap-parent') {
				renameSync(join(root, 'target'), join(root, 'moved'));
				mkdirSync(join(root, 'target'));
				writeFileSync(join(root, 'target/data'), 'replacement');
			}
			if (endpoint === '/expired') res.writeHead(403).end();
			else if (endpoint === '/redirect') res.writeHead(302, { Location: url }).end();
			else
				res
					.writeHead(200, {
						ETag: endpoint === '/stale' ? '"two"' : headers['if-match'],
						'Content-Length': bytes.length,
						Connection: 'close',
					})
					.end(endpoint === '/partial' ? bytes.subarray(1) : bytes);
		},
	);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Missing address');
	url = `https://127.0.0.1:${address.port}/data?private-token`;
});
afterAll(async () => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await rm(root, { recursive: true, force: true });
});

it('round trips the exact bytes through private stdin and HTTPS', async () => {
	await files.download(path, bytes.length, { url, headers });
	expect((await readFile(path)).equals(bytes)).toBe(true);
	const { version, sha256 } = await files.fingerprint(path, bytes.length);
	expect(sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
	await files.upload(path, bytes.length, version, {
		url,
		headers: { 'content-length': String(bytes.length) },
	});
	expect(received?.equals(bytes)).toBe(true);
});

it('returns only the HTTPS status when a signed request is rejected', async () => {
	await expect(
		files.download(path, bytes.length, { url: url.replace('/data', '/expired'), headers }),
	).rejects.toMatchObject({ status: 403, message: 'Sandbox object transfer failed' });
});

it.each(['expired', 'partial', 'stale', 'redirect'])(
	'keeps the prior destination and removes staging on %s',
	async (failure) => {
		await writeFile(path, 'old');
		await expect(
			files.download(path, bytes.length, { url: url.replace('/data', `/${failure}`), headers }),
		).rejects.toThrow('Sandbox object transfer failed');
		expect(await readFile(path, 'utf8')).toBe('old');
		expect((await readdir(root)).filter((name) => name.startsWith('.restore-'))).toEqual([]);
	},
);

it.each([
	['disconnect', 'response', undefined],
	['reject', 'http', 403],
	['edit', 'source', undefined],
	['edit-disconnect', 'source', undefined],
] as const)(
	'classifies a PUT failure at %s without leaking the capability',
	async (endpoint, reason, status) => {
		await writeFile(path, 'one');
		const { version } = await files.fingerprint(path, 3);
		const upload = files.upload(path, 3, version, {
			url: url.replace('/data', `/${endpoint}`),
			headers: { 'content-length': '3' },
		});
		await expect(upload).rejects.toMatchObject({
			reason,
			status,
			message: 'Sandbox object transfer failed',
		});
	},
);

it.each([
	[true, 'uploaded private-token', 'receipt'],
	[false, 'body private-token', 'command'],
] as const)(
	'rejects unrecognized output on command success=%s',
	async (success, stdout, reason) => {
		const invalid = directFiles(async () => ({ success, stdout, stderr: 'private-token' }));
		await expect(invalid.upload(path, 3, 'v', { url, headers })).rejects.toMatchObject({
			reason,
			message: 'Sandbox object transfer failed',
		});
	},
);

it('pins the first controller range to the fingerprint even for identical replacement bytes', async () => {
	await writeFile(path, 'one');
	const { version } = await files.fingerprint(path, 3);
	await rm(path);
	await writeFile(path, 'one');
	const stream = readFileRanges(
		path,
		3,
		async (cmd) => ({
			success: true,
			stdout: execFileSync('sh', ['-c', cmd], { encoding: 'utf8' }),
		}),
		version,
	);
	await expect(stream.next()).rejects.toThrow('File changed during capture');
});

it('rejects replacement between fingerprinting and upload', async () => {
	await writeFile(path, 'one');
	const { version } = await files.fingerprint(path, 3);
	await rm(path);
	await writeFile(path, 'two');
	received = undefined;
	await expect(
		files.upload(path, 3, version, { url, headers: { 'content-length': '3' } }),
	).rejects.toMatchObject({ reason: 'source' });
	expect(received).toBeUndefined();
});

it.each(['leaf', 'parent', 'traversal'])(
	'rejects unsafe paths in both directions (%s)',
	async (kind) => {
		const link = join(root, kind);
		await writeFile(path, 'one');
		await symlink(kind === 'leaf' ? path : root, link);
		const unsafe =
			kind === 'leaf' ? link : kind === 'parent' ? join(link, "δ's file") : `${link}/../δ's file`;
		await expect(files.fingerprint(unsafe, 3)).rejects.toThrow();
		await expect(files.download(unsafe, bytes.length, { url, headers })).rejects.toThrow();
		expect(await readFile(path, 'utf8')).toBe('one');
	},
);

it('rejects a destination directory moved during download and cleans its staging file', async () => {
	const dest = join(root, 'target/data');
	await expect(
		files.download(dest, bytes.length, { url: url.replace('/data', '/swap-parent'), headers }),
	).rejects.toThrow();
	expect(await readFile(dest, 'utf8')).toBe('replacement');
	expect(await readdir(join(root, 'moved'))).toEqual([]);
});
