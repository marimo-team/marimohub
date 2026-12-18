---
description: Choose shared or exclusive ownership for persistent editor sandboxes.
---

# Editor sessions

`MARIMOHUB_EDITOR_SANDBOX_SHARING` controls who can use a notebook's persistent
editor sandbox. It applies to project editors, managers, and admins. It does not
affect viewer sessions or [notebook apps](./apps.md).

```bash
MARIMOHUB_EDITOR_SANDBOX_SHARING=shared    # default
# or
MARIMOHUB_EDITOR_SANDBOX_SHARING=exclusive
```

| Mode        | Persistent sandbox access                         | Other editors can                       | Best for                                       |
| ----------- | ------------------------------------------------- | --------------------------------------- | ---------------------------------------------- |
| `shared`    | All project editors, managers, and administrators | Attach to, stop, or restart the sandbox | Trusted teams, pair editing, and classrooms    |
| `exclusive` | One editor owns the persistent sandbox            | Start a temporary sandbox or take over  | Workflows with user-specific state or settings |

## Shared mode

`shared` keeps one persistent editor sandbox per notebook. Every editor who
opens the notebook attaches to the same marimo session. If project editors do
not trust each other, do not use this mode. marimo handles simultaneous editing,
and marimohub does not make later editors read-only.

Treat a shared sandbox as a shared login. Every attached editor can use the same
Python process, files, integration configuration, and federated credentials.
The sandbox also uses the configuration and AI identity issued to
the editor who started it. Any editor can stop or restart the sandbox, which
disconnects everyone. Saves are attributed to the editor who started the
sandbox.

## Exclusive mode

`exclusive` gives one editor the persistent sandbox. Other editors see the
owner and the connection state before they start more compute:

- **Active:** The kernel reports one or more connections.
- **Idle:** The kernel reports no connections.
- **Starting:** The sandbox is not ready.
- **Unknown:** marimohub cannot read the connection count. Treat the sandbox as
  active.

The displayed connection state can use a stored observation less than 30 seconds old.
Before a takeover, marimohub always checks live activity. If the activity changed, you must confirm the takeover again.

A second editor can start an isolated temporary sandbox or take over the
persistent sandbox. A temporary sandbox uses the normal editor compute profile.
Unlike a restricted viewer sandbox, it receives integration configuration,
federated credentials, and an AI identity for that editor.

[Session surfaces](./surfaces.md) share the sandbox's lifetime: a takeover or
teardown stops VS Code and OpenCode together with marimo.

The temporary sandbox loads a copy of the workspace. It does not save:

- notebook code or versions
- rendered output or marimo session state
- workspace files
- filesystem snapshots

Exclusive mode isolates the live sandbox, not the stored project data. Other
project editors can still read the notebook, version history, and workspace.
The mode does not create a private mount for each user.

On CoreWeave, `MARIMOHUB_COMPUTE_COREWEAVE_USER_HOME_TEMPLATE_ID` names a
sandbox template that mounts the per-user VAST directory. Persistent and
temporary editor sandboxes then expose the authenticated user's directory at
`/mnt/<lowercase-email>`; writes there outlive marimohub's notebook and
workspace lifecycle. Apps and viewer sandboxes are never created from that
template.

## Personal agent history

In a persistent exclusive editor, open Claude Code, Codex CLI, or OpenCode from the notebook
directory and use its resume picker. Workspaces mounted at `/` lack the private staging
directory required for chat history.

Hub saves chats from the agents’ default locations and the OpenCode surface on notebook saves,
OpenCode surface stops, and normal editor stops. Each user can store up to 16 MiB and 1,024
entries per notebook, outside its workspace and versions. This includes source-only deployments.

A failed chat save preserves the previous history and lets the notebook save continue.
If one chat fails to restore, Hub retains it for the next session and restores the others.
A force stop or sandbox loss can discard turns since the last save.

## What survives an editor session

If the editor shows **Source mode**, download files like `helpers.py` before stopping.
The entry notebook, `pyproject.toml` and [tracked Studio views](./persistence.md#studio-views) persist.
Folder imports always use [workspace capture](./persistence.md#workspace-saves).

## Browse and edit workspace files

**Browse files** shows the workspace with the latest saved source and [Studio views](./persistence.md#studio-views). Project editors can create, edit,
rename, copy, move, and delete files and directories there without starting a
sandbox. Viewers can browse and download only.

<figure class="doc-screenshot">
  <a href="/screenshots/workspace-files.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot: Workspace browser with a file tree and README editor (new tab)">
    <img src="/screenshots/workspace-files.png" alt="Workspace browser with a file tree and README editor" width="1062" height="390" loading="lazy" decoding="async" />
  </a>
  <figcaption>Browse the workspace and edit files beside the file list.</figcaption>
</figure>

The browser is read-only when:

- the notebook is Git-synced (`git_source`): the workspace is an immutable
  copy of the last sync;
- you are a project viewer (`viewer`);
- an editor session is running (`active_session`): the sandbox owns the files
  until it stops, so its next save does not overwrite yours.

The notebook's entrypoint (`notebook.py` unless imported with a different entry
file) and `pyproject.toml` are protected. Editing them saves a new notebook
version through the normal save path. They cannot be renamed, moved, deleted, or
replaced by a copy.

If a move fails while deleting its source, the complete destination remains.
A storage delete can complete after an error, even if the source initially
appears intact. Keep the destination copy until you have recovered the files;
do not delete it to retry the move.

### Workspace limits

| Environment variable                 | Default                     | Allowed values        |
| ------------------------------------ | --------------------------- | --------------------- |
| `MARIMOHUB_WORKSPACE_MAX_FILE_BYTES` | 26,214,400 bytes (25 MiB)   | 1 byte to 1 GiB       |
| `MARIMOHUB_WORKSPACE_MAX_BYTES`      | 104,857,600 bytes (100 MiB) | Positive safe integer |
| `MARIMOHUB_WORKSPACE_MAX_FILES`      | 1,000 files                 | Positive safe integer |

The browser reads `workspace_limits` from `/api/v1/capabilities`. The limits include the
entry notebook, `pyproject.toml` and saved marimo session. Uploads count the larger of the
saved session and its workspace copy once. Directory markers do not count.

Workspace capture skips Git hooks and caches such as `.venv/`, `__pycache__/`,
`node_modules/` and `.pytest_cache/`. Stored caches still count toward restore limits.

A regular `CACHEDIR.TAG` excludes its directory tree before limits apply. Workspace
capture deletes stored runtime files in that tree, even when the tag is at the workspace
root. It preserves published source files, protected caches and hidden HTML snapshots.
Source-only cleanup leaves tagged directories intact.

This example allows 15,000 files and 1 GiB total.
To store a full 1 GiB data file alongside the notebook and `pyproject.toml`, raise `MARIMOHUB_WORKSPACE_MAX_BYTES` above 1 GiB.

```sh
MARIMOHUB_WORKSPACE_MAX_FILE_BYTES=1073741824
MARIMOHUB_WORKSPACE_MAX_BYTES=1073741824
MARIMOHUB_WORKSPACE_MAX_FILES=15000
MARIMOHUB_PERSIST_WORKSPACE=workspace
```

| Compute backend                 | Transfer method                   | Maximum file |
| ------------------------------- | --------------------------------- | ------------ |
| Local, Docker, Podman           | Binary streams                    | 1 GiB        |
| Kubernetes, CoreWeave           | 2 MiB chunks over remote commands | 1 GiB        |
| Modal, E2B, Fargate, Cloudflare | Buffered copies                   | 64 MiB       |

Persistent storage backends stream restores and downloads.

| Storage backend              | Capture method            |
| ---------------------------- | ------------------------- |
| Filesystem                   | Atomic rename             |
| S3, R2                       | Multipart upload          |
| Azure                        | Staged blocks             |
| GCS                          | Resumable upload          |
| In-memory (development only) | Buffered, 64 MiB per file |

Configure storage cleanup for incomplete multipart uploads after controller crashes.

Workspace capture and restore stream files over 8 MiB, up to two at a time per workspace and four per controller.

With `MARIMOHUB_STORAGE_S3_DIRECT_TRANSFERS` enabled, supported sandboxes upload directly to S3. The controller checks the part size and SHA-256 via `ListParts`. A mismatch stops capture. A missing checksum or a transport failure such as a lost PUT response can trigger one retry through the controller. It confirms the signed upload was aborted, then verifies each part and the full file hash before conditional publication.

- **Required capture** fails if the files to restore, including retained caches and hidden snapshots, exceed the limits. Reduce the workspace size and retry.
- **Best-effort capture** keeps prior copies of oversized files. If a stream fails, the hub retains earlier writes and the failed file's prior copy, then skips deletions.
- **Restore** needs temporary disk space for each concurrent streamed file. It replaces the destination only after the full transfer succeeds. An incomplete restore blocks editor startup.
- **Copy, rename, buffered library reads and direct writes** allow up to 64 MiB per file. ZIP export and workspace duplication also limit the total to 100 MiB. Download larger files individually.
- Git fetches, folder and sandbox archives, and session artifacts have separate limits. [Object uploads](./data-browser.md) allow up to 5 GiB.

For files over 64 MiB, custom storage needs `getStream` plus `putStream` or `multipart`. Custom compute needs `readFileBounded`, `readFileStream` and `writeFileStream`.

To stream initial files, pass `workspaceStreams` to `createNotebook`. Each entry supplies a relative `path`, exact byte `size` and an `open()` method that returns an async iterable of byte chunks. With a requested notebook ID, each call to `open()` must return identical bytes.

### Resumable uploads

The browser uses 8 MiB parts above the single-request limit (the smaller of 25 MiB and the configured file limit).
Oversized requests return `413`. Resumable uploads that exceed workspace limits return `429`.
After a reload or connection failure, select the same file in the same tab.
The browser checks its contents and sends only missing parts. Closing the tab removes local resume information.

Parts can upload while an editor is active, but completion returns `409` and keeps the parts.
Stop the editor, then select the file again.
Completion rechecks capacity, path, and overwrite restrictions.
Use the file editor for notebook source and `pyproject.toml`.

A workspace permits 16 unfinished uploads whose declared sizes fit its configured total limit.
Uploads expire after 24 hours. Cancellation and maintenance abort native sessions or remove staged parts.
Retries of completed uploads return the saved result without another write.
If completion returns `409` for an interrupted publication, check the destination before you start another upload.
The original write can succeed even if its response is lost.
To discard saved progress, click **Restart upload** and confirm after you check the destination.

S3 and R2 workspace uploads send parts directly into a destination upload session. Saving commits the uploaded parts without another full transfer.
Other adapters stage parts and assemble them when saving.

The [workspace API](./api.md) under `/api/v1/projects/{pid}/notebooks/{nid}/workspace/` supports
resumable uploads (`uploads`), case-insensitive path search (`search?query=<text>`, up to 200 results)
and paged directory listings (`entries?path=/&limit=<n>`).

## Takeover safety

Takeover always requires confirmation. The warning identifies the current owner
and shows the connection state. After confirmation, marimohub:

1. Reserves the current owner and connection state.
2. Saves the notebook and the files allowed by `MARIMOHUB_PERSIST_WORKSPACE`.
3. Destroys the old sandbox.
4. Allows the new owner to start the replacement sandbox.

The replacement cannot start until the compute provider confirms that the old
sandbox is gone.

If the save fails, marimohub does not destroy the old sandbox or start a
replacement. If destruction fails, the editor claim remains protected and no
replacement starts. Retry the same takeover request to continue the drain.
Reconciliation can also destroy the old sandbox before the retry.

Only one retry can drain the old sandbox at a time. A recovery attempt renews
its lease every minute while it works. Concurrent requests must retry later. A
lease expires after ten minutes without a successful renewal, and an expired
holder cannot renew it. Renewal also stops after 30 minutes without progress.
Finishing notebook capture, filesystem snapshotting, or sandbox destruction
starts a new 30-minute progress window. Another API replica can then continue
recovery if the original worker stopped or its current operation is stuck.

If the requester has a temporary sandbox, it remains available until the
replacement is running. marimohub then stops that temporary sandbox and
discards its work.

An unused `requested` reservation expires after five minutes. A `draining` or
`ready` reservation does not expire automatically. These states prevent a
second persistent writer after the old sandbox is destroyed. If replacement
provisioning fails, the requester can start it again from the `ready` state.

Exclusive editors restore provider filesystem snapshots only for the same owner.
Hub keeps one filesystem snapshot per notebook. When it belongs to a private editor, apps and shared editors start from the base image and reinstall dependencies.

### Save failures and stopping

Stopping a persistent editor saves its notebook source, dependencies, and native outputs.
If the save fails, the sandbox keeps its editor claim and capacity slot. Reopen the
notebook to recover it, even after expiry. In shared mode, any project editor or
higher can recover the session. In exclusive mode, the session owner, a project
manager, or an administrator can recover it. Stopping someone else's exclusive
session does not grant access to its kernel. While a save is in progress, wait
for it to finish.

- **Retry save** captures the changes again and stops the editor if the save succeeds.
- **Keep running** leaves a running editor attached. **Leave session retained** keeps
  the sandbox for later recovery.
- **Force stop** asks for confirmation before discarding changes since the last durable save.

Restart waits for the previous editor to stop before starting its replacement.

Each capture pauses the marimo process tree, including running cells.
Periodic and explicit saves resume it after the checkpoint read. Stops keep it paused until commit.
If the checkpoint does not finish in 60 seconds, the capture fails and the processes resume.
For the stop mechanics, see
[safe session stops](https://github.com/marimo-team/marimohub/blob/main/development_docs/safe-session-stops.md).

Safe capture requires a [supported runtime](./operations.md#session-stop-and-recovery).
Unsupported runtimes remain usable but require a force stop if capture cannot be confirmed.
Safe capture does not protect against provider kills or loss of unsaved browser edits.

### Session cleanup

A persistent editor holds its claim until the provider confirms sandbox removal.
If connection probes fail for five minutes after session expiry, maintenance tries to
save the edits and stop the sandbox. A probe that finds connected editors resets the timer.
A failed save keeps the claim. Authorization expiry can still require teardown.

Maintenance retries interrupted stops and backs off after failed idle or lifetime stops.
When a connection probe or runtime check confirms sandbox removal, maintenance releases capacity and marks retained stops as `stopped`.
See [session stop and recovery](./operations.md#session-stop-and-recovery) and
[sandbox absence](https://github.com/marimo-team/marimohub/blob/main/development_docs/safe-session-stops.md#sandbox-absence).

## Changing the sharing mode

marimohub records the effective sharing mode on each editor session. A
configuration change does not change a running session.

Use a maintenance window in either of these cases:

- You change this setting.
- You upgrade from a release that does not use editor claims.

During the maintenance window:

1. Stop or drain all edit sessions.
2. Stop every old API replica.
3. Apply the setting and start the new replicas.

::: danger Do not mix replicas with different editor-claim protocols
An old replica can start a second persistent writer. A Helm restart after a
ConfigMap change does not drain editor sessions for you.
:::

## Session limits

Each temporary sandbox consumes one slot from the per-user session limit.
Attaching to a shared sandbox does not consume another slot. During a takeover,
the requester's temporary session does not block the replacement under this
limit. marimohub stops the temporary session after the replacement starts.

## Scope

This feature coordinates sandbox ownership. It does not add a conflict-free
replicated data type (CRDT), make other editors read-only, or create per-user
mounts.

## API

Clients can inspect ownership with
`GET /api/v1/projects/{pid}/notebooks/{nid}/editor-session`. In exclusive mode,
a normal create request returns `409 EDIT_SESSION_OWNED` when another editor
owns the sandbox. Send `edit_intent: "temporary"` to create a discard-only
editor sandbox. To observe startup progress, send `Accept: text/event-stream`.
See [session startup progress](./api.md#session-startup-progress).

To take over an exclusive session:

1. Read the current holder and activity from the editor-session endpoint.
2. Ask the user to confirm the displayed state.
3. Send that holder and activity to the takeover endpoint with a stable
   `takeover_id`.
4. If the endpoint returns `503`, retry the same request and `takeover_id`.
5. After takeover succeeds, create a normal editor session without
   `edit_intent`.

If the holder or activity changes, the takeover returns
`409 EDIT_SESSION_CHANGED`. Read the new state and ask the user to confirm it.
The [OpenAPI document](./api.md) defines both request bodies.
