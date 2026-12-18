# Persistence and recovery

Recovery uses the last successful save to the configured bucket. A lost sandbox can lose everything saved only to its disk.

## What is saved

| Content                                 | Persistence                                                                                        |
| --------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Notebook source and `pyproject.toml`    | Saved periodically and before normal stop. Imported notebooks retain their entrypoint paths.       |
| [Versioned folders](#versioned-folders) | Selected files are saved with the notebook, even when only a view changes.                         |
| HTML and session snapshots              | Saved when available. They may be stale; capture does not force a fresh export.                    |
| Generated files                         | Best effort at teardown in workspace mode.                See [workspace saves](#workspace-saves). |
| Kernel memory                           | Not preserved. Recovery does not resume arbitrary Python objects or running computations.          |

App, ephemeral, and remote-source sessions do not write edits back.
See [configuration](./configuration.md) for workspace limits and exclusions.

Set `MARIMOHUB_HTML_SNAPSHOTS=false` to disable automatic HTML exports in new editors.
The hub hides saved snapshots from snapshot URLs, workspace downloads, and file listings.
While snapshots are disabled, moving or deleting a directory that contains one returns `409`.
Re-enable snapshots to access retained copies. Source saves, session recovery, manual exports, and job outputs continue in either mode.

### Versioned folders

With the local editor stopped, choose **Browse files → Versioned folders**. Enter a workspace-relative folder such as `studio` or `reports/views`. Select **Preview files** and review the list before choosing **Include in versions and duplicates**. Readers can access current and future files in that folder, including hidden files. Keep credentials elsewhere.

- Select up to 16 non-overlapping folders. Selections are permanent for the notebook. Changing the Studio integration or its view root leaves the selection intact.
- Periodic saves, explicit saves and normal stops publish these files together with the entrypoint and `pyproject.toml`. A failed capture leaves the last complete version available. Fix the error and retry before stopping.
- Apps, jobs and duplicates use the saved files. Restoring an older version replaces the folders it tracked, including deletions. Folders first selected later keep their current contents.
- [Workspace limits](./editor-sessions.md#workspace-limits) apply, with a combined 64 MiB limit for selected files. Hub skips regenerable caches, `.git`, `__marimo__` and directories marked by `CACHEDIR.TAG`. A symlink or a cache tag that would hide a tracked file blocks the save.
- In **Browse files**, direct edits, copies, moves and deletions inside versioned folders create versions. Use direct writes instead of resumable uploads. Only files are tracked. Copy and move stay within versioned folders.

### Workspace saves

Set `MARIMOHUB_PERSIST_WORKSPACE` before starting the server.
[Drain persistent editors](./operations.md#upgrades) before switching modes.

- `source` saves the entry notebook, `pyproject.toml` and [versioned folders](#versioned-folders).
- `workspace` (recommended) adds best-effort capture of other files at teardown,
  subject to [limits and exclusions](./editor-sessions.md#workspace-limits).
  Periodic saves, host protocol `/save` requests and version history exclude these files.

Folder imports always use workspace capture. Anyone with notebook read access can
read captured files, including `.env` and Git metadata. Keep credentials in
[integration secrets](./integration-secrets.md).

## Shutdown and data loss

If required notebook files cannot be saved, a normal editor stop retains the sandbox.
Force stop and provider deletion can lose unsaved changes.
Workspace capture is optional: source can be saved even if generated files are not.
Hub shutdown does not save every live sandbox before exiting.

`MARIMOHUB_SESSION_SNAPSHOT_INTERVAL_SECONDS` defaults to 120; `0` disables periodic saves.
This interval is a target, not a maximum loss window. Maintenance delays and storage failures can extend it.
Shorter intervals increase capture overhead and do not protect generated files.

For durable generated data, write explicit checkpoints to object storage or a database.
Automatic directory streaming is not supported: it adds storage costs and can copy partial writes.
The teardown workspace copy is not an atomic checkpoint.

## Diagnose failed saves

Check `session_capture_incomplete` for failure codes, workspace status, and time since the prior acknowledged capture.
A null age means the session had no acknowledged capture when the attempt began. Resume failures use `session_capture_resume_failed`.

For `PUBLICATION_UNCERTAIN`, check `capture_mode`, `capture_trigger`, `failure_phase` and `publication_failure`.
At `source_publish`, `active_stop`, `ownership_lost`, `stale_head` and `version_pruned` identify rejected writes.
A `transaction_aborted` result confirms an abort. A `commit_unknown` result means storage may have committed the write despite a missing confirmation.
Investigate `metadata_corrupt` as a metadata integrity error. Treat `unknown` as unresolved. Check the durable record before assuming a retry succeeded.

Match `session_id` and, when present, `stop_attempt_id` to `session_stop_saved` for the version recorded by a successful stop.
After a deliberate retry, `previous_stop_attempt_id` links the saved stop to its predecessor.
The warning's `save_dirty_id` identifies the observed save intent. Its `publication_generation` identifies the source head read before capture.
A stop can publish the same version again with a new generation.

The session's `last_durable_capture` records the last acknowledged save and version.
`last_capture_attempt_at` records attempts only. Inspect `stop` for retained or uncertain stop outcomes.
