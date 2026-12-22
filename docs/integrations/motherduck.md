---
description: Store a MotherDuck token with the connection and open the configured database from Python with duckdb.connect().
---

# Connect MotherDuck to DuckDB in marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **MotherDuck**.

Name the connection `prod` and enter a MotherDuck service token. Save the
connection and start a new notebook session to use the example below.

The sandbox gets `MARIMOHUB_MOTHERDUCK_<NAME>_URL`, an `md:` connection string
to hand to `duckdb.connect()`, plus `_TOKEN` and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/motherduck/<name>.json`.

```python
import duckdb
import os

con = duckdb.connect(os.environ["MARIMOHUB_MOTHERDUCK_PROD_URL"])
```

DuckDB's own `motherduck_token` variable is lower-case, which the hub cannot
emit (rendered names are POSIX-shell-safe upper-snake only), so the token rides
in the connection string instead.

See [notebook connection settings](../integrations.md#using-an-integration-in-a-notebook) for package installation and environment variables.

## Configuration reference

<!--@include: ../partials/integrations/motherduck.md-->
