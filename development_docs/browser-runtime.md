# Browser notebook runtime

[Browser compute](../docs/browser-runtime.md) runs marimo and Pyodide in an
isolated iframe. The tab owns the kernel, bypassing `SandboxProvider` and
server session admission. The hub owns authorization and publication.

## Launch and isolation

1. [BrowserNotebookPage](../packages/web/src/components/NotebookPage/BrowserNotebookPage.tsx)
   requests `GET …/notebooks/{nid}/content?editor=browser`. The
   [route](../packages/api/src/routes/notebooks.ts) checks write access,
   notebook eligibility, and active editors. The workspace mutation lease
   keeps the source, ETag, and manifest consistent during publication.
2. The [web client](../packages/web/src/api/browserRuntime.ts) downloads files
   with bounded concurrency. Downloads run outside the lease, so it rechecks
   both revisions before autorun. The launch query stays static to prevent
   refetches from replacing the live iframe.
3. The [host](../packages/notebook-bridge/src/browser-host.ts) sends the
   snapshot and a `MessagePort` once, targeting the exact runtime origin.
   The iframe checks the parent window and origin. Credentials and revision
   tokens stay in the parent. Reloading the iframe invalidates the port.
4. The [execution worker](../packages/notebook-bridge/src/browser-files.ts)
   populates `/marimo` before autorun, preserving the entry's relative path.
   The save worker serializes a separate copy of the entry.

Neither worker restores IDBFS. Empty or whitespace-only source uses the
export's blank app because marimo otherwise falls back to `marimo:file`.
On a shared loopback origin that key can contain another notebook's code.

## Workspace synchronization

The [shared schemas](../packages/core/src/integrations/browserWorkspace.ts)
define source limits, paths, and manifests. The [bridge](../packages/notebook-bridge/src/browser-protocol.ts)
carries file bytes. The HTTP upload pairs ordered paths with binary parts.

| Save              | Request                   | Preconditions                        |
| ----------------- | ------------------------- | ------------------------------------ |
| Source only       | `PATCH …/notebooks/{nid}` | Notebook ETag                        |
| Workspace changes | `PUT …/workspace/sync`    | Notebook ETag and workspace revision |

The parent preserves weak ETags and rejects wildcard or missing validators.
Ordinary files can change independently of the notebook ETag, so
[NotebookWorkspaceService](../packages/core/src/services/content/NotebookWorkspaceService.ts)
hashes their paths and object tags, including directory markers. Under the
mutation lease it validates the [change set](../packages/core/src/services/content/workspaceDelta.ts)
and quotas before `NotebookService` versions the source and `pyproject.toml`.
It removes only explicit keys, delaying deletions until writes succeed except
when a file must become a directory or vice versa.

## Save ordering

- The [document observer](../packages/notebook-bridge/src/browser-document.ts)
  tracks cells, layout, and settings independently of kernel output.
  `WorkspaceSession` polls metadata and checks file contents in rotation
  to catch Python edits that preserve timestamps. Capture and acknowledgement
  compare all files. If Python is busy, a read-only poll can time out and
  resume on the next tick. A custom Emscripten mount could implement the
  same interface with a change log.
- The [iframe](../packages/notebook-bridge/src/browser-runtime.ts) queues
  saves. Both workers serialize the same request with the workspace entry
  path. The execution worker writes grid or slides JSON before capture.
  ZIP downloads use the save worker's layout bytes so recovery never writes
  to the live filesystem.
- The host closes only when the flush matches the acknowledged local
  revision and no later edits or writes remain.
- Object writes can partially succeed. A failed or ambiguous save blocks
  further writes until reopen to avoid replay. Recovery downloads read the
  live editor and filesystem without advancing the saved revision.

## Updating marimo

The [asset build](../scripts/browser-runtime/build.mjs) patches marimo 0.25.2.
Seed the save worker with the original source to preserve PEP 723 dependencies
and app options. Apply validated settings from the configuration atom before
serialization because the settings form sends a debounced update to the
execution worker only.

When changing the pin, check `_marimo_private_PyodideBridge`, the save button,
settings form, session bootstrap, both workers, and every hashed module in
`editorBindings`. Update the [build tests](../scripts/browser-runtime/build.test.ts).
Build into a clean directory and deploy all assets with the matching hub.

## Testing

Run `pnpm verify` for repository checks. For the
[Chromium suite](../packages/notebook-bridge/browser/wasm-runtime.spec.ts),
start the [local hub and runtime](../docs/testing-locally.md#test-browser-compute-locally).
Use the hub frontend URL in a third terminal. The suite skips when
`HUB_WASM_TEST_URL` is unset.

```sh
pnpm --filter @marimo-hub/notebook-bridge exec playwright install chromium
HUB_WASM_TEST_URL=http://localhost:5175 \
  pnpm --filter @marimo-hub/notebook-bridge test:browser wasm-runtime --project=runtime
```
