---
description: Select a Glue catalog and region, then configure AWS credentials for the metastore and the files PyIceberg reads.
---

# Use AWS Glue as an Iceberg catalog

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Iceberg AWS Glue Catalog**.

Enter the AWS region and, if needed, the Glue catalog ID and endpoint.
Use ambient credentials, an AWS profile or encrypted access keys. Choose
unified credentials to use the same identity for Glue and file access.
Explicit Glue credentials override that identity for catalog calls only.

If you can list tables but cannot read them, check access to the underlying
data files as well as permissions on the Glue catalog.

[Load the catalog with PyIceberg](../integrations.md#iceberg-catalogs) using the integration name.

## Configuration reference

<!--@include: ../partials/integrations/iceberg_glue.md-->
