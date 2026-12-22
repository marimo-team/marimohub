---
description: Choose Google credentials, configure Iceberg file access and check snapshot compatibility across catalogs.
---

# Connect PyIceberg to BigQuery Metastore

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Iceberg BigQuery Metastore Catalog**.

Enter the Google Cloud project ID and the warehouse location for Iceberg
tables. Use Application Default Credentials or provide encrypted service
account JSON. Configure file access independently of the metastore.

BigQuery requires `legacy-current-snapshot-id`. A catalog that disables
this setting in the same project causes a [configuration conflict](../integrations.md#failure-model).

[Load the catalog with PyIceberg](../integrations.md#iceberg-catalogs) using the integration name.

## Configuration reference

<!--@include: ../partials/integrations/iceberg_bigquery.md-->
