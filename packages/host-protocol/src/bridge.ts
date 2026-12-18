export { HostEventSchema, HostReplySchema } from './events';
export type { HostEvent, HostReply, HostRequest } from './events';

/**
 * Relays one host request with the server’s Python so the discovery token stays in the sandbox.
 * Reads `{ port, base_url, server_args, request }` from stdin and writes a `HostReply` to stdout.
 */
export const HOST_BRIDGE_CLIENT = String.raw`
import json, os, signal, stat, sys, time
from datetime import datetime
from http.client import IncompleteRead
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit, quote
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler
from marimo._utils.xdg import marimo_state_dir
from marimo._server.host import HOST_API_PATH

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def discover(cfg):
    from psutil import Error, process_iter
    # The Linux lifecycle supervisor and its marimo child can have identical argv.
    found_process = False
    for process in process_iter(["cmdline"]):
        if process.info["cmdline"] != cfg["server_args"]:
            continue
        try:
            environment = process.environ()
        except Error:
            continue
        found_process = True
        # Exec commands do not inherit the environment injected into the marimo process.
        for key in ("HOME", "XDG_STATE_HOME"):
            if key in environment:
                os.environ[key] = environment[key]
            else:
                os.environ.pop(key, None)
        record = discover_record(cfg, process.pid)
        if record is not None:
            return record
    if not found_process:
        raise RuntimeError("Host process unavailable")
    raise RuntimeError("Host discovery unavailable")

def discover_record(cfg, server_pid):
    from psutil import Process, Error
    for path in (marimo_state_dir() / "hosts-v1").glob("*.json"):
        try:
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                continue
            record = json.loads(path.read_text())
            url = urlsplit(record["url"])
            if (record["version"] != 1 or url.scheme != "http"
                or url.hostname not in ("127.0.0.1", "::1", "localhost")
                or url.port != cfg["port"] or url.path != cfg["base_url"] + HOST_API_PATH
                or url.username or url.password or url.query or url.fragment):
                continue
            process = record["process"]
            if process["pid"] != server_pid:
                continue
            started = datetime.fromisoformat(process["started_at"].replace("Z", "+00:00")).timestamp()
            if abs(Process(process["pid"]).create_time() - started) > 1:
                continue
            return record
        except (OSError, ValueError, KeyError, TypeError, AttributeError, Error):
            continue
    return None

# Leave room for the notebook and envelope in the 16 MiB sandbox exec response.
EVENT_LIMIT = 8 * 1024 * 1024
SNAPSHOT_LIMIT = 12 * 1024 * 1024
LIVE_TARGET = 1024 * 1024

class TooLarge(Exception):
    pass

# Raising an OSError inside socket reads can corrupt the buffered reader on Python 3.9.
class Expired(Exception):
    pass

def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()

def event_frames(response):
    current, data, size = {}, [], 0
    while True:
        line = response.readline(EVENT_LIMIT - size + 1)
        size += len(line)
        if size > EVENT_LIMIT:
            raise TooLarge("A runtime event exceeds 8 MiB. Reduce its output or exclude its kind.")
        if not line.endswith(b"\n"):
            return
        line = line.decode().rstrip("\r\n")
        if not line:
            if "event" in current:
                # Strict JSON readers require marimo's NaN and infinities to be quoted.
                current["data"] = json.loads("\n".join(data) or "{}", parse_constant=str)
                yield current, max(size, len(encode(current)) + 1)
            current, data, size = {}, [], 0
        elif not line.startswith(":"):
            field, _, value = line.partition(":")
            value = value.removeprefix(" ")
            if field in ("event", "id"):
                current[field] = value
            elif field == "data":
                data.append(value)

def events(response, snapshot=False, cursor=None):
    result, total, flushing = [], 0, False
    def expired(*_):
        raise Expired()
    signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, 10 if snapshot else 2)
    try:
        for event, size in event_frames(response):
            kind = event["event"]
            if kind == "reset" and not snapshot:
                snapshot = True
                signal.setitimer(signal.ITIMER_REAL, 10)
            if not snapshot or kind == "ready":
                if not event.get("id") or (kind != "ready" and event["id"] == cursor):
                    raise RuntimeError("Invalid host cursor")
                cursor = event["id"]
            total += size
            if total > SNAPSHOT_LIMIT or len(result) >= 10_000:
                raise TooLarge("Runtime snapshot exceeds 12 MiB or 10,000 events. Narrow kinds or run_id.")
            result.append(event)
            if snapshot:
                if kind == "ready":
                    return result
            elif total >= LIVE_TARGET or len(result) >= 1000:
                return result
            # A resume always sends ready and can report its own attachment.
            # Neither should turn an idle stream into a tight reconnect loop.
            elif not flushing and kind not in ("ready", "attachment", "attachment.removed"):
                flushing = True
                signal.setitimer(signal.ITIMER_REAL, 0.020)
    except TooLarge:
        # Deliver earlier live events first. The next poll will fail at the oversized event.
        if snapshot or not flushing:
            raise
    except (Expired, TimeoutError, IncompleteRead, ConnectionError):
        pass
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
    if snapshot:
        raise RuntimeError("Incomplete host snapshot") from None
    return result

def run(cfg):
    record = discover(cfg)
    opener = build_opener(ProxyHandler({}), NoRedirect())
    def request(path, method="GET", body=None, headers=None, redispatch_before=None):
        headers = {**(headers or {}), "Authorization": "Bearer " + record["token"]}
        headers["Accept"] = "text/event-stream" if method == "GET" else "application/json"
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = Request(record["url"] + path, method=method, headers=headers,
                      data=None if body is None else json.dumps(body).encode())
        if redispatch_before is not None and time.time_ns() // 1_000_000 >= redispatch_before:
            raise TimeoutError("The runtime retry deadline has passed")
        return opener.open(req, timeout=15)
    kinds = "project,notebook,runtime" if cfg["request"]["path"] == "/catalog" else "project,notebook"
    with request("/events?kinds=" + kinds) as response:
        catalog = events(response, snapshot=True)
    projects = {e["data"]["project"]["id"]: e["data"]["project"] for e in catalog if e["event"] == "project"}
    notebooks = [e["data"]["notebook"] for e in catalog if e["event"] == "notebook"]
    target = Path(cfg["request"]["notebookPath"]).resolve()
    matches = [n for n in notebooks if n.get("path") is not None
               and projects.get(n["project_id"], {}).get("root") is not None
               and (Path(projects[n["project_id"]]["root"]) / n["path"]).resolve() == target]
    if len(matches) != 1:
        raise RuntimeError("Notebook absent or ambiguous in runtime host")
    notebook = matches[0]
    req = cfg["request"]
    if req["path"] == "/catalog":
        return {"status": 200, "notebook": notebook, "events": [
            e for e in catalog if e["event"] == "runtime" and e["data"]["runtime"]["notebook_id"] == notebook["id"]]}
    path = "/notebooks/" + quote(notebook["id"], safe="") + req["path"]
    try:
        with request(path, req["method"], req.get("body"), req.get("headers"), req.get("redispatchBefore")) as response:
            if req["method"] == "GET":
                cursor = req.get("headers", {}).get("Last-Event-ID")
                return {"status": response.status, "notebook": notebook, "events": events(response,
                    snapshot=not cursor, cursor=cursor)}
            data = response.read(8 * 1024 * 1024 + 1)
            if len(data) > 8 * 1024 * 1024:
                raise RuntimeError("Host response exceeds limit")
            return {"status": response.status, "notebook": notebook, "body": json.loads(data) if data else None}
    except TooLarge as error:
        return {"status": 413, "notebook": notebook, "body": {
            "type": "urn:marimo:problem:invalid-request", "title": "invalid-request",
            "status": 413, "detail": str(error)}}
    except HTTPError as error:
        if error.code < 400:
            raise
        return {"status": error.code, "notebook": notebook, "body": json.loads(error.read(1024 * 1024))}

if __name__ == "__main__":
    try:
        sys.stdout.buffer.write(encode(run(json.load(sys.stdin))))
    except Exception:
        print(json.dumps({"error": "Runtime host unavailable"}))
`;
