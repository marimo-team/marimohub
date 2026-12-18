# Safe session stops

A normal stop retains a persistent local editor until its source, dependencies
and native session outputs are durable. HTML, thumbnails and filesystem images
are optional.

With `persistWorkspace: 'workspace'`, takeover also requires a successful workspace
copy. Other stops copy it on a best-effort basis. Embedding hosts can set
`sandbox.requireWorkspaceOnStop: true` to require the copy for HTTP and MCP stops,
dead editor replacement, automatic expiry and reclamation. Explicit discard and
[authorization expiry](../docs/operations.md#session-stop-and-recovery) still permit teardown.

## Sandbox absence

Timeouts and missing notebook files do not confirm sandbox absence.
If the provider confirms absence, the next lifecycle sweep releases the editor
claim and capacity. This includes `retained` and `uncertain` stops, even after non-retryable failures.
The sweep records a new stop attempt with trigger `reconcile` and links it to the previous attempt.
It fences notebook publication, marks the sandbox reclaimed, and finishes as `stopped`.

With connection-aware reaping, the connection probe detects absence for running sessions.
For `runtime_state: 'unknown'`, the runtime status or resume call can confirm absence.

While the sandbox exists, automatic idle and lifetime stops follow the backoff rule in
[Session stop and recovery](../docs/operations.md#session-stop-and-recovery).

## API decisions

Send `DELETE /api/v1/projects/{pid}/notebooks/{nid}/sessions/{sid}?wait=true`
with an `Idempotency-Key` header. Force defaults to false.

| Response                           | Meaning                                                         | Next action                                          |
| ---------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------- |
| 200                                | Writers stopped and sandbox reclamation confirmed               | Refresh session state                                |
| 202                                | A durable attempt is still pending or cleanup is unresolved     | Poll the session GET endpoint                        |
| 409 `SESSION_PERSISTENCE_REQUIRED` | Capture failed or remains uncertain                             | Read the safe `stop` projection and choose an action |
| 409 `CONFLICT`                     | Another attempt owns the operation, or the predecessor is stale | Refresh session state                                |

Retry uses a new key and `previous_attempt_id` from the observed ended attempt.
Force uses the same predecessor rule with `force=true` and the same stop permission.
A busy attempt cannot be upgraded to force. Keep running sends no new stop request.
The server retains a bounded receipt ring; evicted replays remain fenced by their
old predecessor. Internal causes, runtime paths, tokens, and lease IDs are omitted
from public responses. MCP `stop_session` exposes the same deliberate retry fields
and reports retained or pending outcomes explicitly.

## Proxy save intent

After a successful runtime save, the proxy persists a new `Session.save_dirty` generation
before it admits capture work. This covers kernel saves and marimo host API saves
(`/api/marimo/v1/notebooks/{id}/save`) sent through the proxy. The response waits for the
persistence attempt, not for artifact capture. Without a background-work host, the proxy
schedules no capture and the lifecycle sweep captures instead.
Persistence failures leave the runtime response unchanged and emit `session_save_intent_failed`.

A hub host protocol save (`/api/host/v1`) persists the generation and captures before it
responds. A capture that is not durable returns a conflict; the intent stays for the sweep.

Each Node process runs up to eight proxy captures and queues 512 more.
It coalesces saves per editor until 500 ms of quiet or one second after admission,
whichever comes first. It skips this delay when the last successful proxy capture
in the same dependency bundle took less than 500 ms. Hosts without bounded
admission track up to 64 sessions per bundle.

Follow-ups join the queue at the back. A burst gets at most four attempts,
with delays of 100, 200 and 400 ms after consecutive failures. In Node, delayed work counts toward queue
capacity and shutdown drain without occupying a worker. Losing ownership ends
retries. Overflow, scheduling failure and process exit leave the intent intact.

Any replica's lifecycle sweep can discover that intent, even with periodic snapshots
disabled. The sweep processes at most eight sessions concurrently, oldest attempt first.
Without an attempt, it uses the save time or session start time.
A retry waits at least one minute after the persisted `last_capture_attempt_at`, or the
configured snapshot interval if shorter. With the default 60-second sweep interval, the
retry runs at most about two minutes after the failed attempt.

Capture still requires editor ownership and the notebook publication fence.
A successful capture clears only the dirty generation it observed.
A newer save remains pending. Remote sources need no capture, so the sweep clears their
observed generation. Periodic capture also reconciles edits without save hints.

## Publication and runtime recovery

Remote sources need no capture. For local sources, `NotebookService.prepareSessionCapture`
validates metadata and reads the source head once, before ownership checks and runtime
reads. The head's ETag rejects stale captures. Ownership transfer invalidates old tokens
before admitting a successor.

Only `NotebookService` writes local `source.json` heads. It stages immutable code,
dependencies and sidecars, then publishes their references with one ETag compare-and-swap.
Each successful capture advances the generation even when the bytes match. Readers,
restore, export and search use those references. Workspace files are projections.
GC lists candidates before its publication barrier and preserves retained and pinned references.

### Capture transport

Local sandboxes use the supervisor socket directly. Fargate and Kubernetes HTTP control
use the authenticated agent's `/lifecycle` endpoint when `/health` advertises `lifecycle: true`.
The agent checks runtime support on every request.

The bounded Python client can take over only **before dispatch**. After a lost reply,
the hub checks the checkpoint token or stop receipt before deciding how to recover.

### Writer pause and recovery

The Linux supervisor runs outside the writer tree. It drains admitted mutations and
pauses writers for checkpoint creation. Background saves resume writers after reading
artifacts, before publication. Stop holds the pause through publication.

Checkpoints expire after 60 seconds. Only active workspace transfers with confirmed
ownership can extend the pause, up to ten minutes from prepare. Expiry or abort resumes
writers. Commit-stop rejects expired tokens and records the stop before killing writers.
If the supervisor dies, recovery resumes only uncommitted checkpoints and disables
capture until the runtime is replaced.

A stop retry can commit a paused checkpoint with a matching token. A conflicting reply
blocks cleanup. A status timeout leaves the stop pending.

If `CAPTURE_UNAVAILABLE` leaves runtime state unknown, cleanup requires a recorded
writer stop or a matching supervisor receipt (`stop.json`). The conditional write that
authorizes cleanup checks the durable capture time, version and absence of dirty saves.
Visible source alone is insufficient.

Provider confirmation that the sandbox is gone lets the hub fence publication and
release ownership. An asynchronous delete alone cannot confirm reclamation.

For supported marimo versions, deployment and backup rules, see
[Session stop and recovery](../docs/operations.md#session-stop-and-recovery).

## Workspace transfers

Required workspace capture holds the mutation lease and runs at most two read commands at a time.
Workspace batches fit a 32 KiB quoted argument and 8 MiB of decoded data. CoreWeave and
container sandboxes batch up to 256 paths. Kubernetes and Fargate agents with shell
support batch up to 16. Up to three batches per sandbox and four per controller can be in flight,
with eight uploads per batch. Larger files use a separate limit of two transfers per
sandbox and four per controller.

Capture hashes file contents on every stop. The optional capture index binds each
digest to the workspace prefix, path, size and current storage ETag. A failed
capture can leave individual successful writes visible. It skips mirror deletions
and index publication if any file could not be captured. A later capture rechecks
the stored objects before reusing any digest.

For files over 8 MiB, CoreWeave can transfer directly to S3 when
`MARIMOHUB_STORAGE_S3_DIRECT_TRANSFERS=true`. The sandbox must reach the bucket
over HTTPS. The store must support SHA-256 part checksums, listing parts and
conditional multipart completion. The controller signs a single upload part or
an ETag-bound GET for two minutes. Only the controller can complete an upload.
The sandbox has 35 seconds per direct command. Failed transfers fail closed.
Configure storage lifecycle cleanup for incomplete multipart uploads left by
controller crashes.

Without both capabilities, the controller streams bounded parts. It hashes
fixed-size blocks for comparison and rereads a same-size changed file to upload
it. Switching between digest formats can require one fresh upload.

For direct and streamed restores, the controller can retry opening storage.
Once the sandbox starts writing, a failure ends that restore attempt. Replaying
the write could overwrite a concurrent edit that caused the first attempt to fail.

## Operations

Monitor `sessions.save.acknowledged`, `sessions.save.hint_failed`,
`sessions.save.capture_deferred`, `sessions.capture.durable`, and
`sessions.capture.durable_lag_ms`.
`capture_deferred` counts initial and follow-up attempts refused by the local queue.
Each lifecycle sweep reports `sessions.save.dirty_count` and `sessions.save.dirty_age_ms`
for unreclaimed sessions with outstanding save intent. Age measures time since the
oldest outstanding generation was acknowledged.
`hint_failed` counts persistence, scheduling, and thrown capture failures.
The corresponding `session_save_{intent,schedule,capture}_failed` logs identify the session and cause. For required copies, check `workspace_status` separately.
A durable source receipt alone does not confirm the workspace copy. The durable-capture
metrics count proxy save captures, host protocol saves, periodic snapshots, and stop captures.
`sessions.stop.retained` and `sessions.stop.forced` count outcomes; the
`sessions.stop.pending_age_ms`, `sessions.stop.retained_age_ms`, and matching `_count`
gauges identify stalled work. Telemetry failures do not change save outcomes.

Capture histograms use the `sessions.capture.` prefix:

| Suffix                                    | Measurement                                                                                                                       |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `queue_wait_ms`                           | Proxy task admission to dispatch, including coalescing and retry delays.                                                          |
| `phase_ms`                                | Operation duration, labelled by `phase` and `outcome`, including failures.                                                        |
| `transport_operations`                    | One sample per lifecycle attempt, labelled by `transport` (`native` or `exec`). Fallback records both attempts.                   |
| `artifact_bytes`                          | UTF-8 artifact payload size, labelled by `artifact`.                                                                              |
| `uploaded_bytes`                          | Successfully uploaded payload size, labelled by `artifact`. Unchanged artifacts emit no sample.                                   |
| `source_visible_ms`                       | Capture start to confirmed source-head publication.                                                                               |
| `durable_ms`                              | Capture start to confirmed publication and durable receipt, excluding optional workspace work.                                    |
| `source_visible_lag_ms`, `durable_lag_ms` | The same endpoints measured from the observed save acknowledgement, including queue delay. Requires a dirty-save acknowledgement. |
| `total_ms`                                | Full capture duration, including workspace work and resume, labelled by critical `status` and `mode` (`background` or `stop`).    |

Compare `transport_native` and `transport_exec` with `artifact_read` and `publication`.
Transport times include runtime work such as checkpoint creation. Do not sum overlapping
phases. Byte metrics exclude transport overhead.

Transactional backends record durability at commit. `source_publish` includes the receipt
and excludes later metadata and catalog work. Retirement emits `runtime_commit-stop` and
`destroy` phases.

Save responses remain asynchronous and do not guarantee durability. Unchanged captures still
advance the source fence. Metric labels exclude notebook contents and runtime error messages.

Use a supported Linux container to test successful drain and stop. For native macOS,
other unsupported runtimes, and direct exposure, see
[Session stop and recovery](../docs/operations.md#session-stop-and-recovery).

The hub defers background captures while VS Code or OpenCode can write the workspace. The final
stop closes those surfaces before the capture. If the capture fails after a secondary
surface stops, that surface can restart when the session resumes. A failed secondary
shutdown stays visible as failed and also defers background capture.
A retained session keeps its capacity until [sandbox absence](#sandbox-absence) is confirmed.

## Verification

The normal notebook-bridge Vitest suite runs Python unit discovery. Linux runtime
integration tests also run in the CI runtime-integrations job with its pinned marimo.
To run them locally, use a Linux Python environment with the sandbox image’s pinned marimo version installed:

```sh
cd packages/notebook-bridge/python
python -m unittest test_lifecycle test_lifecycle_linux
```

The native tests cover saves overlapping prepare, checkpoint restoration, resume,
and committed stop. They kill the runtime process group, then restore source and
native outputs in a fresh runtime. They also kill the supervisor after its stop
receipt is durable but before it destroys writers. Recovery must finish the stop
without resuming those writers. The Linux tests skip on other platforms.

`apps/server/src/captureDurability.test.ts` kills publisher processes at artifact
upload, source-head publication, and durable-receipt boundaries. Fresh processes
read the persisted source and output pair, check that incomplete captures leave
the save dirty, and retry. Cases include unchanged source with new outputs, stale
publication tokens, replacement editors, and lost publication acknowledgements.
Run this suite with:

```sh
pnpm exec vp test apps/server/src/captureDurability.test.ts
```

Publisher tests use core services and filesystem storage, with one writer at a
time. They do not exercise the capture coordinator, PostgreSQL transactions,
provider destruction, or concurrent replicas. Native tests retain checkpoint
bytes outside the killed runtime to represent a published capture. They do not
send those bytes through hub storage. End-to-end provider recovery needs a
separate acceptance run.
