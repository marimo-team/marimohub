# Running a cell from a saved notebook

The lazy startup policy lets an editor read a notebook without reserving a
sandbox. The hub draft implements **Start editor**. A native **Run cell** button
has a second responsibility: after admission, it must run the cell the reader
actually selected. The following is the proposed handoff for that button.

```mermaid
sequenceDiagram
    actor Reader
    participant Hub as Hub notebook page
    participant Preview as marimo snapshot
    participant Live as Admitted editor
    Reader->>Hub: Open notebook
    Hub->>Preview: Saved document and outputs
    Reader->>Preview: Run selected cell
    Preview->>Hub: Request activation for this notebook and saved cell
    Hub->>Live: Start or join through normal editor admission
    Live-->>Hub: Live document and ready runtime
    Hub->>Live: If the target still matches, run with live ETag and request key
    Live-->>Reader: Run status and outputs
```

## Which requests can start compute?

| Action                                              | Before activation                                                                                                          |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Read source, scroll outputs, copy text, switch tabs | Read storage. Opening the notebook creates no session or editor claim.                                                     |
| Start editor                                        | Let the hub resolve sharing, ownership, capacity and startup errors.                                                       |
| Run a saved cell                                    | Proposed marimo action. Remember the selected cell through admission and submit it after validation.                       |
| Open a terminal or another live-only tool           | An explicit user gesture can reuse admission. Passive health, language-server and widget initialization must stay dormant. |
| Interact with a saved widget                        | Its Python object belonged to the old kernel. Offer to start the editor and recreate the widget before accepting input.    |

The hub's preview currently uses the last HTML export for outputs and the
current saved version for source. The export can lag the source. Its opaque
iframe can display user-authored HTML, so the trusted notebook page owns the
start control. A future native preview needs a trusted marimo shell with a
structured document. Turning arbitrary messages from the output iframe into
execution requests would give the export authority over the reader's editor.

## Where the native integration belongs

In marimo, `useNotebookReplica` follows its backend on mount. A static backend
can serve the document, but `startWithSnapshot` immediately follows the live
transport as well. Native Run also waits for a running runtime before dispatch.
Select a static backend on mount, and route an explicit Run through activation
_before_ that readiness check. Health polling and stream reconnects cannot
distinguish a reader from someone asking for compute.

In the hub, keep the intent in the parent page across a proxy iframe reload.
Bind it to the notebook and visit that created it. Recheck admission on click,
including the existing takeover or temporary-editor choice. If the user navigates,
declines admission or switches notebooks, discard the intent. If startup fails,
offer a retry. Once a run might have reached the kernel, reuse its request key
and session binding to reconcile the outcome.

The hub's host protocol already supports cell runs, but its notebook event
stream calls `ensureRuntime`. Subscribing to that stream during preview would
allocate compute. The host API also requires bearer authentication. Keep the
browser's normal authenticated session-start flow and use the admitted editor's
transport. The saved page has no need for a hub bearer credential.

## How to identify the cell

1. Bind the gesture to the hub project, notebook and saved version. marimo's
   export reader uses the synthetic notebook ID `embedded`.
2. After admission, look up the same cell ID in the live document. Compare its
   source, name and configuration. If it disappeared, changed, or its source was
   withheld, show the live editor and ask the reader to choose again. Cell order
   or a matching snippet alone can select the wrong cell. A deployment that
   requires matching dependencies should also compare the whole source revision.
3. Submit the live cell ID and ETag. The export ETag is synthesized from the cell
   ID. A concurrent edit after validation must invalidate the live ETag.
4. Coalesce overlapping clicks and preserve one idempotency key for retries of
   the same submitted run. A later intentional Run is a new operation. Runtime
   replacement or an ambiguous response must not silently replay side effects.

## What the experiment covers

The hub integration test captures a page from one marimo server, starts a
second server from identical source, reads the live cell, and runs it through
the runtime host bridge. Each cell appends a line to its own file. With marimo
0.26.1, the synthetic ETag received HTTP 412. The live ETag received HTTP 202.
A retry with the same key returned the same run ID. Reusing that key for a
different cell returned HTTP 409. Editing or deleting a cell after reading its
live ETag returned HTTP 412 on Run. None of the rejected requests executed a cell.

| Cold startup path | `runtime.auto_instantiate` | Selected cell executions after Run and retry | Unrelated cell executions |
| ----------------- | -------------------------- | -------------------------------------------: | ------------------------: |
| Host API          | false or true              |                                            1 |                         0 |
| Editor WebSocket  | false                      |                                            1 |                         0 |
| Editor WebSocket  | true                       |                                            2 |                         1 |

With automatic instantiation enabled, the editor connection runs both cells
before the first explicit Run reaches the server. The explicit request then
runs the selected cell again. Idempotency protects repeats of that request.
It cannot combine the earlier startup run with the reader's Run.

For native Run, the cold editor should accept a per-start instruction to skip
automatic execution. Once attached, submit the validated cell through normal
marimo execution so its dependencies can run. Ordinary **Start editor** can
keep the notebook's startup preference. Joining an existing shared editor must
preserve its running kernel and configuration.

The marimo client prototype separately exercises navigation, admission failure,
duplicate clicks and stale cells. If the Run reply is lost or times out, the
preview sends the reader to the live editor to verify the outcome. A failed
admission can be retried directly because Run has not been dispatched. The remaining integration is to carry the
first native button or keyboard gesture across hub admission and iframe
replacement, including when a different user already owns the editor.

The hub integration test runs with the pinned marimo interpreter as described in
[Testing locally](../docs/testing-locally.md). The lazy hub draft is stacked on
[instant notebook preview](./instant-notebook-preview.md), which currently
requires proxy exposure. The transport experiment is independent of hub
exposure. Supporting subdomain mode would also require a preview route and a
trusted activation handoff available before the sandbox's subdomain exists.
