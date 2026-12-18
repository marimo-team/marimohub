# Release notes

## Unreleased

### Breaking change — workspace persistence is required

Set `MARIMOHUB_PERSIST_WORKSPACE` on every API and maintenance replica before
upgrading. Missing, blank or invalid values prevent startup.

- `source` preserves the previous behavior for deployments that omitted the setting.
  Existing `source` configurations need no changes. Editors warn authors to download
  extra files before stopping.
- [`workspace`](docs/persistence.md#workspace-saves) captures extra files at teardown
  on a best-effort basis, outside periodic saves and version history. Notebook readers
  can read captured `.env` files and Git metadata. Folder imports always use this mode.
