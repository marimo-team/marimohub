# Browser notebook runtime

[Browser compute](../docs/browser-runtime.md) runs marimo and Pyodide in an
isolated iframe. The tab owns the kernel, so launching the editor bypasses
`SandboxProvider`, session admission, and sandbox teardown. The hub still owns
authorization, source publication, and version history.

## Launch and isolation

[BrowserNotebookPage](../packages/web/src/components/NotebookPage/BrowserNotebookPage.tsx)
loads a snapshot with `GET …/notebooks/{nid}/content?editor=browser`. The
[content route](../packages/api/src/routes/notebooks.ts) checks write access,
notebook eligibility, and the absence of a persistent editor. It reads source
and metadata under the workspace mutation lease because a concurrent update
can advance metadata before publishing source. Ordinary content reads still
require only read access.

The page keeps the snapshot static for the lifetime of the editor. Refetching
on focus or cache invalidation could replace the iframe and discard live edits.
The browser checks the actual hub origin at launch because a reverse proxy may
leave the public origin unknown at configuration time.

The [host](../packages/notebook-bridge/src/browser-host.ts) transfers the source
and a dedicated `MessagePort` to the exact runtime origin once. The iframe
checks the parent window and origin. Both sides reuse the notebook bridge's
[RPC transport](../packages/notebook-bridge/src/port-rpc.ts) with a separate
[message schema](../packages/notebook-bridge/src/browser-protocol.ts). The
authenticated API client and the notebook ETag stay in the parent page.

Empty and whitespace-only notebooks launch with the same blank app used for
the export. marimo trims the supplied source and falls back to `marimo:file`
when it is empty. On a shared loopback origin, that key can hold another
notebook's executable code.

## Save ordering

The [document observer](../packages/notebook-bridge/src/browser-document.ts)
starts after marimo installs its initial cells. It compares ordered cell code,
names, cell configuration, layout, and app settings. This catches undo and
structural edits that produce no DOM input event, while ignoring kernel output.

- **Across tabs** — The [web client](../packages/web/src/api/browserRuntime.ts)
  sends the complete source to the existing notebook `PATCH` route with
  `If-Match`. Each successful response supplies the next ETag. Preserve weak
  validators and reject missing, malformed, or wildcard values. A bare `*`
  would allow an unconditional write. `NotebookService` owns publication.
- **Within a tab** — The [iframe](../packages/notebook-bridge/src/browser-runtime.ts)
  serializes saves through marimo's save worker. Each snapshot carries a local
  revision. Before closing, the host requires the flush reply to match the
  revision acknowledged by the hub, with no newer edit or write in flight.
  An unrelated autosave can finish while the flush is pending.

A failed or ambiguous write blocks further publication until the notebook
reopens. Retrying a lost response could replay a committed write. Downloads
use the local serializer and bypass the hub size limit. A failed download
does not block saves. An iframe reload invalidates the port and the host
never sends the launch snapshot a second time.

## Updating marimo

The [asset build](../scripts/browser-runtime/build.mjs) exports a blank editor
with marimo 0.25.2. It defers startup until the source arrives and patches the
save worker to seed its file with the original notebook. Without that seed,
serialization can drop PEP 723 dependencies and app options.

marimo sends Notebook Settings to the session worker. The form publishes
validated changes to the app configuration atom before that debounced request.
The bridge snapshots those settings with each save or download and applies
changes to the separate save worker before it serializes the cells.

When updating the pin, check the private `_marimo_private_PyodideBridge.saveRpc`
interface, save button, settings form, and save worker. Verify each hashed
module and export in `editorBindings` against the new editor build. Update the
[build tests](../scripts/browser-runtime/build.test.ts) and rebuild into a
clean directory so old chunks cannot mask missing exports. Deploy the whole
directory, including `marimo-state.js`, together with the matching hub.

## Testing

Run `pnpm verify` for the repository checks. The
[Chromium suite](../packages/notebook-bridge/browser/wasm-runtime.spec.ts) skips
unless `HUB_WASM_TEST_URL` points to a running development hub. Follow the
[local setup](../docs/testing-locally.md#test-browser-compute-locally), then run
these commands from the repository root in a third terminal.

```sh
pnpm --filter @marimo-hub/notebook-bridge exec playwright install chromium
HUB_WASM_TEST_URL=http://localhost:5175 \
  pnpm --filter @marimo-hub/notebook-bridge test:browser wasm-runtime --project=runtime
```

Use the hub frontend URL, including any custom port. Each test creates and
deletes a project. The suite exercises real serialization, reloads, autosave,
navigation, and recovery after conflicts, timeouts, and lost responses.
