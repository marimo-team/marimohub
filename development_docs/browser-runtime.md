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
   outside the lease. It checks each file's size and ETag against the manifest,
   falling back to SHA-256 for storage without tags. It rechecks both revisions
   before autorun. The launch query stays static to protect the live iframe.
3. The [host](../packages/notebook-bridge/src/browser-host.ts) sends the
   snapshot and a `MessagePort` once, targeting the exact runtime origin.
   The iframe checks the parent window and origin. Credentials and revision
   tokens stay in the parent. Reloading the iframe invalidates the port.
4. The [execution worker](../packages/notebook-bridge/src/browser-files.ts)
   populates `/marimo` before autorun, preserving the entry's relative path.
   The save worker serializes a separate copy of the entry.

Neither worker restores IDBFS. The Hub supplies the source directly, using a
blank app for whitespace-only input. Saves bypass marimo's browser cache
because a shared loopback origin can serve multiple notebooks.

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
and quotas before `NotebookService` versions the source, `pyproject.toml`, and
files in tracked folders together. Tracked folders use the published manifest's
SHA-256 hashes and only retain directories implied by their files.
It removes only explicit keys, delaying deletions until writes succeed except
when a file must become a directory or vice versa.

## Save ordering

- The [document observer](../packages/notebook-bridge/src/browser-document.ts)
  tracks cells, layout, and settings independently of kernel output.
- Every two seconds the execution worker scans workspace metadata and checks
  up to 1 MiB of file contents in rotation. This catches writes that preserve
  timestamps. A busy cell delays the next poll. Only changes and errors
  cross the worker boundary. Polling pauses while a capture awaits publication.
  Save and stop always compare all files, including writes during publication.
- The [iframe](../packages/notebook-bridge/src/browser-runtime.ts) queues
  saves. Both workers use the absolute entry path so changing Python's working
  directory cannot redirect a save. The execution worker writes grid or slides
  JSON before capture.
  Recovery reads cells and layout directly from the editor, bypassing the
  Save button. It uses the save worker's copy to generate the Python file
  and any layout sidecar without publishing or clearing unsaved changes.
- Worker calls wait for Python to yield. Hub requests retain their deadlines.
  The host stays dirty after HTTP success until the worker checks for newer
  writes and acknowledges the captured revision. Only a clean flush can close
  the editor.
- Object writes can partially succeed. A failed or ambiguous save blocks
  further writes until reopen to avoid replay. Recovery downloads read the
  live editor and filesystem without advancing the saved revision.

## Updating marimo

The [asset build](../scripts/browser-runtime/build.mjs) uses the published
marimo 0.25.2 wheel. It checks the entry point and the SHA-256 digest of
the modules it imports or patches in a fresh export before copying any
output. A mismatch blocks the build. Review the original modules before
changing the pin or digest.

Seed the save worker with the original source to preserve PEP 723 dependencies
and app options. Apply validated settings from the configuration atom before
serialization because the settings form sends a debounced update to the
execution worker only.

The pinned bridge calls `start` and `save` on the export context. When changing
the pin, check both callbacks, the worker message handlers, the save button,
the settings form, and the modules in `bindings` and `patches`. Update the
[build tests](../scripts/browser-runtime/build.test.ts) and run the Chromium
suite against a clean build before deploying the assets with the matching Hub.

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
