# Fast notebook renders: capture and read API

This branch captures saved code and outputs through the marimo host protocol.
It supplies an authenticated read API, with no frontend changes. Capture is off
by default. The deferred shell prototype lives on `ms/fast-renders-shell` and must
not ship until real marimo mounting and attachment drive its adapter contract.

## Capture and storage

Capture covers persistent local Python editors on the Node server, in proxy mode.
It excludes remote sources, temporary editors, preview sessions, and apps.
The Cloudflare example does not enable capture.

Periodic saves and retirement read the existing editor through its private loopback
host bridge. Capture never starts a runtime or executes cells. It runs alongside
source-file reads, with a three-second deadline. A timeout or incompatible host
skips the render while the source save continues. A render from a different file
revision fails the source-hash check at publication.

The sandbox's marimo parser compares the saved file with ordered host cells and
cell/app configuration. The file must remain unchanged throughout capture.
The stream stops at `ready`, with an 8 MiB limit. The projection retains code,
configuration, current completed results, errors, skipped results, console, and
displays. Freshness includes variable revisions and all upstream binding executions.
It excludes scratch/stale results, attachments, credentials, runtime cursors, and
live runtime/run provenance.

`NotebookService` writes `versions/{vid}/renders/{sha256}.json`, then publishes its
descriptor in `version.json` through CAS. The blob excludes `captured_at`, which
lives only in the descriptor. An unchanged digest causes no blob write, descriptor
CAS, or deletion. Capture still performs a sandbox read each interval because
outputs can change without a source save.

Changed snapshots use capture-start timestamps for newer-wins ordering within a
version. This assumes synchronized hub replica clocks. Version IDs cannot order
captures of unchanged source. Blobs remain until version pruning: immediate deletion
can race a publisher that reuses an earlier digest after an A→B→A change.

### Relationship to native session snapshots

`session_snapshot` remains marimo's native session file for restore and export.
`render_snapshot` is a separate, verified host-protocol projection for immediate
browser reads. The native file does not supply the host document, dependency
revisions, or source proof needed to derive that projection safely.

The intended end state retains both formats for these distinct consumers. The hub
copies a native session file only when marimo already produced one. It does not
start a second execution to create it. A future upstream export that supplies the
same source proof and revision records can replace the extra host capture.

## Read API

`/api/render/v1/notebooks/{project-id}:{notebook-id}` describes the current version's
render descriptor. It reads neither notebook source nor render bytes. This is an
availability hint: the subsequent artifact read can still miss or fail verification.

`/events` loads the artifact, checks its size, digest, and source hash, then rechecks
the notebook's current version and deletion status. Missing or corrupt artifacts
produce a cache miss. The finite host stream ends at `ready`. Reconnects receive
another full snapshot with a synthetic `saved:` cursor, never a runtime cursor.

Both routes check current authentication, credential deadlines, suspension, and
notebook permissions. Responses use `no-store` and host problem errors. Reads never
touch compute. `/api/host/v1` remains PAT-only.

## Configuration and validation

1. Build the sandbox with the intended unreleased marimo revision.
2. Enable proxy exposure and `MARIMOHUB_FAST_RENDERS=true`.
3. Open and save a local Python notebook. Allow a periodic capture or stop its persistent editor.
4. Inspect the authenticated metadata and events endpoints.

A local marimo server at `9a2f5edf5f8f8186bb1f3bd8d910ba9d42c1a4dc` (reports `0.25.1`)
returned a complete snapshot and source hash in 961 ms, without a runtime request.
Parser tests accepted matching source and rejected mismatches. There is no
older-version compatibility layer.

`render.capture` counts successful, failed, and timed-out captures. Failures include
a `host` or `projection` stage, without code, outputs, or credentials. These counters
and `render_capture_skipped` logs expose incompatible private marimo APIs.

Regression tests cover dependency freshness, malformed snapshots, source/version
races, unchanged-output deduplication, repeated digests, bounded capture, storage
failure, authorization revocation, descriptor-only probes, and no-compute reads.

## TODOs before frontend rollout

- **Hub render retention:** bound accumulated blobs for long-lived source versions
  with publication-fenced cleanup. Immediate deletion can remove a reused digest.

- **Marimo host mount:** public ESM entrypoint/styles, document readiness independent
  of `kernel-ready`, and a read-only view with errors, console, separate displays,
  cell configuration, and provenance. The
  [marimo-edge prototype](https://github.com/marimo-team/marimo-edge/tree/316a93dd1a04db0232e865296b0209a5965975a9)
  is a starting point, not a complete implementation.
- **Marimo native attachment and bootstrap:** authenticated HTTP/WebSocket bootstrap
  plus in-place transport switching, cell-ID reconciliation, and stale-state reset.
  A proxy URL alone is insufficient. Derive the adapter from a working prototype
  before assigning a public contract version.
- **Marimo resources:** persistence for virtual files, widget models, and resource
  URLs. Cached widgets must never send actions to an old or nonexistent runtime.
- **Marimo configuration freshness:** publish app-config changes immediately.
  Capture currently rejects host mirrors that lag the saved configuration.
- **Hub preflight:** check the pinned frontend/sandbox revision and required host
  APIs before rollout. Pair preflight failures with the `render.capture` counters
  so post-start incompatibilities remain visible.
- **Hub browser proof:** saved code/outputs before a delayed sandbox, then editing
  and execution in the same editor. Cover failure/retry, navigation, URL refresh,
  session replacement, and revoked access with real marimo.
- **Hub integration:** normal navigation/query bridge, themes, keyboard interactions,
  and latency/fallback telemetry. The shell follows proxy mode's same-origin trust
  model. Its iframe sandbox is not an isolation boundary.
