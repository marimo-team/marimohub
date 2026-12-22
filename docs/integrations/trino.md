---
description: Configure Trino authentication, TLS and a default catalog for Python clients and notebook connection discovery.
---

# Connect Trino to marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Trino**.

Enter the coordinator host, select the HTTP scheme and configure authentication.
Set a default catalog and schema for notebook queries.

The sandbox gets `MARIMOHUB_TRINO_<NAME>_URL` plus connection env vars and a
descriptor at `$MARIMOHUB_INTEGRATIONS_DIR/trino/<name>.json`. Supports Basic,
JWT, OAuth2, client certificates, Kerberos, GSSAPI, TLS verification, headers,
extra credentials, roles, session properties, spooling, retries, timeouts,
isolation, and compatibility options.

By default, `ambient_env` exports `TRINO_HOST`, `TRINO_USER`, `TRINO_CATALOG`,
and the rest for
[discovery](../integrations.md#vendor-standard-variables-and-one-click-connections). It needs a
default catalog, system TLS verification, and an authentication mode discovery
can express. Other configurations keep the namespaced connection and emit a
provisioning warning.

See [notebook connection settings](../integrations.md#using-an-integration-in-a-notebook) for package installation and environment variables.

## Configuration reference

<!--@include: ../partials/integrations/trino.md-->
