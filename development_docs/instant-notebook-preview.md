# Instant notebook preview

Persistent local editors can show a saved page while the kernel starts.
Isolated origins can also show a blank starter. Apps, temporary editors, preview
sessions and Git-synced notebooks follow normal startup.

## Configuration

Use marimo 0.26.0 or later. Set `MARIMOHUB_INSTANT_NOTEBOOK_PREVIEW=true` and
`MARIMOHUB_COMPUTE_ASSET_URL`.

- **Built-in proxy.** Follow the [same-origin proxy requirements](../docs/security.md#proxy-forwarded-through-the-app).
- **Isolated sandbox origins.** Pass `hostServesRootEditorPage: true` to
  `createFromEnv`. When admission returns `savedEditorPage`, authenticate the
  request before reading the page. Render it at the sandbox root with
  `renderEditorPage(page, session, '/', assetUrl)`. Fall back to live startup
  if the page is missing or incompatible.

## Starter pages on isolated origins

Pass the same trusted `hostEditorPage` to `launchNotebookSession` and
`notebooks.getEditorPage(projectId, notebookId, hostEditorPage)`. Keep credentials,
user settings and outputs out of the template. Enable editing only after the live
snapshot arrives so it cannot overwrite early input.

Hub matches `source_sha256` against the exact UTF-8 source at creation or the
first code update to an empty notebook. Only local notebooks with host-assigned
IDs qualify. Imports, declared dependencies, later edits and session captures
disable the starter.

## From save to live editor

1. **Capture.** Before freezing the sandbox, the hub fetches marimo’s editor HTML
   and parses the notebook with the server’s Python interpreter. It does this for
   a pending save or a page that is missing or predates the session. Failure or a
   five-second timeout lets the save continue.
2. **Publish.** If the source hash matches the saved code, `NotebookService.commitSession`
   stores `versions/{vid}/captures/{capture-id}/page.json` and records `page_snapshot`
   in `source.json`. Saved output cleanup covers the page.
3. **Preview.** After authorization, an `editor-page` event supplies the session’s
   proxy URL. If another editor holds the notebook, the event waits for admission.
   The proxy fills the page with the current route and saved `session.json`.
4. **Connect.** The proxy holds connection requests until the sandbox runs.
   Editors use `--no-skew-protection` because saved pages carry the previous server’s token.

Until the session record exists, the proxy requires a signed, route-scoped
`HttpOnly` cookie binding user, project, notebook and session. The grant expires
after 60 seconds or at start authorization expiry, whichever comes first.
Missing or invalid grants return `404`. The proxy checks proxy permission, project
scope and labels on every grant request and never forwards the cookie.
Once the record exists, [normal proxy authorization](../docs/security.md#proxy-forwarded-through-the-app) applies.

## Startup limits

| Condition                                                                                            | What happens                                                                                            |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Page unavailable, asset URL changed or read exceeds two seconds                                      | The frame retries every two seconds until the live editor answers.                                      |
| Authorization expires during the read                                                                | The proxy sends the retry page without saved code or outputs. The next request must pass authorization. |
| Saved session missing, malformed, or larger than 16 MiB                                              | The preview shows code only.                                                                            |
| Sandbox uses a different marimo release, startup exceeds 50 seconds, or a startup request is refused | The frame reloads once when the sandbox is ready. marimo can discard outputs from another release.      |
| A widget needs kernel state                                                                          | Run its cell again to interact with it.                                                                 |
| User refreshes the hub during startup                                                                | The hub shows the normal startup view. Only the start request receives the preview event.               |

On local compute, each sandbox uses a different filesystem root. The frame reloads
once at attach so marimo reads the new working directory and language-server paths.

Each pending HTTP request or WebSocket upgrade gets 20 seconds before a `503`.
Concurrent requests on one replica share session reads, including time spent waiting for storage.
If startup fails or the notebook or session is deleted, requests return `410` or `404`.

## Diagnose a missing preview

Use `editor_page.served{outcome}` to distinguish a hit, miss, or read error.
For storage read failures, inspect `editor_page_unavailable`.
For capture failures, inspect `editor_page_capture_skipped` and
`editor_page.capture{outcome,stage,reason}`. A skip can mean the file is not a marimo notebook.
The reason `page_too_large` means the serialized page exceeded 4 MiB.

The failure stage identifies the capture command (`sandbox`), the marimo server
(`server`), or the editor HTML (`template`). After a marimo upgrade, repeated
`template` failures can indicate that the page structure changed. Check
`buildEditorPage` against the live server with the
[editor page capture test](../docs/testing-locally.md).

## Test locally

Build the Linux sandbox image from the repository root.

```sh
docker build --build-context notebook_bridge=packages/notebook-bridge \
  --target base -t marimo-sandbox:local images/marimo-sandbox
```

Enable the preview and run the hub with `MARIMOHUB_COMPUTE_BACKEND=docker` and
`MARIMOHUB_COMPUTE_IMAGE=marimo-sandbox:local`. Open a local Python notebook,
run its cells, and wait for a periodic save. Stop the session and reopen the notebook.
The saved cells and outputs appear while the new sandbox starts.
