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
    if sys.argv[3] == 'write':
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
    raise ValueError("invalid file or size")`;
const READ = `${OPEN_FILE}
remaining = size
while remaining:
    data = os.read(fd, min(remaining, 262144))
    if not data:
        raise EOFError()
    sys.stdout.buffer.write(data)
    remaining -= len(data)
sys.stdout.buffer.flush()
if stamp(info) != stamp(os.fstat(fd)) or stamp(info) != stamp(os.stat(path, follow_symlinks=False)):
    raise ValueError("file changed during capture")`;

// A transport EOF alone cannot distinguish a successful read from a late storage error.
const WRITE = `${OPEN_PARENT}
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
    current = os.stat(tmp, dir_fd=parent, follow_symlinks=False)
    if stamp(current) != stamp(staged) or current.st_size != size or current.st_nlink != 1:
        raise ValueError("staged file changed")
    os.replace(tmp, name, src_dir_fd=parent, dst_dir_fd=parent)
finally:
    try:
        os.unlink(tmp, dir_fd=parent)
    except FileNotFoundError:
        pass`;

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
if len(data) != length or stamp(info) != stamp(os.fstat(fd)) or stamp(info) != stamp(os.stat(path, follow_symlinks=False)):
    raise ValueError("file changed during capture")
print(stamp(info))
sys.stdout.write(base64.b64encode(data).decode('ascii'))`;

const STAGE = `${OPEN_PARENT}
tmp, action, expected = sys.argv[4:7]
if action == 'cancel':
    try:
        os.unlink(tmp, dir_fd=parent)
    except FileNotFoundError:
        pass
elif action == 'publish':
    info = os.stat(tmp, dir_fd=parent, follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode) or info.st_size != size or info.st_nlink != 1 or stamp(info) != expected:
        raise ValueError("incomplete transfer")
    os.replace(tmp, name, src_dir_fd=parent, dst_dir_fd=parent)
else:
    offset = int(action)
    flags = os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_APPEND
    if offset == 0:
        flags |= os.O_CREAT | os.O_EXCL
    fd = os.open(tmp, flags, 0o600, dir_fd=parent)
    with os.fdopen(fd, 'ab') as output:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size != offset or info.st_nlink != 1:
            raise ValueError("staged file changed")
        if offset and stamp(info) != expected:
            raise ValueError("staged file changed")
        data = sys.stdin.buffer.read(int(sys.argv[7])+1)
        if len(data) != int(sys.argv[7]):
            raise EOFError()
        output.write(data)
        output.flush()
        print(stamp(os.fstat(fd)))`;

const RANGE_BYTES = 2 * 1024 * 1024;
const limits = { timeout: 30_000, maxOutputBytes: 4096 };
type Result = Promise<{ success: boolean; stdout: string }>;
type Exec = (command: string, options: typeof limits) => Result;
type ExecInput = (command: string, input: Uint8Array, options: typeof limits) => Result;

export async function* readFileRanges(path: string, size: number, exec: Exec) {
	let version: string | undefined;
	for (let offset = 0; offset < size; offset += RANGE_BYTES) {
		const length = Math.min(RANGE_BYTES, size - offset);
		const encoded = 4 * Math.ceil(length / 3);
		const result = await exec(
			`python3 -I -c ${shellQuote(RANGE)} ${shellQuote(path)} ${size} read ${offset} ${length}`,
			{ ...limits, maxOutputBytes: encoded + 4096 },
		);
		const [stamp, data] = result.stdout.split('\n');
		if (!result.success || !stamp || data?.length !== encoded)
			throw new Error('Incomplete sandbox range');
		if (version !== undefined && version !== stamp) throw new Error('File changed during capture');
		version = stamp;
		const bytes = Buffer.from(data, 'base64');
		if (bytes.length !== length) throw new Error('Invalid sandbox range');
		yield bytes;
	}
}

export async function writeFileRanges(
	path: string,
	chunks: AsyncIterable<Uint8Array>,
	size: number,
	execInput: ExecInput,
) {
	const command = `python3 -I -c ${shellQuote(STAGE)} ${shellQuote(path)} ${size} write .restore-${crypto.randomUUID()}`;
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
		if (
			offset !== size ||
			!(await execInput(`${command} publish ${shellQuote(version)}`, new Uint8Array(), limits))
				.success
		)
			throw new Error('Incomplete sandbox restore');
	} catch (error) {
		await execInput(`${command} cancel -`, new Uint8Array(), limits).catch(() => {});
		throw error;
	}
}
