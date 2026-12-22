---
description: Configure BigQuery project credentials, browse datasets and inspect tables before running a query in a notebook.
---

# Connect Google BigQuery to marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **BigQuery**.

Enter the project ID that owns the datasets. Choose ambient credentials
or supply a service account key. Set a default dataset and location if needed.

The sandbox gets `MARIMOHUB_BIGQUERY_<NAME>_URL` (a `bigquery://` URL for
`sqlalchemy-bigquery`) plus `_PROJECT_ID/_DATASET/_LOCATION`, and a descriptor
at `$MARIMOHUB_INTEGRATIONS_DIR/bigquery/<name>.json`.

A service-account key is written to a file and referenced by path — the URL
carries the path, never the key. `ambient_env` is off by default here, unlike
the storage kinds: the URL already names the key file, so leaving
`GOOGLE_APPLICATION_CREDENTIALS` to a [GCS integration](./gcs.md),
whose client reads nothing else, keeps the two from colliding. Turn it on if you
want `bigquery.Client()` with no arguments to work and no GCS integration is
claiming it.

## Hub browsing and previews

With service-account credentials, **Test connection** checks metadata access.
It reads the configured dataset, or requests one dataset when no default is set.
An empty successful listing passes. This test does not check row permissions.

The Data page lists accessible datasets, tables, columns, and partition fields.
The default dataset does not restrict this listing. IAM permissions control access.
The hub uses the standard Google token endpoint and the read-only BigQuery scope.
It does not use the server's ambient Google identity.

In full data-browser mode, **Load preview** requests up to 20 rows from a base table.
Previews use `tabledata.list` and do not create query jobs. Row access requires
`bigquery.tables.getData`. Integer and decimal values retain their exact string
representations. Nested records and repeated values retain their structure.

Views, materialized views, and external tables require **Open in notebook**.
The generated notebook runs a bounded SQL query with the selected integration.
The hub does not expose Run SQL for BigQuery.

See [notebook connection settings](../integrations.md#using-an-integration-in-a-notebook) for package installation and environment variables.

## Configuration reference

<!--@include: ../partials/integrations/bigquery.md-->
