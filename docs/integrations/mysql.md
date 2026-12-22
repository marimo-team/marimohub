---
description: Set up a MySQL or MariaDB database, verify the server certificate and connect with PyMySQL or SQLAlchemy.
---

# Connect MySQL or MariaDB to marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **MySQL**.

Enter the host, database, username and password. Use the same integration
for a MariaDB server.

The sandbox gets `MARIMOHUB_MYSQL_<NAME>_URL` (a `mysql+pymysql://` URL) plus
`_HOST/_PORT/_DATABASE/_USER/_PASSWORD`, and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/mysql/<name>.json`.

The starter passes passwords as UTF-8 bytes. It includes `pymysql[rsa]` for
servers that require RSA during `caching_sha2_password` or `sha256_password`
authentication.

By default, PyMySQL verifies the certificate chain and hostname. Paste a private
CA into **CA bundle** or set **CA path** to a file in the sandbox image.
Disabling TLS sends traffic in plaintext.

`ambient_env` requests the `MYSQL_*` names for
[discovery](../integrations.md#vendor-standard-variables-and-one-click-connections). They are
emitted only when TLS is disabled; otherwise the namespaced TLS connection stays
available and the provisioning log explains the fallback.

See [notebook connection settings](../integrations.md#using-an-integration-in-a-notebook) for package installation and environment variables.

## Configuration reference

<!--@include: ../partials/integrations/mysql.md-->
