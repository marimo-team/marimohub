import { shellQuote } from './shell';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';

// Resolve relative to pinned directory descriptors, including during rename.
const OPEN_PARENT = `import os, sys, stat, signal
def timeout(*_):
    raise TimeoutError()
signal.signal(signal.SIGALRM, timeout)
signal.alarm(600)
path, size = sys.argv[1], int(sys.argv[2])
parts = path.split('/')
if not path.startswith('/') or '..' in parts or not parts[-1]:
    raise ValueError("invalid path")
name = parts[-1]
parent = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
for part in filter(None, parts[:-1]):
    if sys.argv[3] == 'write' and sys.argv[5:6] != ['cancel']:
        try:
            os.mkdir(part, dir_fd=parent)
        except FileExistsError:
            pass
    child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    os.close(parent)
    parent = child
def stamp(s):
    return ':'.join(map(str, (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)))`;

const OPEN_FILE = `${OPEN_PARENT}
fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
info = os.fstat(fd)
if not stat.S_ISREG(info.st_mode) or info.st_size != size:
    raise ValueError("invalid file or size")
def check_source():
    if stamp(info) != stamp(os.fstat(fd)) or stamp(info) != stamp(os.stat(path, follow_symlinks=False)):
        raise ValueError("file changed during capture")`;

const FILE_CHUNKS = `${OPEN_FILE}
def chunks():
    remaining = size
    while remaining:
        data = os.read(fd, min(remaining, 262144))
        if not data:
            raise EOFError()
        yield data
        remaining -= len(data)
    check_source()`;

const READ = `${FILE_CHUNKS}
for data in chunks():
    sys.stdout.buffer.write(data)
sys.stdout.buffer.flush()
check_source()`;

const STAGING = `${OPEN_PARENT}
def destination():
    try:
        current = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return '-'
    if not stat.S_ISREG(current.st_mode):
        raise ValueError()
    return stamp(current)

# Range writes reopen both paths. Carry the original destination in the staging receipt.
original = None if sys.argv[5:6] == ['cancel'] else destination()
def receipt(info):
    return stamp(info) + '/' + original
def check_stage(info, length, expected):
    if not stat.S_ISREG(info.st_mode) or info.st_size != length or info.st_nlink != 1:
        raise ValueError("staged file changed")
    if expected is not None and receipt(info) != expected:
        raise ValueError("staged file changed")
def publish(tmp, expected):
    if not os.path.samestat(os.fstat(parent), os.stat(os.path.dirname(path), follow_symlinks=False)):
        raise ValueError("destination directory changed")
    check_stage(os.stat(tmp, dir_fd=parent, follow_symlinks=False), size, expected)
    if original != destination():
        raise ValueError("destination changed")
    os.replace(tmp, name, src_dir_fd=parent, dst_dir_fd=parent)
def cancel(tmp):
    try:
        os.unlink(tmp, dir_fd=parent)
    except FileNotFoundError:
        pass`;

// A transport EOF alone cannot distinguish a successful read from a late storage error.
const WRITE = `${STAGING}
import secrets
tmp = '.restore-' + secrets.token_hex(16)
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=parent)
try:
    with os.fdopen(fd, 'wb') as output:
        remaining = size
        while remaining:
            data = sys.stdin.buffer.read(min(remaining, 262144))
            if not data:
                raise EOFError()
            output.write(data)
            remaining -= len(data)
        if sys.stdin.buffer.read(2) != b'!':
            raise ValueError("incomplete transfer")
        output.flush()
        staged = os.fstat(fd)
    publish(tmp, receipt(staged))
finally:
    cancel(tmp)`;

function transfer(command: readonly string[], mode: 'read' | 'write', path: string, size: number) {
	const child = spawn(
		command[0],
		[...command.slice(1), '-I', '-c', mode === 'read' ? READ : WRITE, path, String(size), mode],
		{ timeout: 605_000, killSignal: 'SIGKILL' },
	);
	child.stderr.resume();
	const closed = new Promise<void>((resolve, reject) => {
		child.on('error', reject);
		child.on('close', (code) =>
			code === 0 ? resolve() : reject(new Error(`Sandbox file ${mode} failed (exit ${code})`)),
		);
	});
	void closed.catch(() => {});
	return { child, closed };
}

export async function* readBinaryFile(command: readonly string[], path: string, size: number) {
	const { child, closed } = transfer(command, 'read', path, size);
	child.stdin.end();
	try {
		yield* child.stdout;
		await closed;
	} finally {
		child.kill();
		await closed.catch(() => {});
	}
}

export async function writeBinaryFile(
	command: readonly string[],
	path: string,
	chunks: AsyncIterable<Uint8Array>,
	size: number,
) {
	const { child, closed } = transfer(command, 'write', path, size);
	child.stdout.resume();
	async function* input() {
		yield* chunks;
		yield new Uint8Array([33]);
	}
	try {
		await pipeline(input(), child.stdin);
		await closed;
	} finally {
		// EOF lets the receiver remove its staging file on an upstream failure.
		child.stdin.destroy();
		await closed.catch(() => {});
	}
}

// Remote exec APIs return text and accept bounded binary stdin.
const RANGE = `${OPEN_FILE}
import base64
offset, length = map(int, sys.argv[4:6])
os.lseek(fd, offset, os.SEEK_SET)
with os.fdopen(fd, 'rb', closefd=False) as source:
    data = source.read(length)
if len(data) != length:
    raise EOFError()
check_source()
print(sys.argv[6], stamp(info))
sys.stdout.write(base64.b64encode(data).decode('ascii'))`;

const WRITE_RANGE = `${STAGING}
tmp, action, expected = sys.argv[4:7]
if action == 'cancel':
    cancel(tmp)
elif action == 'publish':
    publish(tmp, expected)
    print('published')
else:
    offset = int(action)
    flags = os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_APPEND
    if offset == 0:
        flags |= os.O_CREAT | os.O_EXCL
    fd = os.open(tmp, flags, 0o600, dir_fd=parent)
    with os.fdopen(fd, 'ab') as output:
        check_stage(os.fstat(fd), offset, expected if offset else None)
        length = int(sys.argv[7])
        data = sys.stdin.buffer.read(length + 1)
        if len(data) != length:
            raise EOFError()
        output.write(data)
        output.flush()
        print(receipt(os.fstat(fd)))`;

const RANGE_BYTES = 2 * 1024 * 1024;
const limits = { timeout: 30_000, maxOutputBytes: 4096 };
type Result = Promise<{ success: boolean; stdout: string }>;
type Exec = (command: string, options: typeof limits) => Result;
type ExecInput = (command: string, input: Uint8Array, options: typeof limits) => Result;

export async function* readFileRanges(
	path: string,
	size: number,
	exec: Exec,
	expectedVersion?: string,
) {
	let version = expectedVersion;
	// Even an empty file must be opened and checked for replacement.
	for (let offset = 0; offset === 0 || offset < size; offset += RANGE_BYTES) {
		const requestId = crypto.randomUUID();
		const length = Math.min(RANGE_BYTES, size - offset);
		const encoded = 4 * Math.ceil(length / 3);
		const result = await exec(
			`python3 -I -c ${shellQuote(RANGE)} ${shellQuote(path)} ${size} read ${offset} ${length} ${requestId}`,
			{ ...limits, maxOutputBytes: encoded + 4096 },
		);
		const separator = result.stdout.indexOf('\n');
		const header = result.stdout.slice(0, separator);
		const data = result.stdout.slice(separator + 1);
		if (!result.success || separator <= 0 || data.length !== encoded)
			throw new Error('Incomplete sandbox range');
		// A repeated or misrouted reply can have the right length and even the same file stamp.
		const stamp = header.slice(requestId.length + 1);
		if (!header.startsWith(`${requestId} `) || !/^[0-9:-]+$/.test(stamp))
			throw new Error('Invalid sandbox range');
		if (version !== undefined && version !== stamp) throw new Error('File changed during capture');
		version = stamp;
		const bytes = Buffer.from(data, 'base64');
		// Buffer.from tolerates trailing junk, missing padding and non-canonical bits.
		if (bytes.length !== length || bytes.toString('base64') !== data)
			throw new Error('Invalid sandbox range');
		if (length) yield bytes;
	}
}

export async function writeFileRanges(
	path: string,
	chunks: AsyncIterable<Uint8Array>,
	size: number,
	execInput: ExecInput,
) {
	const command = `python3 -I -c ${shellQuote(WRITE_RANGE)} ${shellQuote(path)} ${size} write .restore-${crypto.randomUUID()}`;
	const buffer = new Uint8Array(RANGE_BYTES);
	// Each remote command reopens the temporary file. Check the previous write's identity and timestamps.
	let version = '-';
	let offset = 0,
		used = 0;
	const send = async () => {
		const result = await execInput(
			`${command} ${offset} ${shellQuote(version)} ${used}`,
			buffer.subarray(0, used),
			limits,
		);
		version = result.stdout.trim();
		if (!result.success || !version) throw new Error('Sandbox range write failed');
		offset += used;
		used = 0;
	};
	try {
		for await (const chunk of chunks) {
			if (offset + used + chunk.length > size) throw new Error('Oversized sandbox file');
			for (let start = 0; start < chunk.length; ) {
				const count = Math.min(chunk.length - start, buffer.length - used);
				buffer.set(chunk.subarray(start, start + count), used);
				start += count;
				used += count;
				if (used === buffer.length) await send();
			}
		}
		if (used || !size) await send();
		if (offset !== size) throw new Error('Incomplete sandbox restore');
		// Kubernetes exec can report success on socket close without a terminal status.
		const result = await execInput(
			`${command} publish ${shellQuote(version)}`,
			new Uint8Array(),
			limits,
		);
		if (!result.success || result.stdout.trim() !== 'published')
			throw new Error('Incomplete sandbox restore');
	} catch (error) {
		await execInput(`${command} cancel -`, new Uint8Array(), limits).catch(() => {});
		throw error;
	}
}

const DIRECT_SOURCE = `import sys
def source_error(*_):
    print('source')
sys.excepthook = source_error
${FILE_CHUNKS}`;

const FINGERPRINT = `${DIRECT_SOURCE}
import hashlib
signal.alarm(35)
digest = hashlib.sha256()
for data in chunks():
    digest.update(data)
print(stamp(info), digest.hexdigest())`;

// Use a single HTTPS connection so redirects and environment proxies never receive a capability.
const CONNECT = `import http.client, json, urllib.parse
sys.excepthook = lambda *_: None
signal.alarm(35)
request = json.load(sys.stdin)
url = urllib.parse.urlsplit(request['url'])
if url.scheme != 'https' or url.username or url.password or url.fragment:
    raise ValueError()
connection = http.client.HTTPSConnection(url.hostname, url.port, timeout=30)
target = url.path + '?' + url.query
headers = request['headers']
def check_status(response):
    if response.status != 200:
        print('HTTP', response.status)
        raise ValueError()`;

const UPLOAD = `${DIRECT_SOURCE}
${CONNECT}
import socket, ssl
def body():
    # http.client iterates inside request(), where socket errors are retryable.
    try:
        yield from chunks()
    except (OSError, EOFError, ValueError):
        source_error()
        sys.exit(1)
if stamp(info) != request['version']:
    source_error()
    sys.exit(1)
try:
    stage = 'connect'
    connection.connect()
    stage = 'body'
    connection.request('PUT', target, body(), headers)
    stage = 'response'
    with connection.getresponse() as response:
        check_status(response)
    stage = None
except OSError as error:
    if isinstance(error, socket.gaierror):
        stage = 'dns'
    elif isinstance(error, ssl.SSLError):
        stage = 'tls'
finally:
    connection.close()
sys.excepthook = source_error
check_source()
if stage:
    print(stage)
    sys.exit(1)
print('uploaded')`;

const DOWNLOAD = `${STAGING}
${CONNECT}
tmp = sys.argv[4]
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=parent)
try:
    with os.fdopen(fd, 'wb') as output:
        connection.request('GET', target, headers=headers)
        with connection.getresponse() as response:
            check_status(response)
            if (response.getheader('Content-Length') != str(size)
                    or response.getheader('Transfer-Encoding') is not None
                    or response.getheader('ETag') != headers['if-match']):
                raise ValueError()
            remaining = size
            while remaining:
                data = response.read(min(remaining, 262144))
                if not data:
                    raise EOFError()
                output.write(data)
                remaining -= len(data)
        output.flush()
        staged = receipt(os.fstat(fd))
    publish(tmp, staged)
finally:
    connection.close()
    cancel(tmp)
print('published')`;

interface SignedRequest {
	url: string;
	headers: Record<string, string>;
}

const helperFailures = ['source', 'dns', 'connect', 'tls', 'body', 'response'] as const;

export class DirectFileError extends Error {
	override readonly name = 'DirectFileError';

	constructor(
		readonly reason:
			| (typeof helperFailures)[number]
			| 'command_start'
			| 'stdin'
			| 'stdin_timeout'
			| 'command'
			| 'http'
			| 'receipt',
		readonly status?: number,
	) {
		super('Sandbox object transfer failed');
	}
}

export function directFiles(execInput: ExecInput) {
	async function run(command: string, request?: SignedRequest & { version?: string }) {
		const input = request ? new TextEncoder().encode(JSON.stringify(request)) : new Uint8Array();
		const result = await execInput(command, input, { ...limits, timeout: 38_000 }).catch(
			(error: unknown) => {
				if (error instanceof DirectFileError) throw error;
				throw new DirectFileError('command');
			},
		);
		const output = result.stdout.trim();
		if (result.success) return output;
		const status = /^HTTP ([1-5][0-9]{2})$/.exec(output)?.[1];
		if (status) throw new DirectFileError('http', Number(status));
		throw new DirectFileError(helperFailures.find((failure) => failure === output) ?? 'command');
	}
	return {
		async fingerprint(path: string, size: number) {
			const output = await run(
				`python3 -I -c ${shellQuote(FINGERPRINT)} ${shellQuote(path)} ${size} read`,
			);
			const match = /^([0-9:-]+) ([0-9a-f]{64})$/.exec(output);
			if (!match) throw new DirectFileError('receipt');
			return { version: match[1], sha256: match[2] };
		},
		async upload(path: string, size: number, version: string, request: SignedRequest) {
			const result = await run(
				`python3 -I -c ${shellQuote(UPLOAD)} ${shellQuote(path)} ${size} read`,
				{ ...request, version },
			);
			if (result !== 'uploaded') throw new DirectFileError('receipt');
		},
		async download(path: string, size: number, request: SignedRequest) {
			const args = `${shellQuote(path)} ${size} write .restore-${crypto.randomUUID()}`;
			try {
				const result = await run(`python3 -I -c ${shellQuote(DOWNLOAD)} ${args}`, request);
				if (result !== 'published') throw new DirectFileError('receipt');
			} catch (error) {
				// If the remote process was killed, its finally block may not have run.
				await execInput(
					`python3 -I -c ${shellQuote(WRITE_RANGE)} ${args} cancel -`,
					new Uint8Array(),
					limits,
				).catch(() => {});
				throw error;
			}
		},
	};
}
