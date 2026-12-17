# Notebook moves

`NotebookMoveService` moves a notebook and its hidden preview runtimes between projects.
See the [user guide](../docs/organizing-projects.md#move-a-notebook-to-another-project) for prerequisites and what moves with the notebook.

## Requests

- `POST /api/v1/projects/{pid}/notebooks/{nid}/move` takes `{ "destination_project_id": "proj-…" }` and the notebook's `updated_at` in `If-Match`. The caller needs a manager or admin role, `project.read`, and `notebook.manage` in both projects. Token scopes and notebook security labels apply. The destination project or notebook must retain the source project's label restrictions.
- `DELETE …/notebooks/{nid}/move` cancels an unpublished move. It requires `project.read`, `notebook.manage`, and clearance for the notebook in the source project.

## Fence

A CAS verifies the source metadata against `If-Match` and stamps `move_id` on the notebook's
`meta.json`. Hidden runtimes carry the same fence in `preview-runtime.json`. Fenced reads raise
`MoveInProgressError` (HTTP 409, `MOVE_IN_PROGRESS`). It extends `NotFoundError` so search,
scheduling, and reconciliation skip fenced notebooks. The fence blocks new app links.
Thumbnail cleanup preserves the source image in case the move is cancelled.

The move stamps the source catalog entry with its move ID and destination. Lists expose the
destination from that snapshot. The executor then acquires the workspace mutation lease and each
job operation claim to drain writers admitted before the fence.

## Copy and publication

Each record owner copies its data. Direct destination reads return 404 until the fenced metadata
arrives, then 409 until the fence clears. Each executor stages the active local workspace in its
own directory. Destination metadata selects a completed copy, which retries reuse. Late writes
from another executor stay invisible. Abandoned directories can survive until the notebook moves
again or is hard-deleted. See [workspace storage](./bucket_spec.md#311-local-and-git-workspaces).

During a rolling deployment, wait until every hub process supports `workspace_generation` before starting or resuming moves.

A single `mutateSnapshot` CAS checks the source move stamp, transfers the catalog entry and its
job index, and sets `search_refresh` on both projects. Cancellation clears the stamp before
deleting destination objects. After publication, app links belong to the destination even if
the source project is deleted during cleanup. The executor clears the destination fence and
removes source objects, `meta.json` first.

## Leases and retries

The move record at `_system/notebook-moves/{nid}.json` advances through `preparing`, `copying`,
`published`, and `complete`. The executor renews a one-minute lease and releases it on ordinary
failure. A retry or cancellation returns 409 while another executor holds a live lease.

After lease expiry, repeat the POST to resume. Retries verify existing copies before publication.
Replaying a completed move returns its result. The next move replaces the record.
Purging the destination notebook or its project removes the completed record.
Cancellation during copying enters `cancelling`. Both cancellation and preflight rollback enter
`releasing` to clear the source fence and remove the record. Repeat the DELETE to finish either phase.

## Stuck moves

- **Preflight failed.** The move releases the notebook. Resolve the reported issue before retrying.
- **Copy interrupted.** The source list shows the notebook as moving. Resume with POST or use DELETE to restore the source. On stores with a 1,024-byte key limit, the destination prefix can make a long path exceed that limit. Cancel, shorten the path at the source, and retry. Paths accepted by folder import fit.
- **Already published.** Repeat the POST to finish cleanup. Publication closes the cancellation window.
- **Source fence without a record.** DELETE clears the orphaned fence.
- **Cleanup in flight.** Each destructive cleanup write claims the move record by CAS until storage acknowledges it. The `cleanup` field blocks takeover even after lease expiry. If the executor can no longer acknowledge the write, drain all hub writers and outstanding storage requests. Read the move record from the active metadata backend. In a single ETag CAS, remove `cleanup` and set `lease` to `null`, preserving all other fields. Restart writers. Retry DELETE for `cancelling` or `releasing`, or POST for other phases.

Finish or cancel pending moves before catalog recovery.
