import { JOB_CAPTURE_FORMAT, MAX_JOB_CAPTURE_BYTES } from '../../constants';

export { MAX_JOB_CAPTURE_BYTES };
export const JOB_SNAPSHOT_FILE = '.job_snapshot.ndjson';
export const JOB_EVENTS_FILE = '.job_events.ndjson';
export const JOB_CAPTURE_FILES = { snapshot: JOB_SNAPSHOT_FILE, events: JOB_EVENTS_FILE };
export const MAX_JOB_FRAME_BYTES = 8 * 1024 * 1024;

export const LIVE_CAPTURE_PYTHON = String.raw`
SUMMARY_BYTES = 4096
CAPTURE_BYTES = ${MAX_JOB_CAPTURE_BYTES}
FRAME_BYTES = ${MAX_JOB_FRAME_BYTES}
SNAPSHOT_SECONDS = 3
# Reserve server shutdown and shell exit time, including when uv consumed most of the budget.
deadline = os.environ.pop("MARIMOHUB_JOB_DEADLINE", "")
CAPTURE_UNTIL = float("inf")
if deadline.isdecimal():
    CAPTURE_UNTIL = time.monotonic() + (int(deadline) - time.time()) - STOP_SECONDS - 1
KINDS = "notebook,document,cell,runtime,run,execution,output"
ALLOWED = set(KINDS.split(",")) | {"analysis", "ready", "reset"}


class CaptureLimit(Exception):
    pass


def bounded_lines(response):
    # Iterating HTTPResponse directly can allocate an entire unbounded data line.
    remaining = FRAME_BYTES
    while True:
        line = response.readline(remaining + 1)
        if not line:
            return
        if len(line) > remaining:
            raise CaptureLimit("frame_limit")
        remaining = FRAME_BYTES if line in (b"\n", b"\r\n") else remaining - len(line)
        yield line


def encode_line(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


class Capture:
    def __init__(self, follower, path, kind):
        self.kind = kind
        self.follower = follower
        self.path = path
        self.lines = []
        self.remaining = CAPTURE_BYTES - SUMMARY_BYTES
        self.connections = 0
        self.status, self.reason = "incomplete", "timeout"
        self.deadline = time.monotonic() + SNAPSHOT_SECONDS if kind == "snapshot" else None
        self.cursor = None
        self.gap = None
        self.completed_id = None
        self.ready = False
        self.worker = None

    def __enter__(self):
        try:
            self.worker = threading.Thread(target=self.read, daemon=True)
            self.worker.start()
        except Exception:
            self.reason = "unavailable"
        return self

    def stream(self):
        timeout = SNAPSHOT_SECONDS if self.kind == "snapshot" else STREAM_SILENCE_SECONDS
        try:
            return self.follower.events(KINDS + ",analysis", self.cursor, timeout)
        except HTTPError as error:
            error.close()
            if error.code != 400:
                raise
            # Older hosts do not recognize the analysis kind.
            return self.follower.events(KINDS, self.cursor, timeout)

    def append(self, name, event_id, data, phase):
        line = encode_line({
            "type": "event", "seq": len(self.lines) + 1, "observed_at_ms": time.time_ns() // 1_000_000,
            "connection": self.connections, "phase": phase, "event": name, "id": event_id, "data": data,
        })
        if len(line) > self.remaining:
            raise CaptureLimit("byte_limit")
        self.remaining -= len(line)
        self.lines.append(line)

    def consume(self, response):
        self.connections += 1
        phase = "replay" if self.cursor else "snapshot"
        for name, event_id, data in frames(bounded_lines(response), errors="strict"):
            if self.deadline is not None and time.monotonic() >= self.deadline:
                return
            if name.removesuffix(".removed") not in ALLOWED:
                continue
            if name == "reset":
                self.gap = "reset"
                self.completed_id = None
                phase, self.cursor = "snapshot", None
            self.append(name, event_id, data, phase)
            if event_id is not None:
                self.cursor = event_id if len(event_id) <= 1024 else None
            if name == "ready":
                if not isinstance(json.loads(data), dict):
                    raise ValueError()
                if self.kind == "events" and not self.ready and self.follower.submitted:
                    self.gap = self.gap or "late_start"
                self.ready = True
                if self.kind == "snapshot":
                    self.status, self.reason = "complete", None
                    return
                phase = "live"
            elif name == "run" and self.kind == "events" and phase != "snapshot":
                run = json.loads(data)["run"]
                if run["state"]["status"] == "completed":
                    self.completed_id = run["id"]
            if phase == "live" and self.completed_id and self.completed_id == self.follower.run_id:
                return
        raise EOFError()

    def read(self):
        try:
            retries = 0 if self.kind == "snapshot" else RECONNECTS
            for attempt in range(retries + 1):
                try:
                    with self.stream() as response:
                        self.consume(response)
                    return
                except (OSError, HTTPException, EOFError) as error:
                    timed_out = isinstance(error, (socket.timeout, TimeoutError))
                    self.reason = "timeout" if timed_out else "disconnected"
                    if attempt == retries or self.follower.outcome is not None:
                        return
                    self.gap = self.reason
                    time.sleep(0.1 * (attempt + 1))
        except CaptureLimit as error:
            self.status, self.reason = "truncated", str(error)
        except Exception:
            self.reason = "stream_error"

    def result(self):
        if self.kind == "snapshot" or self.status == "truncated":
            return self.status, self.reason
        if self.gap:
            return "incomplete", self.gap
        if self.follower.outcome is None:
            return "incomplete", "interrupted"
        if not self.follower.run_id:
            return "incomplete", "no_run"
        if self.ready and self.completed_id == self.follower.run_id:
            return "complete", None
        return "incomplete", self.reason

    @staticmethod
    def wait(worker, seconds):
        worker.join(max(0, min(seconds, CAPTURE_UNTIL - time.monotonic())))

    def __exit__(self, *_):
        # Never expose capture errors in notebook logs or change the run outcome.
        with suppress(Exception):
            if self.worker and self.worker.is_alive():
                self.wait(self.worker, self.deadline - time.monotonic() if self.deadline else 0.25)
            if time.monotonic() >= CAPTURE_UNTIL:
                return
            # A slow peer can outlive the deadline. Freeze only whole records.
            status, reason = self.result()
            lines = self.lines.copy()
            summary = encode_line({
                "type": "summary", "format": ${JSON.stringify(JOB_CAPTURE_FORMAT)}, "kind": self.kind,
                **ATTEMPT, "host_notebook_id": self.follower.notebook_id,
                "host_run_id": self.follower.run_id, "status": status, "reason": reason,
                "count": len(lines), "connections": self.connections,
            })
            if len(summary) > SUMMARY_BYTES:
                return
            writer = threading.Thread(target=self.publish, args=(lines, summary), daemon=True)
            writer.start()
            self.wait(writer, 0.5)

    def publish(self, lines, summary):
        with suppress(Exception), tempfile.TemporaryDirectory(dir=self.path.parent) as directory:
            temp = os.path.join(directory, "capture")
            with os.fdopen(os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as file:
                file.writelines(lines)
                file.write(summary)
            os.replace(temp, self.path)
`;
