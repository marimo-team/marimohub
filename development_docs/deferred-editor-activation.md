# Running a cell from a saved notebook

Hub's [lazy startup](./instant-notebook-preview.md) works with the released sandbox
image. It uses **Start editor** for admission. A native **Run cell** needs both
the marimo frontend and the server to support deferred startup. An older server
can ignore the connection option and execute unrelated cells on attach.

## Embedding contract

The marimo development branch accepts an edit-mode mount with a saved NotebookV1
and optional SessionV1. The trusted page installs this callback before the marimo
module runs. The HTML export stays in a separate opaque iframe with no access
to admission or bearer tokens.

```ts
window.__MARIMO_DEFERRED__ = {
	notebookKey: savedRevision,
	async open(signal) {
		const editor = await startOrJoinEditor(signal);
		return { notebookKey: editor.revision, url: editor.runtimeUrl };
	},
};
```

For Hub adoption, bind the key to the project, notebook and version. Keep the
frame mounted as the hub checks ownership, handles a takeover or temporary
editor choice and waits for the runtime URL. Reject a cancellation. A failed
admission can be retried with a new gesture. Avoid mounting a second live editor
or the eager proxy page, which could connect with automatic execution enabled.

The frontend checks `GET /health?deferred=1` on the admitted server and connects
only if the response includes `deferred: true`. Until both sides ship together,
Hub keeps **Start editor** and uses the normal proxy after activation.

The first Run opens the editor with `auto_instantiate=false` on the session
connection. This suppresses startup execution for a new edit session. It leaves
an existing kernel intact. The stream may report the document before a runtime
exists. Once both are ready, marimo checks cell order, IDs, source, names and
configuration across the notebook. It consumes the gesture before sending the
live cell ETag, so a lost reply cannot trigger an automatic replay. If the
document changed, the user can review the live cells and choose again.

## Cold-start checks

Two independent cells append to separate files. The integration test captures
one server's notebook, opens another and retries the selected Run with the same
request key. Counts include startup and retry.

| Connection      | Configured autorun | Selected | Unrelated |
| --------------- | ------------------ | -------: | --------: |
| Host API        | Either             |        1 |         0 |
| Ordinary editor | Off                |        1 |         0 |
| Ordinary editor | On                 |        2 |         1 |
| Deferred editor | On                 |        1 |         0 |

The ordinary cases use marimo 0.26.1. For the deferred case, run the
[editor page capture test](../docs/testing-locally.md) with
`MARIMO_DEFERRED_EDITOR=1` and set `MARIMO_INTEGRATION_PYTHON` to an interpreter
with a wheel built from the matching development server and frontend. An
editable install adds `(editable)` to the page version, which the capture
test compares with the package version.
