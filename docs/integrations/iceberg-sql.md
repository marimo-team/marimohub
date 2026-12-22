---
description: Configure a PyIceberg SQL catalog with a SQLAlchemy URI, choose a warehouse and control catalog table initialization.
---

# Store an Iceberg catalog in PostgreSQL or SQLite

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Iceberg SQL Catalog**.

Enter the SQLAlchemy URI for the PostgreSQL or SQLite database that holds
catalog metadata. The Hub encrypts this field because the URI can contain
credentials. Set the warehouse to the location of your Iceberg table data.

By default, PyIceberg initializes the catalog tables. If an administrator
already manages those tables, turn off `init_catalog_tables`. Enable
`pool_pre_ping` to check pooled connections before use.

[Load the catalog with PyIceberg](../integrations.md#iceberg-catalogs) using the integration name.

## Configuration reference

<!--@include: ../partials/integrations/iceberg_sql.md-->
