---
description: Set the Thrift endpoint for an Iceberg Hive catalog and configure Hive compatibility, Kerberos and user impersonation.
---

# Connect PyIceberg to a Hive Metastore

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Iceberg Hive Catalog**.

Enter the Hive Metastore Thrift URI. Set the warehouse to the default
location for Iceberg tables. Enable Hive 2 compatibility for an older
metastore that requires it.

For a Kerberos deployment, enable Kerberos and check the service name.
If the metastore requires a user and group identity (UGI), enter it in the
secret field. Configure access to the data files under storage.

[Load the catalog with PyIceberg](../integrations.md#iceberg-catalogs) using the integration name.

## Configuration reference

<!--@include: ../partials/integrations/iceberg_hive.md-->
