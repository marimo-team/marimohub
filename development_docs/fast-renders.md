# Fast notebook renders (preview)

This branch implements the hub side of saved-document rendering. It is disabled
by default. **The current marimo frontend cannot complete the handoff yet.** The
preview shell requires a separately supplied adapter backed by upcoming marimo
APIs; no such adapter is bundled here. Without one, the normal editor still opens.

## Implemented

- `MARIMOHUB_FAST_RENDERS=true` enables capture and the browser snapshot API in
  proxy mode. It has no effect in direct or subdomain mode.
- Periodic saves and retirement capture from an existing persistent local editor.
  The private loopback host bridge performs GETs only. It neither starts a runtime
  nor executes cells. The configured notebook bridge launcher is passed through
  for sandbox process discovery.
- Inside that sandbox, the installed marimo parser compares the saved Python file
  with ordered host cells, cell configuration, and app configuration. The file
  must remain byte-identical across capture, and the host document must be saved.
  Parsing happens with the runtime's marimo version, not in the hub server.
- Capture stops at `ready`, with an 8 MiB limit and the existing bridge deadlines.
  The saved projection retains code, app configuration, completed cell executions,
  inline values, errors, skipped results, console, and display items. It omits
  scratch executions, stale code fingerprints, live runtimes, attachments,
  mutation operations, request metadata, and runtime stream cursors. Restored
  executions have null runtime/run provenance. Dependency revisions remain
  informational; they are not evidence of a live Python namespace.
- `NotebookService` publishes `versions/{vid}/renders/{sha256}.json` before CAS
  publication of its descriptor in `version.json`. Source hash checks bind the
  artifact to that exact version. Same-code saves can replace outputs; older
  captures cannot overwrite newer captures. Superseded blobs are removed after
  publication. An artifact failure never prevents the source save.
- Reads use only the current version, verify both hashes, and recheck the current
  version before returning. A missing or corrupt artifact is a cache miss. A
  reader racing replacement may miss the removed blob and use normal startup.
- `/api/render/v1/notebooks/{project-id}:{notebook-id}` returns availability and
  capture metadata. Its `/events` child returns a finite host-protocol snapshot
  through `ready`, with an explicitly synthetic `saved:` cursor. Reconnects always
  read a full snapshot; that cursor is never forwarded to a runtime. Responses
  use browser authentication, current project/notebook permissions, credential
  deadlines, suspension checks, `no-store`, and host problem responses. Reads do
  not touch compute. The PAT-only `/api/host/v1` behavior is unchanged.
- When an adapter is configured, `NotebookPage` mounts `/fast-render.html` while
  its existing session flow starts/reuses the sandbox. A private MessageChannel
  sends the eventual proxy URL to the same iframe. The UI labels the saved view
  until attachment is acknowledged. Mount and attach timeouts fall back to the
  ordinary notebook frame. There is no second document writer or offline edit queue.

Coverage currently includes persistent local Python editors on the Node server.
New/imported notebooks without a captured version use ordinary startup. Git/bucket
sources, temporary editors, preview sessions, apps, and static viewers are excluded.
The Cloudflare example does not opt into capture yet.

## Trying the preview

1. Build a sandbox image/environment with the intended unreleased marimo revision.
   Image-owned marimo must match the preview frontend; setting the hub flag does
   not upgrade Python or install a frontend. Do not pin a published older release
   and expect this feature to work.
2. Enable proxy exposure and `MARIMOHUB_FAST_RENDERS=true`. Open and save a local
   Python notebook, then allow a periodic snapshot or stop its persistent editor.
3. Check the authenticated render metadata/events URLs. This part works without
   a frontend adapter when the sandbox exposes the current host protocol.
4. Once the upstream blockers below are implemented, serve a trusted ESM adapter
   and its assets on the hub origin, then set
   `MARIMOHUB_FAST_RENDER_MODULE_URL=/preview/adapter.js`. This opt-in path is
   executable application code; it must be deployment-controlled. The capabilities
   response advertises it only when capture and proxy exposure are enabled.

The inspected local marimo revision was
`7d5ce8a62d8decc900cdffd007134ab8daa8c4be` (reports `0.25.1`). Capture's parser
comparison was smoke-tested against it. A live server smoke test also returned a
complete document snapshot and source hash through the actual loopback host API,
without requesting a runtime. The inspiration was
[marimo-edge](https://github.com/marimo-team/marimo-edge/tree/316a93dd1a04db0232e865296b0209a5965975a9),
whose editor patch mounts from a host stream but does not implement native runtime
attachment. This branch does not vendor that patch or claim it proves the handoff.

## Preview adapter contract

`packages/web/src/fast-render/contract.ts` defines **a hub integration seam, not an
existing marimo API**. The module exports `fastRenderAdapter`:

```ts
{
  version: 1,
  async mount({ element, host: { url, notebookId }, readOnly, signal }) {
    // Mount the marimo editor from the finite snapshot host stream.
    return {
      async attachRuntime({ url, signal }) {
        // Resolve authenticated native bootstrap, then attach in this editor.
      },
      dispose() {},
    };
  },
}
```

The adapter owns its CSS/assets. Mount must resolve only after the saved document
is visible and return a disposable editor. It must keep code and runtime actions
read-only until attachment succeeds, cancel all work on abort/dispose, handle a
finite snapshot stream without a reconnect loop, and reject unsupported versions.
`attachRuntime` must replace cached state with authoritative kernel state and
resolve only once the editor is live. It must not open another iframe or navigate
the existing one. It must support replacing an in-flight attachment, and cannot
allow an aborted attempt to enable edits or overwrite a newer session.

## Upstream marimo TODOs (required before enabling for users)

- **TODO: public host-mounted editor build.** Provide an ESM entrypoint and styles,
  document readiness independent of `kernel-ready`, and a read-only saved-result
  projection. Edge's `mount({host})` patch is a starting point. Preserve errors,
  console, separate displays, cell configuration, and result provenance; its
  inline-value-only projection is insufficient.
- **TODO: in-place native runtime attachment.** Expose a supported lifecycle API
  to replace the storage host backend with native HTTP/WebSocket transport in the
  same editor. Keep the notebook DOM/scroll/focus where possible, reset stale
  execution and UI state, and handle cell-ID reconciliation and reconnects.
  Replace broad host-mode runtime suppression with capability/connection gating.
- **TODO: authenticated native bootstrap.** Expose the metadata needed for native
  HTTP/WebSocket attachment (base URL, server/session IDs, `Marimo-Server-Token`,
  etc.) without scraping HTML or embedding server credentials in the saved
  artifact. The existing hub proxy URL alone is not a complete runtime bootstrap.
  Add a session-bound hub endpoint if the upstream API needs translation, with
  session ownership, notebook binding, expiry, and authorization revalidation.
- **TODO: saved virtual resources/widgets.** Define persistence and restoration of
  virtual files, widget models, and resource URLs. This branch persists protocol
  display payloads, not files behind runtime-relative URLs. Some rich outputs will
  remain incomplete until live attachment. Cached widgets must not execute actions
  against a previous or nonexistent runtime.
- **TODO: host app-config freshness.** The current host mirror can lag an editor
  app-config change until its next document transaction. Capture deliberately
  rejects mismatches; upstream should publish config changes immediately.

## Hub TODOs before rollout

- Supply the actual preview adapter once upstream APIs exist. Pin and test the
  frontend and sandbox marimo revision together; there is no older-version
  compatibility layer. Add deployment preflight checks instead of enabling based
  solely on an operator-provided module path.
- Prove a real browser flow with a delayed sandbox: saved code and outputs visible
  first; same iframe and editor remain after attach; editing/running then works.
  Also cover startup failure/retry, navigation during attach, URL refresh,
  session replacement, and authorization revocation. Current iframe tests use a
  fake adapter peer and do not establish upstream editor behavior.
- Restore normal notebook navigation/query bridge, theme changes, and keyboard
  interactions in the preview editor. The adapter receives the launch URL at
  attachment, but the shell does not yet install the normal notebook bridge.
- Add telemetry for snapshot hit/miss, time to saved view, attachment latency,
  fallback reason, and source mismatch. Current capture failures use operational
  logging only; do not log code, outputs, or proxy URLs.
- Add explicit capture for read-only remote sources and first-open documents if
  product requirements expand beyond existing local editor captures. Do not start
  compute merely to populate this cache.
- Reconcile render blobs left by ambiguous publication failures or concurrent
  version deletion. Normal replacement cleans superseded blobs and version
  pruning deletes the whole prefix, but a failed publication can retain an
  unreferenced blob until that version is pruned. Fence cleanup against current
  descriptors before deleting anything.
- Wire the optional capture settings into the Cloudflare example if supporting
  that entrypoint in the preview. The protocol/storage implementation is portable.

## Validation

Tests cover snapshot projection/filtering, incomplete and unsaved documents,
version/source binding, replacement, corrupt artifacts, nonfatal storage failure,
browser authorization, no-compute reads, iframe identity, stale attachment
acknowledgements, deadlines, and origin checks. A local parser smoke test checks
matching versus mismatched Python source. The real marimo mount/attach test remains
blocked by the upstream TODOs above.

### Failure-path regression coverage

The follow-up tests exercise notebook deletion and source changes during a read,
publication failures before and after the CAS write, membership revocation between
the availability probe and event fetch, malformed/foreign document records, and
completed errors/skipped results. Shell tests cover denied/missing snapshots,
module and network failures, invalid adapters, same-origin parent validation,
failed port transfer, URL reuse, attachment cancellation, late mount completion,
and cleanup that throws. These tests exposed and fixed deletion, stale attachment
acknowledgement, transport fallback, and adapter cleanup bugs. They use a controlled
adapter; the real upstream mount/attach browser test is still required.
