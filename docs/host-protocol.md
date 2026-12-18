# Host protocol

marimohub serves a subset of the [marimo host protocol](https://github.com/marimo-team/marimo/tree/main/protocols/host)
at `/api/host/v1`. This endpoint is separate from REST and MCP. Responses use protocol JSON,
RFC 9457 problem responses, and server-sent events (SSE).

## Connect

```text
URL: https://hub.example.com/api/host/v1
Authorization: Bearer <hub-token>
```

Use a personal, service-account or configured external access token. The hub checks it before
reading the body and again after the last byte. Missing or invalid credentials return `401`.

Configure the [TypeScript client](https://github.com/marimo-team/marimo/tree/main/packages/client)
with the URL and token. Remote clients have no local discovery record. On reconnect, send
`Last-Event-ID` and the original filters. Clear state on `reset`, finish the snapshot on
`ready` and close unused streams.

## Operations

All paths are relative to `/api/host/v1`.

| Operation                               | Endpoint                                               | Owner                   |
| --------------------------------------- | ------------------------------------------------------ | ----------------------- |
| Catalog stream                          | `GET /events`                                          | Hub                     |
| `notebook.create`                       | `POST /notebooks`                                      | Hub                     |
| `notebook.update`                       | `PATCH /notebooks/{id}`                                | Hub                     |
| [Dashboard outputs](#dashboard-outputs) | `GET /notebooks/{id}/jobs/{jid}/runs/{rid}/outputs`    | Hub                     |
| Editor stream                           | `GET /notebooks/{id}/events`                           | Hub and runtime         |
| `runtime.start`                         | `PUT /notebooks/{id}/runtime`                          | Hub and runtime         |
| `notebook.edit`                         | `POST /notebooks/{id}/edits`                           | Runtime                 |
| `notebook.save`                         | `POST /notebooks/{id}/save`                            | Runtime and hub storage |
| `runtime.run`                           | `POST /notebooks/{id}/runtime/runs`                    | Runtime                 |
| `runtime.cancel`                        | `DELETE /notebooks/{id}/runtime/runs/{run_id}`         | Runtime                 |
| `input.reply`                           | `POST /notebooks/{id}/runtime/inputs/{input_id}/reply` | Runtime                 |
| `runtime.execute`                       | `POST /notebooks/{id}/runtime/execute`                 | Runtime                 |
| `runtime.interrupt`                     | `POST /notebooks/{id}/runtime/interrupt`               | Runtime                 |

The `host` event lists protocol operations. Project and notebook records list the caller's
permissions. Treat notebook IDs as opaque.

### Notebook paths

Use `entry_notebook` to resolve adjacent files. For `reports/revenue.py`, a sibling
`view.json` lives at `reports/view.json`. This read-only hub field is workspace-relative,
defaults to `notebook.py` and returns `null` for unsafe paths. It never includes the Git root
or sandbox directory.

Catalog, editor, create and rename records include `entry_notebook` and `modified_at`.
Each notebook has its own workspace, so project `root` and project-relative `path` are `null`.

Create with `project_id` and `name`. Rename with `name` to keep the same ID. Supplying `path`
returns `400` on create and `501` on rename.

## Editor permissions

The hub checks role, token grants and project and notebook labels before starting an editor.
It checks again after binding the session, including on retries.
Sharing an editor never transfers its owner's permissions. Viewers cannot open the editor
stream, even with `kinds=output`.

| Operation                                                    | Required access                                                            |
| ------------------------------------------------------------ | -------------------------------------------------------------------------- |
| Read catalog                                                 | `project.read`                                                             |
| Create or rename                                             | `project.read` and `notebook.write`                                        |
| Open an editor stream, start a runtime or run existing cells | Editor or higher with `project.read`, `session.start` and `session.attach` |
| Interrupt, cancel or reply to input                          | Same editor access and an active runtime                                   |
| Execute scratch Python or edit cells                         | Editor access plus `notebook.write`                                        |
| Save                                                         | Edit access and a persistent, writable source                              |

The `run` preset lets editors run existing cells, including unsaved changes in shared sessions.
Those cells can have side effects. The `edit` preset also permits scratch Python, which can
modify workspace files. [MCP](./mcp.md) has separate execution rules.

## Dashboard outputs

The [live job](./jobs.md#follow-a-run-while-it-executes) feed uses the persistent notebook ID
and job and run IDs from Jobs. It reads rendered output from the existing run sandbox.
It cannot start compute, attach to an editor or accept mutations.

Only editors and the user who triggered the run can read output. Shared history alone is
insufficient. Viewers can follow their own runs in `applications` or `ephemeral-sandbox` mode.
Static viewers cannot subscribe. The hub rechecks access every 10 seconds and closes on
revocation, expiry or run completion.

Resume with `Last-Event-ID`. The feed ignores filters and sends only these events.

- `output` replaces the value for `output.id`. Render `output.media` (`mimetype`, `data`) or
  clear on `null`. Isolate untrusted HTML.
- `output.removed` deletes the value for `id`.
- `reset` clears state. `ready` completes the snapshot.

The feed excludes source, runtime state and credentials. It shares the live view's 4 MiB
output limit and eight followers per run per API replica.

## Runtime requests

- `runtime.run` runs notebook cells. Its body is `{ "cells": [{ "id": "c1", "etag": "..." }] }`.
  Each cell's `etag` is optional.
- `runtime.execute` runs scratch Python with `{ "code": "..." }`. Assignments stay local to the
  call, but changes to shared objects persist.
- `runtime.cancel` targets one run. `runtime.interrupt` interrupts active work and cancels queued
  runs. Both requests have no body and return `202` acknowledgements. Stream events report completion.
- Cancellation, interruption, and input replies require an existing runtime. Without one, they
  return `409 no-runtime` and start nothing.

An operation that starts a sandbox, such as `runtime.start`, waits up to 60 seconds for it to
become ready. Then it returns `503` and releases the `Idempotency-Key` claim. Retry with the same
key.

`notebook.save` writes the runtime document, then captures the session into hub storage.
Git-backed notebooks do not advertise save.

The hub does not support notebook deletion, host UI opening, or runtime stop and restart. It does
not keep runtime results or document revision history across sandbox replacement.

## Editor ownership

Shared mode reuses the existing editor sandbox. Exclusive mode keeps the current editor's
ownership, also when the deployment default changes.

If another user owns an exclusive editor, the host returns a `409` problem response of type
`urn:marimo:problem:decision-required`. Its decision has three options:

| Option      | Result                                                                        |
| ----------- | ----------------------------------------------------------------------------- |
| `cancel`    | Nothing changes. The request returns `409`.                                   |
| `takeover`  | Saves and stops the current editor, then starts a persistent editor.          |
| `temporary` | Starts or reuses your own separate sandbox. It does not save to the notebook. |

To choose, send the decision ID and option ID to `PUT /notebooks/{id}/runtime` with a new
`Idempotency-Key`:

```json
{ "decisions": { "<decision-id>": "takeover" } }
```

A decision ID binds the choice to the observed holder and activity. If either changes before
takeover, the host asks for confirmation again. Takeovers use the same authorization,
retirement, audit, and notification logic as REST. A failed save or shutdown never starts a
replacement.

A temporary runtime returns a distinct `notebook_id`. Use that ID for its stream, edits, runs,
and interrupts. Only its owner sees it in the catalog, with a `(temporary)` name suffix and no
save or rename capability. The ID includes the session ID, because the protocol requires
separate notebooks for concurrent runtimes. The ID disappears when the session ends. Requests to
it never start a replacement.

## Runtime connection

The sandbox image must support the [pinned host protocol contract](https://github.com/marimo-team/marimo/blob/ce8f85a2635fe1b79302f8b0fd9af1d7e0f85474/protocols/host/spec.md). The hub installs no dependencies.

The Python relay verifies the marimo process, discovery file ownership and permissions,
loopback address, port and API path. The discovery token stays in the sandbox. The relay
matches the exact workspace path, maps notebook IDs and prefixes runtime IDs with the
session ID. Cell IDs, run IDs, etags and code stay unchanged.

## Retries

Every mutation requires an `Idempotency-Key` of 1–256 characters. The key is scoped to the
authenticated user across all routes.

- Shared storage claims each key before work starts. A successful hub-only response expires five
  minutes after completion. For runtime-bound requests, the five-minute window starts at the
  original claim. Receipts survive API instance changes and process restarts.
- While a claim or unexpired receipt exists, a changed method, path, body, or `If-Match` value
  with the same key returns `409`.
- Concurrent identical requests share work. A concurrent request on another instance waits up to
  five seconds, plus storage latency, for a receipt. Then it returns `503`. Retry with the same
  key.
- Rejected requests release unbound keys. This includes definitive `4xx` rejections of hub-owned
  mutations. Only an unknown outcome keeps a claim.
- Runtime requests bind to a session before dispatch. Retries use that session and never start a
  replacement after a lost reply.
- Retries of `runtime.run` and `runtime.execute` can refresh the run record during the first four minutes
  after the original claim. During the final minute, retries replay an available successful
  response, including when a previous refresh stalled.
- Retries of accepted cancellations and interruptions return the original acknowledgement. They
  do not interrupt later work, even after runtime replacement.

| Claim                                                                                       | Release                                                                                                                                           |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Did not reach its mutation, for example after a crash during authorization or sandbox start | After five minutes.                                                                                                                               |
| Bound to a runtime                                                                          | Two to four minutes after the first claim. A retry re-dispatches to the same runtime with the same key. The runtime answers from its own receipt. |
| Any other dispatched claim                                                                  | Never. A crashed process or a lost hub write acknowledgement cannot prove that the mutation failed.                                               |

Before you recover a claim that never expires, inspect the notebook. A new key can duplicate the
mutation.

After a receipt expires, maintenance discards its response and retains one record per key.

Request cancellation stops the wait. It cannot terminate a dispatched sandbox command or undo an
accepted mutation. Use `runtime.cancel` to stop one run, or `runtime.interrupt` to interrupt all work.
If the original session is available, retry a cancelled save with the same key to finish storage capture.

## Streams

Catalog and editor streams accept `kinds` and return `400` for unknown kinds. Both send a
heartbeat every 15 seconds. Reconnecting with `Last-Event-ID` starts a fresh snapshot with
`reset`. Only the [dashboard feed](#dashboard-outputs) supports client cursor replay.
Streams close if the caller changes or loses access.

- **Catalog.** `kinds=host` rechecks the bearer without reading the catalog. Other subscriptions
  refresh when the catalog pointer changes or every five seconds. Polling can miss intermediate states.
- **Editor.** Use `run_id` to select a run. `kinds=output` includes `output.removed`. The hub
  supplies notebook and attachment records and tracks the upstream runtime even when filtered
  out. It rechecks access on catalog changes or every 30 seconds, including after slow reads.
- **Delivery.** The editor relay resumes upstream after each batch's last complete event.
  Live changes flush after 20 ms or at 1 MiB or 1,000 events, whichever comes first. Idle
  reads wait up to two seconds. Sandbox startup, polling and transport add latency.

If the compute adapter supports `connectExisting`, catalog discovery uses it. Other adapters
report only the runtime records that this API process already observed. Catalog snapshots can
therefore wait for connections to active runtimes. Clients share one refresh per session, with a
five-second cache between refreshes. If a connection fails, the catalog omits its runtime records
but keeps project and notebook records. Catalog requests never start a sandbox. To skip runtime
discovery, use `kinds=host,project,notebook`.

Each editor stream creates an attachment. Its `created_at` records when the stream opened.
Its `identity` is the optional `Marimo-Attachment-Identity` header value, or `null` if omitted.
Editor and catalog streams emit attachment records only when `kinds` is omitted or includes
`attachment`. Catalog streams include attachments only for notebooks the caller can see.

Attachments and catalog change correlation are local to each API process. Route all host streams to
one API instance for complete presence across clients. On Cloudflare Workers, streams can reach
different isolates, so the catalog shows only the attachments on its isolate.

## Limits

Request bodies are limited to 2 MiB. The editor relay splits batches between events.
Each event may occupy up to 8 MiB. Initial and reset snapshots must reach `ready` within
10 seconds, 12 MiB and 10,000 events. Incomplete snapshots are discarded.

Oversized requests, events or snapshots return `413`. If the stream is already open, the hub
sends `effect/httpapi/stream/failure` with the problem and closes. Reduce the output or
narrow `kinds` or `run_id` before reconnecting.

## Examples

Read the catalog:

```sh
curl -N \
  -H "Authorization: Bearer $HUB_TOKEN" \
  "$HUB_URL/api/host/v1/events"
```

Set `PROJECT_ID` to a project ID from the catalog, then create a notebook:

```sh
curl \
  -H "Authorization: Bearer $HUB_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d "{\"project_id\":\"$PROJECT_ID\",\"name\":\"Analysis\"}" \
  "$HUB_URL/api/host/v1/notebooks"
```

Use the returned notebook ID for later requests. To receive execution events, open its notebook
stream before a run.
