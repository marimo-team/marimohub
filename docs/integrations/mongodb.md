---
description: Choose DNS discovery or a single MongoDB host and use the connection URL with PyMongo in a marimo notebook.
---

# Connect MongoDB Atlas or a MongoDB server

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **MongoDB**.

Enter the host and select the connection scheme. For password authentication,
set the username, password and authentication database.

The sandbox gets `MARIMOHUB_MONGODB_<NAME>_URL` for `pymongo.MongoClient`, plus
`_HOST/_DATABASE/_USER/_PASSWORD` and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/mongodb/<name>.json`.

`mongodb+srv` (the default) resolves the replica-set members from DNS, which is
how Atlas and most managed deployments are addressed; it ignores the port. A
literal seed list of several members is not supported — use SRV, or point at one
member with the `mongodb` scheme.

See [notebook connection settings](../integrations.md#using-an-integration-in-a-notebook) for package installation and environment variables.

## Configuration reference

<!--@include: ../partials/integrations/mongodb.md-->
