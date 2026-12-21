import { MAX_SUPPORT_PATH, SUPPORT_PATH, RESERVED_SUPPORT_PART } from '../integrations/skillBundle';
import { AGENT_HOME_FILES_MANIFEST } from '../integrations/agentContext';

// Directory handles and atomic replacement prevent a concurrent symlink swap from redirecting writes.
export const INSTALL_AGENT_CONTEXT = String.raw`# marimohub-agent-context-install
import base64, errno, json, os, re, secrets, stat, sys

MANIFEST = ${JSON.stringify(AGENT_HOME_FILES_MANIFEST)}
MISSING = object()

class Invalid(Exception):
    pass

def absolute(value, reason):
    if (not isinstance(value, str) or not value.startswith('/') or
        len(value.encode('utf-8')) >= 4096 or '\\' in value or
        any(ord(c) < 32 or ord(c) == 127 for c in value) or
        (value != '/' and any(p in ('', '.', '..') for p in value.split('/')[1:]))):
        raise Invalid(reason)
    return value

def support_path(value):
    if value in ('.claude/CLAUDE.md', '.claude/settings.json'):
        return
    match = re.fullmatch(r'\.(?:agents|claude)/skills/([a-z0-9-]{1,64})/(.+)', value)
    if not match or match[1] == 'marimo-pair':
        raise Invalid('unsafe_path')
    path = match[2]
    if path == 'SKILL.md':
        return
    if (len(path) > ${MAX_SUPPORT_PATH} or path.startswith('scripts/') or
        not re.fullmatch(r'${SUPPORT_PATH.source}', path) or
        any(part.endswith('.') or re.match(r'${RESERVED_SUPPORT_PART.source}', part, re.I)
            for part in path.split('/'))):
        raise Invalid('unsafe_path')
    return path

def read_json(parent, name):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    except FileNotFoundError:
        return MISSING
    with os.fdopen(fd, 'r', encoding='utf-8') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise Invalid('unsafe_path')
        return json.load(stream)

def install(payload):
    root = os.path.realpath(payload['root'])
    workspace = absolute(payload['workdir'], 'unsafe_path')
    workspace_real = os.path.realpath(os.path.join(root, workspace.lstrip('/')))
    if os.path.commonpath((root, workspace_real)) != root:
        raise Invalid('unsafe_path')
    files = payload['files']
    home = payload.get('home', os.environ.get('HOME') or '/home/appuser')
    if files:
        if workspace == '/':
            raise Invalid('root_workspace')
        if isinstance(home, str) and home != '/' and home.endswith('/'):
            home = home[:-1]
        absolute(home, 'invalid_home')

    def outside(path):
        physical = os.path.join(root, path.lstrip('/'))
        if os.path.commonpath((workspace_real, physical)) == workspace_real:
            raise Invalid('unsafe_path')

    def target(home, relative):
        if not isinstance(relative, str):
            raise Invalid('unsafe_path')
        support = support_path(relative)
        path = home.rstrip('/') + '/' + relative
        outside(path)
        return path, support

    def support_parents(path, support):
        # Only directories below references/ or assets/ can become files.
        for _ in range(support.count('/') - 1):
            path = os.path.dirname(path)
            yield path

    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    root_fd = os.open(root, flags)
    directories = {}
    try:
        def directory(path, create=False, blocked=()):
            prefix = ''
            fd = root_fd
            for part in path.split('/')[1:]:
                prefix += '/' + part
                if prefix in blocked:
                    return None
                child = directories.pop(prefix, None)
                if child is None:
                    try:
                        child = os.open(part, flags, dir_fd=fd)
                    except FileNotFoundError:
                        if not create:
                            return None
                        try:
                            os.mkdir(part, 0o700, dir_fd=fd)
                        except FileExistsError:
                            pass
                        child = os.open(part, flags, dir_fd=fd)
                directories[prefix] = child
                if len(directories) > 32:
                    os.close(directories.pop(next(iter(directories))))
                fd = child
            return fd

        # Returned handles are borrowed until the next traversal.
        def parent(path, create=False, blocked=(), collapsing=()):
            folder, name = os.path.split(path)
            fd = directory(folder, create, blocked)
            if fd is None:
                return None
            try:
                mode = os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode
                if not stat.S_ISREG(mode) and not (path in collapsing and stat.S_ISDIR(mode)):
                    raise Invalid('unsafe_path')
            except FileNotFoundError:
                pass
            return fd, name

        previous = MISSING
        if payload['restored']:
            location = parent(MANIFEST)
            if location:
                try:
                    previous = read_json(*location)
                except (ValueError, UnicodeError):
                    raise Invalid('invalid_manifest')
        current = {}
        needed = set()
        for file in files:
            path, support = target(home, file['path'])
            content = file['content']
            if path in current or not isinstance(content, str):
                raise Invalid('unsafe_path')
            if support:
                needed.update(support_parents(path, support))
            current[path] = base64.b64decode(content, validate=True) if support else content
        if needed.intersection(current):
            raise Invalid('unsafe_path')

        stale = set()
        prune = set()
        collapsing = set()
        if previous is not MISSING:
            if (not isinstance(previous, dict) or set(previous) != {'home', 'paths'} or
                not isinstance(previous['paths'], list)):
                raise Invalid('invalid_manifest')
            absolute(previous['home'], 'invalid_manifest')
            for relative in previous['paths']:
                path, support = target(previous['home'], relative)
                if path in current:
                    continue
                stale.add(path)
                if support:
                    parents = list(support_parents(path, support))
                    prune.update(parents)
                    for i, folder in enumerate(parents):
                        if folder in current:
                            collapsing.update(parents[:i + 1])
                            break
            prune.difference_update(needed)

        if current:
            outside(MANIFEST)
            current[MANIFEST] = json.dumps({'home': home, 'paths': [file['path'] for file in files]})
        elif previous is not MISSING:
            outside(MANIFEST)
            stale.add(MANIFEST)

        # Validate the entire transition before unlinking anything. A stale file
        # can block traversal until it is replaced by a directory.
        for path in stale:
            parent(path)
        for path in current:
            parent(path, blocked=stale, collapsing=collapsing)
        for folder in collapsing:
            fd = directory(folder)
            if fd is not None:
                with os.scandir(fd) as entries:
                    for entry in entries:
                        child = folder + '/' + entry.name
                        if child not in stale and child not in collapsing:
                            raise Invalid('unsafe_path')

        for path in stale:
            location = parent(path)
            if location:
                try:
                    os.unlink(location[1], dir_fd=location[0])
                except FileNotFoundError:
                    pass
        for path in sorted(prune, reverse=True):
            folder, name = os.path.split(path)
            fd = directory(folder)
            if fd is not None:
                try:
                    os.rmdir(name, dir_fd=fd)
                except FileNotFoundError:
                    pass
                except OSError as error:
                    if error.errno not in (errno.ENOTEMPTY, errno.EEXIST) or path in collapsing:
                        raise Invalid('unsafe_path')
        for path, content in current.items():
            fd, name = parent(path, create=True)
            temporary = '.marimohub-agent-' + secrets.token_hex(16)
            try:
                output = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o400 if isinstance(content, bytes) else 0o600, dir_fd=fd)
                with os.fdopen(output, 'wb') as stream:
                    stream.write(content if isinstance(content, bytes) else content.encode('utf-8'))
                os.replace(temporary, name, src_dir_fd=fd, dst_dir_fd=fd)
            finally:
                try:
                    os.unlink(temporary, dir_fd=fd)
                except FileNotFoundError:
                    pass

    finally:
        for fd in directories.values():
            os.close(fd)
        os.close(root_fd)

payload_path = None
try:
    if sys.argv[1] == '-':
        install(json.loads(sys.stdin.buffer.read().decode('utf-8')))
    else:
        payload_path = sys.argv[1]
        payload_fd = os.open(payload_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(payload_fd, 'r', encoding='utf-8') as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise Invalid('unsafe_path')
            install(json.load(stream))
except Invalid as error:
    print(str(error))
    sys.exit(1)
except OSError as error:
    print('unsafe_path' if error.errno in (errno.ELOOP, errno.ENOTDIR) else 'io_error')
    sys.exit(1)
except Exception:
    print('io_error')
    sys.exit(1)
finally:
    if payload_path is not None:
        try:
            os.unlink(payload_path)
        except OSError:
            pass
`;
