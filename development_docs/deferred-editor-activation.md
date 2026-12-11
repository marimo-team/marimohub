# Running a cell from a saved notebook

Lazy preview supports **Start editor** today. Native **Run cell** and its keyboard
shortcut still need a handoff from the saved document to the live editor. For
deployment settings, see [Instant notebook preview](./instant-notebook-preview.md).

## Proposed handoff

```mermaid
sequenceDiagram
    actor Reader
    participant Preview as Trusted marimo shell
    participant Hub as Hub notebook page
    participant Live as Live editor
    Reader->>Preview: Run saved cell
    Preview->>Hub: Remember notebook, version and cell for this visit
    Hub->>Live: Check editor ownership and start or join
    Live-->>Preview: Ready runtime and live document
    Preview->>Live: Run matching cell with live ETag
    Live-->>Reader: Run status and outputs
```

1. **Read from storage.** The HTML export can lag the saved source. Keep its
   user-authored content in the opaque iframe. Only the trusted shell can request
   compute. Use the static backend on mount. marimo's `startWithSnapshot` also
   connects to the live transport, and the hub's notebook event stream calls
   `ensureRuntime`. Defer health checks and language-server startup until admission.
2. **Admit on user action.** Route Run through the hub before marimo waits for a
   ready runtime. Keep the pending action in the parent across iframe reloads.
   Use normal browser admission, including the takeover or temporary editor choice.
   Discard it on navigation or cancellation. A terminal can use the same flow.
   A saved widget needs a new Python object before it can accept input.
3. **Match the live cell.** The export uses the notebook ID `embedded` and
   synthetic ETags. Check the hub project, notebook and saved version, then match
   the cell ID, source, name and configuration. If the cell changed, disappeared
   or lacks visible source, let the reader choose again in the live editor.
   For dependency-sensitive runs, compare the whole source revision.
4. **Dispatch once.** Submit the live cell ID and ETag through the admitted editor.
   Keep hub bearer tokens out of the saved page.
   Overlapping clicks share one request. Admission failures allow a retry.
   If a Run times out or loses its reply, check the live editor before issuing a new Run.
   Any transport retry must use the original session and request key.

Subdomain exposure still needs a trusted preview route before the sandbox exists.

## Cold-start experiment

On marimo 0.26.1, the test captured a notebook on one server and opened it on
another. Each cell appended to a separate file. These counts include one Run
and a retry with the same key.

| Cold startup path | `runtime.auto_instantiate` | Selected cell | Unrelated cell |
| ----------------- | -------------------------- | ------------: | -------------: |
| Host API          | false or true              |             1 |              0 |
| Editor WebSocket  | false                      |             1 |              0 |
| Editor WebSocket  | true                       |             2 |              1 |

With automatic execution enabled, the editor WebSocket ran both cells on
connection. The explicit Run executed the selected cell again. For a cold
**Run cell**, skip automatic execution for that start and let marimo run the
selected cell and its dependencies. **Start editor** can honor the notebook
preference. Joining a shared editor must preserve its running kernel.

The live ETag returned HTTP 202. Reusing the same key returned the same run ID.
Changing the target under that key returned 409. Synthetic ETags, edited cells
and deleted cells returned 412. Rejected requests produced no extra writes.
For the pinned interpreter and test command, see [Testing locally](../docs/testing-locally.md).
