---
description: Choose pyodbc or pymssql for SQL Server, install the right driver in the sandbox and open a SQLAlchemy connection.
---

# Connect Microsoft SQL Server to marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Microsoft SQL Server**.

Enter the host, database, username and password. Choose the Python driver
that matches the software installed in your sandbox image.

The sandbox gets `MARIMOHUB_MSSQL_<NAME>_URL` plus the usual connection
variables and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/sqlserver/<name>.json`.

The starter installs SQLAlchemy and only the configured Python driver.

- **pyodbc** (default) enables encryption and certificate verification. The
  sandbox image needs an ODBC driver manager such as unixODBC and the named
  SQL Server driver.
- **pymssql** needs no system driver and leaves encryption to FreeTDS negotiation.

During a refresh, **Open in Notebook** waits for the current driver.
**Copy Snippet** stays available. If the lookup fails, select **Retry**.

See [notebook connection settings](../integrations.md#using-an-integration-in-a-notebook) for package installation and environment variables.

## Configuration reference

<!--@include: ../partials/integrations/sqlserver.md-->
