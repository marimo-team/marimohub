---
description: Browse Unity Catalog, preview a Databricks table and load it in a marimo notebook. Check when a read can start a warehouse.
---

# Connect a Databricks SQL warehouse

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Databricks SQL**.

Enter the workspace hostname and the HTTP path of the SQL warehouse or
cluster. Choose a personal access token or enter the OAuth client ID and
secret for a service principal. Save the connection and open **Data**.

## Notebook credentials

The sandbox gets `MARIMOHUB_DATABRICKS_<NAME>_HOST/_HTTP_PATH/_CATALOG/_SCHEMA`
for `databricks.sql.connect()`, plus the credential for the chosen method and a
descriptor at `$MARIMOHUB_INTEGRATIONS_DIR/databricks/<name>.json`. Personal
access tokens also render `_URL` for `databricks-sqlalchemy`; an OAuth service
principal cannot be expressed in a URL, so it renders `_CLIENT_ID` and
`_CLIENT_SECRET` instead.

## Check access and preview a table

**Test connection** and browsing use Unity Catalog metadata only. The test checks
the configured catalog and schema, or lists one catalog if no default is set.
A default schema requires a catalog. An empty listing passes. The test does
not check SQL permissions.

In full mode, `/sql/1.0/warehouses/<id>` enables previews and profiles for
managed and external base tables that Unity Catalog can identify. Each request
can start a stopped warehouse and incur charges, even on timeout. Accept costs
on each click or set `allow_warehouse_cost: true` on each approved API request.
Switch from **Preview** to **Profile** to inspect the same sample without
another warehouse request. Reloading either tab starts a new request.
If you’re offline, reconnect and click again.

The API caps results at 100 rows and 16 KiB. The hub requests statement
cancellation after 15 seconds. This does not stop the warehouse or cap bytes
scanned or cost.

For cluster paths, views, or larger queries, select **Open in Notebook**.
The notebook defines `load_rows()` and includes connector dependencies.
Run `rows = load_rows()` in a new cell to query the table. Each run can incur charges.
If you copy the snippet, install the dependencies yourself, including
`databricks-sdk` for OAuth. The hub's **Run SQL** action is unavailable.

See [table previews and profiles](../integrations.md#table-details) for sample limits and API options.

## Configuration reference

<!--@include: ../partials/integrations/databricks.md-->
