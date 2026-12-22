---
description: Run a POSIX shell script before Python dependency setup in new sessions and jobs. Check script order and startup failures.
---

# Run a shell script at notebook startup

Create a **Startup script** integration. Import a UTF-8 `.sh` file or paste its contents into **Script** (maximum 64 KiB).
Start a new session or job to apply it.

Scripts run in integration-name order after workspace and credential injection, before Python dependency setup.
Each runs as `sh -e` in a separate process, from the workspace root, with the sandbox user's permissions and environment.
Use POSIX shell syntax, or invoke `bash` explicitly. A failed script stops startup. Scripts and dependency setup share the startup timeout.

```sh
#!/bin/sh
mkdir -p assets
printf '%s\n' 'Workspace prepared' > assets/startup.txt
```

Exports and directory changes do not carry into the notebook process or other scripts.
Use an **Environment variables** integration for shared variables and secrets. Script text is stored as ordinary configuration.

The hub copies the workspace, and edits follow the normal save rules.
Scripts live outside it at `/tmp/marimohub-integrations/startup/<integration-name>.sh`.

Make scripts safe to repeat: enabled scripts run again after snapshot restore.
Disabling or deleting an integration stops future runs, but does not undo files, installed packages, or external side effects.

## Configuration reference

<!--@include: ../partials/integrations/startup_script.md-->
