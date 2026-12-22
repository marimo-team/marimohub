---
description: Set up a Redshift database, choose a certificate verification mode and connect through the SQLAlchemy Redshift dialect.
---

# Connect Amazon Redshift to marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Amazon Redshift**.

Enter the Redshift endpoint hostname, database, username and password.
Check the port and SSL mode before saving.

The sandbox gets `MARIMOHUB_REDSHIFT_<NAME>_URL` (a
`redshift+redshift_connector://` URL) plus the usual connection variables and a
descriptor at `$MARIMOHUB_INTEGRATIONS_DIR/redshift/<name>.json`.

Both offered SSL modes verify the chain against the driver's bundled Amazon
trust store; `verify-full` also checks the hostname. Disabling TLS is not
offered — the driver takes that as a real boolean, which a URL argument cannot
carry unambiguously.

See [notebook connection settings](../integrations.md#using-an-integration-in-a-notebook) for package installation and environment variables.

## Configuration reference

<!--@include: ../partials/integrations/redshift.md-->
