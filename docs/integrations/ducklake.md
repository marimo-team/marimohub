---
description: Use the SQL editor to read a DuckLake metadata catalog and restrict access to the S3 locations that hold its data files.
---

# Query DuckLake tables on Amazon S3

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **DuckLake**.

The `ducklake` integration reads one DuckDB metadata catalog and its S3 data files.
The integration is available only for Run SQL. It does not add files or variables to notebook sessions.
It has no **Test connection** action. Run a query to verify access.

The pinned DuckDB 1.4.3 extension supports DuckLake specification version `0.3`.
It does not support automatic migration. Create the metadata catalog with DuckDB 1.4.3.

Configure an immutable metadata URL and explicit S3 bounds:

```yaml
metadata:
  type: duckdb
  url: https://data.example.com/catalog/releases/42.ducklake
  auth:
    method: bearer_token
    token: secret
storage:
  scheme: s3
  endpoint: https://s3.us-east-1.amazonaws.com
  region: us-east-1
  force_virtual_addressing: true
  credentials:
    method: static
    access_key_id: secret
    secret_access_key: secret
  broker_read_locations:
    - bucket: warehouse
      prefix: ducklake/data/
snapshot:
  version: 42
```

The metadata URL uses the same exact-object policy as `duckdb_http`.
The server must return single byte ranges and one strong ETag.
The broker rejects redirects, changed objects, and sibling paths.

The S3 endpoint must be an HTTPS origin. Each read location grants one bucket prefix.
The broker rejects requests outside these locations, even if the metadata catalog contains another path.

The worker receives dummy S3 credentials. The parent broker adds the real S3 signature to approved requests.
Metadata authorization cannot enter an S3 request. S3 authorization cannot enter a metadata request.

DuckLake attaches the catalog with `READ_ONLY` and `CREATE_IF_NOT_EXISTS false`.
The integration does not set `DATA_PATH` or `OVERRIDE_DATA_PATH`.
The extension reads the data path from the metadata catalog.

Set `snapshot.version` or `snapshot.timestamp` to read a historical snapshot.
Do not set both fields. Omit both fields to read the latest snapshot.

SQLite metadata and standalone SQLite files are not supported.
The pinned SQLite extension cannot open a DuckDB-Wasm buffer registration.
This restriction prevents host-path access and accidental database creation.

See [Run SQL](../integrations.md#run-sql) for access requirements and [remote-read errors](../integrations.md#duckdb-remote-read-errors) for troubleshooting.

## Configuration reference

<!--@include: ../partials/integrations/ducklake.md-->
