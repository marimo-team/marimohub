---
description: Configure TLS, browse PostgreSQL schemas and open a SQLAlchemy connection from a notebook without hardcoding a password.
---

# Connect PostgreSQL to marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **PostgreSQL**.

Name the connection `prod` to use the example below. Enter the host, database,
username and password, then check the [TLS settings](#tls-and-certificates).
Select **Test connection** and save. Open a new notebook session to use the connection.

The sandbox gets `MARIMOHUB_PG_<NAME>_URL` (a SQLAlchemy-ready
`postgresql://…` URL) plus `_HOST/_PORT/_DATABASE/_USER/_PASSWORD`, and a
secret-free descriptor at `$MARIMOHUB_INTEGRATIONS_DIR/postgres/<name>.json`.

```python
import os
import sqlalchemy

engine = sqlalchemy.create_engine(os.environ["MARIMOHUB_PG_PROD_URL"])
```

## TLS and certificates

New PostgreSQL integrations default to libpq's `verify-full`, which checks both
the certificate chain and the hostname. libpq does not consult the system trust
store on its own — with no `sslrootcert` it looks for `~/.postgresql/root.crt`
and fails when that file is absent — so the rendered URL points `sslrootcert` at
the sandbox image's CA bundle (`/etc/ssl/certs/ca-certificates.crt`). A publicly
trusted server therefore verifies with no extra setup. `require` encrypts but
authenticates nothing — choose it deliberately.

That default path is correct for the Debian-based images built here. Two ways to
point it elsewhere:

- **CA path** — an absolute path to a bundle the runtime already ships. Use it
  when a custom image keeps its bundle somewhere else (RHEL/UBI:
  `/etc/pki/tls/certs/ca-bundle.crt`), or under the host-based `local` compute
  backend, where the image's path does not exist.
- **CA bundle** — paste a private CA's PEM. It is written beside the
  integration's other files and `sslrootcert` points there.

Set one or the other, not both.

**Test connection** opens a guarded native PostgreSQL connection, authenticates with the configured
credentials, applies the selected TLS policy, and runs a read-only `SELECT 1`. It is available when
`MARIMOHUB_INTEGRATIONS_PROBE` is `guarded` or `private`, independently of the data-browser rollout.
Testing `disable`, `prefer`, or `require` also requires
`MARIMOHUB_POSTGRES_ALLOW_INSECURE_TRANSPORT=on`.

## Hub data browser

Direct PostgreSQL browsing is off by default. Enable it for all compatible PostgreSQL integrations:

```bash
MARIMOHUB_POSTGRES_DATA_ACCESS=on
```

The default `metadata` mode lists user schemas, selectable relations, and columns. Full mode also
enables row previews and PostgreSQL-native Run SQL:

```bash
MARIMOHUB_DATA_BROWSER=full
```

The Node server starts one worker and one database connection for each operation. It resolves the
configured host through `MARIMOHUB_INTEGRATIONS_PROBE`, pins the approved addresses, and keeps the
configured host for TLS SNI and hostname verification. `guarded` permits public targets. `private`
also permits trusted private and loopback services. Cloudflare Workers do not install this runtime.

The hub supports `verify-ca` and `verify-full` when only the data-access switch is on. The
`disable`, `prefer`, and `require` modes need this separate deployment override:

```bash
MARIMOHUB_POSTGRES_ALLOW_INSECURE_TRANSPORT=on
```

For hub access, paste a private CA into **CA bundle**. A custom **CA path** remains available to the
notebook sandbox, but the hub cannot read sandbox image paths. Without a pasted bundle, the hub
uses Node's default trust roots. This works across supported Node platforms and does not depend on
a Linux distribution's CA path.

Run SQL uses PostgreSQL syntax. It runs one row-producing statement inside a read-only transaction
with statement, lock, idle-transaction, row, byte, and wall-clock limits. Cancellation sends a
PostgreSQL cancel request through a separately pinned socket. For TLS sessions, the cancel socket
uses the same encryption, CA, and hostname-verification policy before it sends the backend cancel
key, as supported by the
[PostgreSQL protocol](https://www.postgresql.org/docs/current/protocol-flow.html#PROTOCOL-FLOW-CANCELING-REQUESTS).
The cancel request is plaintext only for `disable` or when `prefer` falls back to plaintext.

PostgreSQL read-only transactions do not prevent every effect from a volatile user-defined
function. Create a dedicated role with only the required `CONNECT`, schema `USAGE`, and table or
view `SELECT` privileges. Do not grant write privileges or broad function execution rights to the
production browser role.

For an emergency rollback, set `MARIMOHUB_POSTGRES_DATA_ACCESS=off`. Then restart the server.
This change does not disable other data browsers. Existing notebook PostgreSQL connections remain
available.

The runtime emits `postgres_runtime.operation` counters and `postgres_runtime.duration_ms`
histograms. Labels contain only the operation and fixed outcome. Target policy, authentication,
TLS, connection, timeout, malformed-result, and worker failures use fixed messages. A rejected SQL
statement can also return its five-character SQLSTATE and a character position adjusted to the
submitted statement. It never returns PostgreSQL's provider message. Check the data-browser mode,
egress policy, role grants, TLS mode, and CA bundle for failures. The runtime does not log SQL,
hostnames, database names, relation names, credentials, or provider error bodies.

By default, `ambient_env` also exports `PGHOST`, `PGUSER`, `PGDATABASE`,
`PGPORT`, `PGPASSWORD`, and the TLS pair, which makes this connection
[discoverable in the notebook](../integrations.md#vendor-standard-variables-and-one-click-connections).
Turn it off to expose only the namespaced connection.

See [notebook connection settings](../integrations.md#using-an-integration-in-a-notebook) for package installation and environment variables.

## Configuration reference

<!--@include: ../partials/integrations/postgres.md-->
