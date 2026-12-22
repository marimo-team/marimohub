---
description: Choose a DynamoDB table for Iceberg metadata and set AWS credentials for catalog operations and file access.
---

# Use Amazon DynamoDB as an Iceberg catalog

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Iceberg DynamoDB Catalog**.

Set the region and the DynamoDB table that holds the catalog metadata.
The default table name is `iceberg`. Set the warehouse separately to tell
PyIceberg where to store table data.

Use ambient AWS credentials, an AWS profile or encrypted access keys for
DynamoDB. Choose unified credentials if the catalog and data files use
the same AWS identity.

[Load the catalog with PyIceberg](../integrations.md#iceberg-catalogs) using the integration name.

## Configuration reference

<!--@include: ../partials/integrations/iceberg_dynamodb.md-->
