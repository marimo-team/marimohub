---
description: Check the ClickHouse HTTP endpoint, configure the database and use clickhouse-connect or SQLAlchemy from Python.
---

# Connect ClickHouse to marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **ClickHouse**.

Enter the host and HTTP port. Set the database and credentials, then use
**Test connection** to run `SELECT version()` over HTTP.

The sandbox gets `MARIMOHUB_CLICKHOUSE_<NAME>_HOST/_PORT/_SECURE/_DATABASE/_USER/_PASSWORD`
for `clickhouse_connect.get_client()`, a `clickhouse+http://` URL for
SQLAlchemy, and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/clickhouse/<name>.json`.

See [notebook connection settings](../integrations.md#using-an-integration-in-a-notebook) for package installation and environment variables.

## Configuration reference

<!--@include: ../partials/integrations/clickhouse.md-->
