export const MAX_AGENT_HISTORY_BYTES = 16 * 1024 * 1024;
export const MAX_AGENT_HISTORY_ENTRIES = 1024;

export const AGENT_HISTORY_PROGRAM = String.raw`# marimohub-agent-history
import hashlib, json, os, re, shutil, sqlite3, stat, subprocess, sys, tempfile
from contextlib import contextmanager
from pathlib import Path

action, workspace, surface, home, payload, root = sys.argv[1:]
surface = Path(root).resolve() / surface
cwd = Path(workspace).resolve()
home = Path(home or os.environ.get("HOME", "/home/appuser")).resolve()
limit = ${MAX_AGENT_HISTORY_BYTES}
uuid = r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}"
claude_file = rf"(?:{uuid}\.jsonl|{uuid}/subagents/agent-[a-zA-Z0-9_-]+\.jsonl)"
codex_file = rf"\d{{4}}/\d{{2}}/\d{{2}}/rollout-[\dT:-]+-{uuid}\.jsonl"
transcripts = {
    "claude": (home / ".claude/projects" / re.sub(r"[^a-zA-Z0-9]", "-", str(cwd)), claude_file),
    "codex": (home / ".codex/sessions", codex_file),
}
codex_index = home / ".codex/session_index.jsonl"
opencode_id = r"ses_[a-zA-Z0-9]+"
entries = {}
total = 0

def load_payload():
    if payload == "-":
        return json.load(sys.stdin)
    with open(payload, encoding="utf-8") as source:
        return json.load(source)

request = load_payload() if action in ("capture", "checkpoint") and payload else {}
baseline = request.get("fingerprints", {})
deferred_keys = set(request.get("deferred", []))
fingerprints = {}

def changed(key, digest):
    fingerprints[key] = digest
    if len(fingerprints) > ${MAX_AGENT_HISTORY_ENTRIES}:
        raise ValueError("history exceeds capture limit")
    return baseline.get(key) != digest

def safe(path):
    if path.resolve() != path or path.is_relative_to(cwd):
        raise ValueError("unsafe history path")
    return path

@contextmanager
def parent_fd(path, create=False):
    safe(path)
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parent.parts[1:]:
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)

@contextmanager
def atomic_file(path):
    with parent_fd(path, create=True) as parent:
        temp = ".restore-" + os.urandom(16).hex()
        fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=parent)
        try:
            with os.fdopen(fd, "wb") as dest:
                yield dest
            os.replace(temp, path.name, src_dir_fd=parent, dst_dir_fd=parent)
        finally:
            try:
                os.unlink(temp, dir_fd=parent)
            except FileNotFoundError:
                pass

def copy_other_index_rows(dest, excluded):
    with open_regular(codex_index) as existing:
        for row, raw in jsonl_rows(existing):
            if row.get("id") not in excluded:
                dest.write(raw)

def add(key, value):
    global total
    total += len(value.encode())
    if total > limit or len(entries) >= ${MAX_AGENT_HISTORY_ENTRIES}:
        raise ValueError("history exceeds capture limit")
    if action != "checkpoint" or changed(key, hashlib.sha256(value.encode()).hexdigest()):
        entries[key] = value

@contextmanager
def open_regular(path):
    with parent_fd(path) as parent:
        fd = os.open(path.name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("expected a regular file")
        yield stream

def jsonl_rows(stream):
    for raw in stream:
        try:
            row = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            if not raw.endswith(b"\n"):
                break
            raise
        yield row, raw if raw.endswith(b"\n") else raw + b"\n"

def read_transcript(stream):
    data = stream.read(limit - total + 1)
    if len(data) > limit - total:
        raise ValueError("history exceeds capture limit")
    return complete_jsonl(data)

def complete_jsonl(data):
    # A writer can be between writes to its last JSONL record.
    end = data.rfind(b"\n") + 1
    if end < len(data):
        try:
            json.loads(data[end:])
        except (ValueError, UnicodeDecodeError):
            return data[:end].decode()
        return data.decode() + "\n"
    return data.decode()

def opencode(data, args):
    env = {**os.environ, "HOME": str(home), "XDG_DATA_HOME": str(safe(data)),
           "OPENCODE_DISABLE_AUTOUPDATE": "true"}
    env.pop("OPENCODE_DB", None)
    with tempfile.TemporaryFile() as output:
        subprocess.run(["opencode", "--pure", *args], cwd=cwd, env=env, stdout=output,
                       stderr=subprocess.DEVNULL, timeout=30, check=True)
        if output.tell() > limit:
            raise ValueError("OpenCode output exceeds capture limit")
        output.seek(0)
        return output.read().decode()

def relocate_rollout(content):
    previous = json.loads(content.split("\n", 1)[0])["payload"]["cwd"]
    # Codex rebuilds its resume index from both session_meta and turn_context.
    lines = []
    for line in content.removesuffix("\n").split("\n"):
        row = json.loads(line)
        if row.get("type") in ("session_meta", "turn_context") and row["payload"].get("cwd") == previous:
            row["payload"]["cwd"] = str(cwd)
            line = json.dumps(row, separators=(",", ":"))
        lines.append(line)
    return "\n".join(lines) + "\n"

stores = {"opencode": home / ".local/share", "surface": Path(surface) / "data"}

if action in ("capture", "checkpoint", "reconcile"):
    keep = set(load_payload()) if action == "reconcile" else None
    deleted_codex_ids = set()
    codex_ids = set()
    for prefix, (root, pattern) in transcripts.items():
        if not root.exists():
            continue
        for path in sorted(safe(root).glob("**/*.jsonl")):
            rel = str(path.relative_to(root))
            if prefix + "/" + rel in deferred_keys:
                continue
            if re.fullmatch(pattern, rel):
                with open_regular(path) as stream:
                    if prefix == "codex":
                        meta, _ = next(jsonl_rows(stream), ({}, None))
                        if meta.get("payload", {}).get("cwd") != str(cwd):
                            continue
                        if keep is not None and prefix + "/" + rel not in keep:
                            deleted_codex_ids.add(meta["payload"]["id"])
                        codex_ids.add(meta["payload"]["id"])
                        stream.seek(0)
                    if keep is not None:
                        if prefix + "/" + rel not in keep:
                            with parent_fd(path) as parent:
                                os.unlink(path.name, dir_fd=parent)
                        continue
                    content = read_transcript(stream)
                if content:
                    add(prefix + "/" + rel, content)
    if deleted_codex_ids and codex_index.is_file():
        with atomic_file(codex_index) as dest:
            copy_other_index_rows(dest, deleted_codex_ids)
    if keep is None and codex_ids and "codex/index" not in deferred_keys and codex_index.is_file():
        selected = bytearray()
        with open_regular(codex_index) as stream:
            for row, raw in jsonl_rows(stream):
                if row.get("id") in codex_ids:
                    if total + len(selected) + len(raw) > limit:
                        raise ValueError("history exceeds capture limit")
                    selected.extend(raw)
        if selected:
            add("codex/index", selected.decode())
    for name, data in stores.items():
        db = data / "opencode/opencode.db"
        if not db.is_file():
            continue
        safe(db)
        # The CLI list includes only root sessions. Export children too, after their parents.
        connection = sqlite3.connect(db.as_uri() + ("?mode=rw" if keep is not None else "?mode=ro"), uri=True)
        try:
            sessions = connection.execute(
                "SELECT id FROM session WHERE directory = ? ORDER BY time_created, id LIMIT ${MAX_AGENT_HISTORY_ENTRIES + 1}",
                (str(cwd),),
            ).fetchall()
            if len(sessions) > ${MAX_AGENT_HISTORY_ENTRIES}:
                raise ValueError("history exceeds capture limit")
            if keep is not None:
                connection.execute("PRAGMA foreign_keys = ON")
                with connection:
                    connection.executemany("DELETE FROM session WHERE id = ? AND directory = ?",
                        ((sid, str(cwd)) for (sid,) in sessions if name + "/" + sid not in keep))
                continue
            for (sid,) in sessions:
                if not re.fullmatch(opencode_id, sid):
                    raise ValueError("invalid OpenCode session ID")
                key = name + "/" + sid
                if key in deferred_keys:
                    continue
                if action == "checkpoint":
                    digest = hashlib.sha256()
                    for table, column in (("session", "id"), ("message", "session_id"), ("part", "session_id")):
                        for row in connection.execute(f"SELECT * FROM {table} WHERE {column} = ? ORDER BY id", (sid,)):
                            digest.update(json.dumps(row, separators=(",", ":")).encode() + b"\n")
                    if not changed(key, digest.hexdigest()):
                        continue
                entries[key] = None
                if len(entries) > ${MAX_AGENT_HISTORY_ENTRIES}:
                    raise ValueError("history exceeds capture limit")
        finally:
            connection.close()
    output = {"changed": entries, "fingerprints": fingerprints} if action == "checkpoint" else entries
    print(json.dumps(output, separators=(",", ":"), ensure_ascii=False))
elif action == "export":
    for key in load_payload():
        name, sid = key.split("/", 1)
        if name not in stores or not re.fullmatch(opencode_id, sid):
            raise ValueError("invalid OpenCode export key")
        exported = json.loads(opencode(stores[name], ["export", sid]))
        if exported["info"]["id"] != sid or exported["info"]["directory"] != str(cwd):
            raise ValueError("unexpected OpenCode export")
        add(key, json.dumps(exported, separators=(",", ":")))
    print(json.dumps(entries, separators=(",", ":"), ensure_ascii=False))
else:
    entries = load_payload()
    deferred = []
    def restore_entry(key, content):
        harness, rel = key.split("/", 1)
        if key == "codex/index":
            path = codex_index
        elif harness in transcripts:
            root, pattern = transcripts[harness]
            if not re.fullmatch(pattern, rel):
                raise ValueError("invalid transcript path")
            path = root / rel
            if harness == "codex":
                content = relocate_rollout(content)
        elif harness in stores and re.fullmatch(opencode_id, rel):
            if not shutil.which("opencode"):
                raise FileNotFoundError("OpenCode unavailable")
            with tempfile.NamedTemporaryFile(mode="w", suffix=".json") as export:
                exported = json.loads(content)
                previous_directory = exported["info"].get("directory")
                exported["info"]["directory"] = str(cwd)
                json.dump(exported, export)
                export.flush()
                result = opencode(stores[harness], ["import", export.name])
                if ("Imported session: " + rel) not in result.splitlines():
                    raise ValueError("OpenCode import failed")
            # On an existing snapshot row, OpenCode import updates only the project ID.
            db = stores[harness] / "opencode/opencode.db"
            if previous_directory and previous_directory != str(cwd) and db.is_file():
                connection = sqlite3.connect(safe(db).as_uri() + "?mode=rw", uri=True)
                try:
                    with connection:
                        connection.execute("UPDATE session SET directory = ? WHERE id = ? AND directory = ?",
                                           (str(cwd), rel, previous_directory))
                finally:
                    connection.close()
            return
        else:
            raise ValueError("invalid history entry")
        if harness in transcripts and key != "codex/index" and path.exists():
            with open_regular(path) as existing:
                if harness == "codex":
                    raw = existing.read(limit + 1)
                    if len(raw) > limit:
                        raise ValueError("history exceeds capture limit")
                    complete = complete_jsonl(raw)
                    snapshot = relocate_rollout(complete) if complete else ""
                    if snapshot.startswith(content):
                        if snapshot.encode() == raw:
                            return
                        content = snapshot
                    elif not content.startswith(snapshot):
                        raise ValueError("divergent snapshot transcript")
                else:
                    saved = content.encode()
                    prefix = existing.read(len(saved) + 1)
                    if prefix.startswith(saved):
                        return
                    if not saved.startswith(prefix):
                        raise ValueError("divergent snapshot transcript")
        with atomic_file(path) as dest:
            if key == "codex/index" and path.exists():
                restored_ids = {json.loads(line)["id"] for line in content.removesuffix("\n").split("\n")}
                copy_other_index_rows(dest, restored_ids)
            dest.write(content.encode())
    for key, content in entries.items():
        try:
            restore_entry(key, content)
        except (OSError, ValueError, TypeError, LookupError, AttributeError, sqlite3.Error, subprocess.SubprocessError):
            deferred.append(key)
    print(json.dumps(deferred))
`;
