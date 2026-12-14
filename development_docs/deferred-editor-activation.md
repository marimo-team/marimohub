# Run a cell from a saved notebook

Hub’s [lazy startup](./instant-notebook-preview.md) uses **Start editor**.
A native **Run** button requires deferred startup support in both the marimo
frontend and the sandbox server. An older server can run the whole notebook
on attach.

## Hub integration

Once both support deferred startup, mount the saved notebook in a trusted
editor frame. Keep exported HTML in its own sandboxed frame, separate from
credentials and admission.

- Bind `notebookKey` to the project, notebook and saved version.
- In `window.__MARIMO_DEFERRED__.open(signal)`, use normal editor admission,
  including ownership checks and temporary sandbox or takeover choices.
  Return the admitted key and runtime URL. Abort on navigation.
- Keep the same frame mounted. Opening the eager proxy page as well could
  trigger autorun. Let marimo verify the live notebook and submit the Run.

## Cold-start checks

The [integration test](../packages/core/src/services/runtime/editorPage.integration.test.ts)
captures a notebook, starts a fresh server and retries one Run with the same
request key. Two independent cells record their executions, including autorun.

| Connection      | Autorun | Selected | Unrelated |
| --------------- | ------- | -------: | --------: |
| Host API        | Either  |        1 |         0 |
| Ordinary editor | Off     |        1 |         0 |
| Ordinary editor | On      |        2 |         1 |
| Deferred editor | On      |        1 |         0 |

For the deferred case, run the [editor page capture test](../docs/testing-locally.md)
with `MARIMO_DEFERRED_EDITOR=1` and `MARIMO_INTEGRATION_PYTHON` pointing to
Python with the matching marimo wheel installed. Editable builds add
`(editable)` to the page version and fail the package version check.
