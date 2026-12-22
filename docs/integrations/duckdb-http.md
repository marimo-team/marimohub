---
description: Attach a remote DuckDB database as a read-only catalog in the SQL editor and configure access to the database file.
---

# Query a remote DuckDB file over HTTPS

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Remote DuckDB Database**.

The `duckdb_http` integration attaches one database file as a read-only DuckDB catalog for Run SQL.
It does not expose schema browsing or inject configuration into notebook sessions. Enable full
data browsing to use Run SQL:

```bash
MARIMOHUB_DATA_BROWSER=full
```

Configure an exact object URL:

```yaml
url: https://data.example.com/snapshots/2026-08-27/analytics.duckdb
auth:
  method: bearer_token
  token: secret
```

The URL must use HTTPS. It cannot contain embedded credentials, query parameters, a fragment,
encoded path separators or dot segments, or a trailing slash. Its normalized path must end in
`.duckdb` unless the advanced suffix override is enabled. Authentication can be `none`,
`bearer_token`, or `basic`.
Bearer tokens and Basic passwords stay in the parent process. The DuckDB worker cannot read them.

The broker authorizes only the normalized URL, not its origin, parent path, or sibling files. GET
and HEAD are the only methods. Redirects are rejected because the target would be outside the exact
object capability. The server must support single byte ranges, return valid `Content-Range` values
for 206 responses, and return one strong ETag on every successful response. Weak or missing ETags,
multipart ranges, inconsistent lengths, changed ETags, and `412 Precondition Failed` responses stop
the query. After the first response, the broker sends `If-Match` on every later request.

One query can make at most 512 remote requests, with 4 in flight, and receive at most 64 MiB in
total. One response is limited to 16 MiB. A server that ignores a GET range is accepted only when
the complete object is at most 1 MiB. The database does not need to fit in memory, but a query that
reads more than the cumulative budget fails. Keep remote databases at or below 1 GiB and test
representative scans against the 64 MiB read budget.

Publish new snapshots at new versioned paths and retain old snapshots while queries can still be
running. Replacing bytes at the same URL is safe between queries, but replacement during a query
fails the ETag precondition. A static Nginx location can preserve old files and provide ranges and
strong ETags:

```nginx
location /snapshots/ {
    alias /srv/duckdb-snapshots/;
    etag on;
    max_ranges 1;
    add_header Cache-Control "public, max-age=31536000, immutable";
}
```

Write each snapshot to a new directory before publishing its URL. Do not overwrite or delete a
snapshot until the longest possible Run SQL request has ended.

See [Run SQL](../integrations.md#run-sql) for access requirements and [remote-read errors](../integrations.md#duckdb-remote-read-errors) for troubleshooting.

## Configuration reference

<!--@include: ../partials/integrations/duckdb_http.md-->
