# Fast notebook renders (preview)

The hub can serve saved code and outputs while a sandbox starts in the background.
Capture works with the current host protocol. The frontend handoff still requires
unreleased marimo APIs and a deployment-supplied adapter. The feature defaults to
disabled, and no adapter is bundled.

## Scope and flow

Capture covers persistent local Python editors on the Node server, in proxy mode.
Notebooks without a snapshot use normal startup. Remote sources, temporary editors,
preview sessions, apps, and static viewers are excluded. The Cloudflare example
does not enable capture.

1. Periodic saves and retirement read the existing editor through the private
   loopback host bridge. Capture never starts a runtime or executes cells.
2. The sandbox's marimo parser compares the saved file with the ordered host cells
   and cell/app configuration. The file must remain unchanged throughout capture.
3. Capture stops at `ready`, subject to an 8 MiB limit and bridge deadlines.
   The snapshot keeps code, configuration, matching completed results, errors,
   skipped results, console, and displays. It excludes scratch executions, stale
   results, attachments, credentials, live runtimes, and runtime cursors.
   Freshness checks include variable revisions and all upstream binding executions.
   Restored results have no runtime/run provenance or live Python namespace.
4. `NotebookService` writes `versions/{vid}/renders/{sha256}.json`, then publishes
   its descriptor in `version.json` through CAS. Source hashes bind the snapshot
   to that version. Newer captures can replace outputs for unchanged code.
   Capture/storage failures never block the source save.
5. Reads use the current version, check source/artifact hashes, and recheck deletion
   and version changes before returning. Missing or corrupt blobs cause a cache miss.
   Replacement deletes superseded blobs, so concurrent readers can also miss.
6. The preview shell mounts while the existing session flow starts the sandbox.
   A private MessageChannel sends the proxy URL to the same iframe. The saved view
   stays read-only until attachment succeeds. Failure or timeout opens the normal editor.

The browser API serves metadata at
`/api/render/v1/notebooks/{project-id}:{notebook-id}` and a finite snapshot at
`/events`. Each request checks authentication, credential deadlines, suspension,
and current notebook permissions. Responses use `no-store` and host problem errors.
Reads never touch compute. Reconnects return the full snapshot with a synthetic
`saved:` cursor. That cursor never reaches a runtime. `/api/host/v1` remains PAT-only.

## Configuration

1. Build the sandbox with the intended unreleased marimo revision.
2. Enable proxy exposure and `MARIMOHUB_FAST_RENDERS=true`.
3. Open and save a local Python notebook. Allow a periodic capture or stop its persistent editor.
4. Inspect the authenticated metadata and events endpoints. Capture does not require a frontend adapter.
5. Once the upstream APIs exist, serve a trusted ESM adapter and its assets on the hub origin.
6. Set `MARIMOHUB_FAST_RENDER_MODULE_URL=/preview/adapter.js`.

The module URL identifies executable application code under deployment control.
The capabilities response advertises it only with capture and proxy exposure enabled.
The frontend and sandbox must use matching marimo revisions. The flag does not
upgrade either component, and there is no older-version compatibility layer.

## Adapter contract

[contract.ts](../packages/web/src/fast-render/contract.ts) defines the hub adapter
interface. It is not a public marimo API. The module exports `fastRenderAdapter`
with `version: 1` and these lifecycle methods:

- `mount({ element, host, readOnly, signal })` consumes the finite snapshot stream
  and resolves with an editor once the saved document is visible.
- `editor.attachRuntime({ url, signal })` obtains authenticated native bootstrap
  data and connects the existing editor. It replaces cached state with authoritative
  kernel state and resolves only once the editor is live.
- `editor.dispose()` releases resources and cancels pending work.

The adapter supplies its CSS/assets and rejects unsupported versions. Code and
runtime actions stay read-only until attachment succeeds. Abort/dispose must cancel
all work. An aborted attachment must never enable edits or overwrite a newer session.
Attachment must preserve the iframe and editor, with no navigation or reconnect
loop against the finite snapshot stream.

## Required upstream marimo TODOs

- **Host-mounted editor:** public ESM entrypoint/styles, readiness independent of
  `kernel-ready`, and a read-only saved-result view. Preserve errors, console,
  separate displays, cell configuration, and provenance.
- **In-place attachment:** switch from the storage host to native HTTP/WebSocket
  transport. Reconcile cell IDs, reset stale execution/UI state, and support
  reconnects. Preserve DOM, scroll, and focus where possible. Gate runtime actions
  by connection capabilities rather than broad host-mode suppression.
- **Authenticated bootstrap:** expose base URL, server/session IDs, and
  `Marimo-Server-Token` without HTML scraping or credentials in snapshots.
  A proxy URL alone is insufficient. A hub translation endpoint, if required,
  must enforce session ownership, notebook binding, expiry, and current authorization.
- **Virtual resources/widgets:** define persistence of files, widget models, and
  resource URLs. Saved display payloads cannot restore runtime-relative resources.
  Cached widgets must never send actions to a previous or nonexistent runtime.
- **App-config freshness:** publish editor configuration changes immediately.
  Capture rejects mismatches while the host mirror waits for a document transaction.

## Hub TODOs before rollout

- Supply the adapter and deployment preflight checks for matching marimo revisions.
- Demonstrate saved code/outputs before a delayed sandbox, then editing/running in
  the same editor after attachment. Cover failure/retry, navigation, URL refresh,
  session replacement, and authorization revocation with real marimo.
- Connect the normal notebook navigation/query bridge, theme updates, and keyboard
  interactions. The shell currently supplies only the launch URL at attachment.
- Add snapshot hit/miss, saved-view latency, attachment latency, fallback reason,
  and source-mismatch telemetry. Exclude code, outputs, and proxy URLs from logs.
- Reclaim orphan blobs after ambiguous publication failures or concurrent version
  deletion. Cleanup must check current descriptors before deletion. Normal replacement
  and version pruning already remove superseded blobs and version prefixes.
- If scope expands, add Cloudflare capture and remote/first-open snapshots.
  Cache population must never start compute.

## Validation and references

Regression tests cover malformed snapshots, source/version races, deletion,
ambiguous CAS results, authorization revocation, and no-compute reads. Browser tests
cover origin checks, load/transfer failures, invalid adapters, deadlines, URL reuse,
cancellation, late completion, and cleanup failures. They use a controlled adapter.
The real marimo mount/attach browser test remains a rollout prerequisite.

A local marimo server at `7d5ce8a62d8decc900cdffd007134ab8daa8c4be` (reports `0.25.1`)
returned a complete snapshot and source hash without a runtime request.
Parser tests accepted matching source and rejected mismatches.
[marimo-edge](https://github.com/marimo-team/marimo-edge/tree/316a93dd1a04db0232e865296b0209a5965975a9)
provides a host-mount prototype, but lacks native attachment and full result
projection. Its patch is not bundled here.
