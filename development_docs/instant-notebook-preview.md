# Instant notebook preview

Reopen a notebook to read its saved code and outputs while the editor sandbox starts.
The same page connects to the live editor when the kernel is ready. Running cells
still requires the kernel.

## Enable the preview

Set `MARIMOHUB_INSTANT_NOTEBOOK_PREVIEW=true` (default `false`). The hub requires
`MARIMOHUB_SANDBOX_EXPOSURE=proxy` and `MARIMOHUB_COMPUTE_ASSET_URL` so it can
serve the editor and load its frontend before a sandbox exists. Enabling the
feature in subdomain mode or without an asset URL prevents the hub from starting.
Use marimo 0.26.0 or later in every sandbox image.

The preview applies to persistent editors for local Python notebooks after their
first successful page capture. Apps, notebook previews, temporary editors, and
Git-synced notebooks use normal startup.

## Choose when the editor starts

With preview enabled, `MARIMOHUB_INSTANT_NOTEBOOK_PREVIEW_STARTUP=eager` (default)
starts the sandbox when an editor opens the notebook. Choose `lazy` when people
often open notebooks to read results and leave without editing. They can read the
saved HTML outputs or switch to **Source** to see the current saved version. If
no HTML export exists, Source and **Start editor** are still available.

In lazy mode, **Start editor** checks editor ownership and starts or joins the
session. The first edit or run must wait for startup. This choice applies to the
local Python notebook editor. Apps, Git-synced notebooks, and viewer admission
keep their existing behavior. Both startup modes require proxy exposure.

## From save to live editor

1. **Capture the page.** Before a save freezes the sandbox, the hub fetches marimo’s
   editor HTML and parses the notebook with the server’s Python interpreter. It
   captures on the first save of a session, when the source changes, or when the
   version lacks a page. Capture has a five-second limit. A failed capture lets the save continue.
2. **Publish with the source.** If the source hash matches the saved code,
   `NotebookService.commitSession` stores the template at
   `versions/{vid}/captures/{capture-id}/page.json` and records `page_snapshot`
   in `source.json`. The page follows the same publication and cleanup rules as saved outputs.
3. **Open the preview.** After authorization, the hub sends an `editor-page` event
   with the session’s proxy URL. If another editor holds the notebook, the event
   waits for admission. The proxy fills the page with the current route and the
   saved version’s `session.json`.
4. **Connect to the kernel.** The proxy holds the editor’s connection requests
   until the sandbox runs. The live document then replaces the saved one in the
   same frame. Editors start with `--no-skew-protection` because the saved page
   carries the previous server’s token.

Before the session record exists, the proxy checks a signed, route-scoped
`HttpOnly` cookie that binds the user, project, notebook, and session. It expires after 60 seconds or when start authorization expires, whichever comes first.
The proxy checks the current credential’s proxy permission, project scope, and labels on every grant request.
An invalid or missing grant returns `404`. Once the record exists, it governs access.
The cookie stays at the proxy.

## Startup limits

| Condition                                                                                            | What happens                                                                                       |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| No usable page, or the asset URL changed since capture                                               | The frame retries every two seconds until the live editor answers.                                 |
| Saved session missing, malformed, or larger than 16 MiB                                              | The preview shows code only.                                                                       |
| Sandbox uses a different marimo release, startup exceeds 50 seconds, or a startup request is refused | The frame reloads once when the sandbox is ready. marimo can discard outputs from another release. |
| A widget needs kernel state                                                                          | Run its cell again to interact with it.                                                            |
| User refreshes the hub during startup                                                                | The hub shows the normal startup view. Only the start request receives the preview event.          |

On local compute, each sandbox uses a different filesystem root. The frame reloads
once at attach so marimo reads the new working directory and language-server paths.
If reading the saved page or outputs takes over two seconds, the frame receives the retry document.

Each pending HTTP request or WebSocket upgrade waits up to 20 seconds before the
proxy returns `503`. Concurrent requests share each session read on a hub replica. A stalled read
counts toward each request’s timeout.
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
