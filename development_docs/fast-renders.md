# Fast notebook renders

With `MARIMOHUB_FAST_RENDERS=true`, an editor shows a notebook's saved code and
outputs at once. The sandbox starts in the background, and the same page
connects to it when it is ready. The page does not reload.

## Requirements

| Requirement                            | Reason                                                        |
| -------------------------------------- | ------------------------------------------------------------- |
| `MARIMOHUB_SANDBOX_EXPOSURE=proxy`     | The hub answers the editor URL before a sandbox exists.       |
| `MARIMOHUB_COMPUTE_ASSET_URL`          | The page loads marimo's frontend before a sandbox exists.     |
| marimo 0.26.0 or later in each image   | It renders a page-embedded notebook, then follows the server. |
| A local Python notebook, edit sessions | Apps, previews, and Git-synced notebooks start normally.      |

Startup fails with a configuration error if one of the first two is missing. A
notebook gets its first page when an editor session saves it. Without a page,
the editor starts in the normal way.

## How it works

```text
save   sandbox ──GET /──▶ marimo server      the page marimo serves
       sandbox ── parse notebook.py          its cells, as marimo reads them
       hub ── source.json: page_snapshot     stored beside session.json

open   browser ──POST …/sessions──▶ hub      event: editor-page { url }
       browser ──GET url──▶ hub              saved page + saved session
       page ──GET url/health──▶ hub          held until the sandbox runs
       page ──▶ kernel                       live document replaces the saved one
```

### Capture

`captureEditorPage` runs a small Python client with the marimo server's
interpreter. The client fetches the editor page from the live server and parses
the notebook file. `buildEditorPage` then makes a template: it fills the page's
empty `notebook` value, and it puts slots where the saved session and the
session's proxy route belong.

The page comes from the server, so its configuration, paths, asset links, and
injected scripts are those of a normal editor page. marimo redacts secrets
before they reach it.

The capture runs before the save freezes the sandbox, because a frozen server
cannot answer. It runs only when the source changed or the version has no page,
and it has a five-second limit.

`NotebookService.commitSession` publishes the page as a capture sidecar,
`versions/{vid}/captures/{capture-id}/page.json`, with a `page_snapshot`
descriptor in `source.json`. It shares the publication fence, deduplication, and
garbage collection of the HTML and session sidecars. A page whose source hash
does not match the saved code is dropped.

### Open

After admission, `startNotebookSession` sends an `editor-page` event with the
session's proxy URL, if the launched version has a page. The web app mounts the
editor frame at that URL and keeps it mounted when the session runs. Nothing is
added above the frame, so its size does not change.

While the session is `starting`, the proxy authorizes each request as usual.
Then it answers by path:

| Request                         | Answer                                                  |
| ------------------------------- | ------------------------------------------------------- |
| `GET` editor URL                | The page, with the current version's `session.json`.    |
| `GET` editor URL, no saved page | `503` with a document that reloads every two seconds.   |
| `GET` editor URL without `/`    | A redirect to the URL with it.                          |
| Any other navigation            | The same reloading document.                            |
| All other requests              | Held until the session leaves `starting`, at most 20 s. |

A frame shows whatever its navigation returns and never retries it, so a
navigation always gets a document at once. A held request then follows the
normal path, or gets `503` at the limit. One poll loop per session and hub
replica serves all held requests. marimo's frontend retries its health request
25 times, which covers about eight minutes of startup.

### Attach

The frontend connects when its health request succeeds, and the server's
document replaces the embedded one. The hub already restores `session.json` into
the sandbox, so outputs stay visible. Two things make a saved page valid for a
new sandbox:

- **Skew protection.** A saved page carries the token of the server that
  rendered it, so editors start with `--no-skew-protection`.
- **marimo version.** The hub appends a script that compares the page's release
  with the new server's `/api/version`. If they differ, the page reloads once
  and the server renders a current page.

## Limits and failures

No failure fails a save or a session start. The editor falls back to the normal
startup path, or to a page without outputs.

| Condition                                            | Result                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------- |
| Capture fails, times out, or is skipped              | The save continues. The version has no page.                    |
| The source changed between capture and checkpoint    | The page is dropped. The next save captures again.              |
| The page cannot be read or served                    | The frame reloads until the live editor answers.                |
| The session is missing, damaged, or over 16 MiB      | The page shows code only.                                       |
| Startup fails, or the session or notebook is deleted | The page's requests get `410` or `404`.                         |
| Storage fails while a request is held                | The request stays held until its limit.                         |
| The hub page reloads during startup                  | The normal startup view. Only the start request gets the event. |
| Deployment configuration changed since the capture   | The page shows the old configuration until the next save.       |
| Outputs need kernel state (widgets, UI elements)     | They work after their cell runs again, as in any restore.       |

## Operations

| Signal                                      | Meaning                                                            |
| ------------------------------------------- | ------------------------------------------------------------------ |
| `editor_page.capture{outcome,stage,reason}` | Captures: `success`, `skipped`, `failed`, or `timeout`.            |
| `editor_page.served{outcome}`               | Editor URL requests for starting sessions: `hit`, `miss`, `error`. |
| `editor_page_capture_skipped` log           | A capture failed. The save continued.                              |
| `editor_page_unavailable` log               | Storage failed while the proxy read a page.                        |

`skipped` is normal: `reason` names a file that is not a marimo notebook. A
`failed` capture has a `stage`:

| Stage      | Meaning                                                               |
| ---------- | --------------------------------------------------------------------- |
| `sandbox`  | The capture command did not run.                                      |
| `server`   | No marimo server answered the capture client.                         |
| `template` | The server's page did not have the form that `buildEditorPage` reads. |

Repeated `template` failures after a marimo upgrade mean that marimo changed how
its page embeds the mount configuration. Update `buildEditorPage` in
`packages/core/src/services/runtime/editorPage.ts`. `editorPage.integration.test.ts`
runs the capture against a real marimo server and fails in CI when this happens.

## Test locally

Saves need Linux sandboxes, so use the Docker compute backend:

```sh
docker build --build-context notebook_bridge=packages/notebook-bridge \
  --target base -t marimo-sandbox:local images/marimo-sandbox
```

Run the hub with `MARIMOHUB_COMPUTE_BACKEND=docker`,
`MARIMOHUB_COMPUTE_IMAGE=marimo-sandbox:local`, proxy exposure, an asset URL, and
`MARIMOHUB_FAST_RENDERS=true`. Open a notebook, run its cells, and wait for a
periodic save. Then stop the session and open the notebook again.
