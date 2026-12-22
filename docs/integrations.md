---
description: Configure project and organization connections, runtime tools, environment variables, and shared agent configuration for notebook sessions.
---

# Integrations

A **project manager** can configure an integration for one project.
A [super admin](./auth.md#super-admins-marimohub_super_admins) can configure an integration for the whole organization.
Integrations supply connections, runtime tools, environment variables, shared agent configuration, and [CSS](#custom-css) or [HTML head](#html-head) content.
Supported connections include the common SQL
databases and warehouses (PostgreSQL, MySQL, SQL Server, MongoDB, ClickHouse,
Snowflake, BigQuery, Redshift, MotherDuck), query engines (Trino, Spark Connect,
Databricks SQL, Athena), PyIceberg catalogs, object storage (S3, GCS, Azure
Blob), remote DuckDB databases and DuckLake catalogs, ML platforms (Weights &
Biases, Hugging Face), [Python package registries](#package-registries) for uv
(any simple index, JFrog Artifactory, Azure Artifacts, GitLab, AWS
CodeArtifact), [remote logging](#remote-logging) (OTLP endpoints, such as
Grafana Cloud and Better Stack), and environment variables.

Each new, non-ephemeral session receives integration configuration through environment variables and files.
Notebook code reads it locally. Add each connection's listed Python requirements to the notebook dependencies.
Runtime tools, such as [marimo Studio](#marimo-studio-experimental), supply their own packages for the notebook process.

Integrations are enabled by default. Set `MARIMOHUB_INTEGRATIONS=off` to make
the routes return `404` and prevent integration configuration from being
injected into sessions.

Each configuration save creates an immutable [revision](#compare-and-restore-revisions).
Each session records the revisions it uses.

## Changes and removal

On each turn, including in existing conversations, project chat reloads
[Agent context](#agent-context) instructions and skills. It also checks
[MCP servers](#mcp-server) and [trace destinations](#opentelemetry-traces).
Changes can interrupt tool calls, trace exports or Weave feedback forwarding.

Sandbox configuration changes apply to new, non-ephemeral sessions and job runs.
Restart running workloads to apply them. Restored snapshots can retain old files and values.
Disabling or deleting an integration removes its contributions from subsequent launches, subject to the cleanup rules below.

| Contribution                                  | Where it applies                        | After disabling                                                                                             |
| --------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Environment variables and configuration files | Outside the notebook workspace          | New sandboxes omit them. Snapshots can retain old values and files unless the integration provides cleanup. |
| Runtime packages                              | Separate layer for the notebook process | Launches omit the layer, including after snapshot restores. Caches can remain.                              |
| Remote logging                                | Python server, kernels, and job exports | New launches stop exporting, including snapshot restores. Snapshots can retain the last configuration file. |
| Startup scripts                               | Before dependency setup                 | Launches stop running the script. Files and other script side effects can remain.                           |
| Custom CSS and HTML head                      | Marimo pages and HTML exports           | New launches omit them, including snapshot restores. Existing sessions and exports retain them.             |
| Agent context                                 | Outside the notebook workspace          | Restored sandboxes remove obsolete hub-managed home files.                                                  |
| Authored files                                | Notebook source and workspace           | Files remain under normal notebook persistence rules.                                                       |

A project integration overrides any [organization default](#organization-wide-integrations)
with the same name, even across kinds. Disabling it blocks inheritance. Deleting it
restores inheritance if the default is enabled, even if an admin added or renamed
the default after you opened the project list.

## Connection inventory

`GET /api/v1/integrations/inventory` lists summaries without resolving secrets
or contacting providers. Each page rechecks `integration.read` and token scope.
Tokens can list connections without `project.read`.

Organization connections appear once. Each entry in `projects` marks whether a
local connection overrides it (`shadowed: true`). Local connections remain
separate even when names match. Use `project_id` for navigation. The display
name `project_name` is limited to 256 UTF-8 bytes including a trailing `…` when shortened.

Pass `next_cursor` as `cursor` for the next page. Each request scans up to 128
candidate projects and lists up to 32 authorized projects. The scan has five
seconds and 1,000 integration head reads across all scopes, with a limit of
500 directories per scope. The organization scope counts once.

`coverage.projects_scanned` counts fully scanned projects. Only those projects
contribute to `items` and the all-pages `total`. If `coverage.partial` is true,
use `?project_id=<id>` to narrow the scan.

## Set up a missing connection

When **Data** has no connections, managers can select **Set up a connection**
to open the editor. Other members can select **Request a connection** to copy
a message for a manager. Neither action creates a setup record.

[Project chat](./ai.md#project-chat) and [MCP](./mcp.md#connection-setup) give
managers a private link valid for 15 minutes. Enter credentials only in the Hub
form. After saving, return to the conversation and ask it to continue.

If the project is full, keep the form open and retry when a slot opens. If a
save is unconfirmed, select **Check setup status** on the private link, even
after expiry. If the lookup fails, select **Retry status**. For direct saves,
check **Integrations** before starting again.

`POST /api/v1/projects/{pid}/integration-setup` returns `manager_required` with
copyable text, `direct` for managers in Data, or a private `request_id` for chat
and MCP. Submit that ID once as `setup_request_id` on
`POST /api/v1/projects/{pid}/integrations` (CLI `--setup-request-id`) with the
same account, project and kind. Recover a lost response with
`GET /api/v1/projects/{pid}/integration-setup/{request_id}`.

## Browse data

`MARIMOHUB_DATA_BROWSER=metadata` is the default: the Data page and browse API
are enabled for metadata. Set it to `full` to enable table profiles,
previews, and object downloads, or to `off` to disable browsing. Browsing
requires integrations and an integration probe that is not `off`. The default
yields silently when integrations or the probe are off; an explicit `metadata`
or `full` setting fails at startup instead.

Choose **Data** in the project sidebar or **Browse data** on the project page.
Select a connection to open `/projects/{pid}/data/{iid}`. Use **Integration settings**
to return to **Integrations**, where you can also configure connections when
browsing is off.

Viewers can read connection summaries. Editors and higher roles can browse
without a notebook session. Disabled connections and shared connections
overridden by the project show only a summary.

- **Connect** to databases such as Snowflake without selecting a table.
  [Copy a connection function or start a notebook](#using-an-integration-in-a-notebook).
  For a selected table or object, **Open in Notebook** includes the load code.
  Install the listed packages before running it.
- **Browse** catalog namespaces, tables, columns, partition fields, and snapshot
  statistics. Choose **Browse objects** for S3 and GCS buckets or Azure Blob
  containers.
- Check [possible notebook references](#table-details) in metadata or full mode.
- In full mode, preview a table or object, or load a sample profile for a table.
- **SQL** lets managers and administrators [query eligible connections](#run-sql).
  For Remote DuckDB (`duckdb_http`) and DuckLake, choose **Open SQL editor**
  without selecting a table.

Shared links restore the connection, view, and selected item if the recipient
has access. Opening a link never runs SQL. Project chat and the
[MCP data discovery tools](./mcp.md#discover-data) also support browsing.

Catalog browsing is read-only. Object stores can opt into [uploads](./data-browser.md).
Iceberg REST and ClickHouse use HTTP GET requests. Trino submits hub-generated
`SHOW`, `DESCRIBE`, and bounded `SELECT` statements. All requests use the
egress policy from `MARIMOHUB_INTEGRATIONS_PROBE`.

### Check connection capabilities

- **Kind support.** `GET /api/v1/integrations/kinds` lists possible operations in
  `data_support`. Check `browse_surfaces` and `supports_sql` for installed adapters.
  For example, S3 supports SQL even on deployments without a SQL engine.
- **Connection access.** `GET /api/v1/projects/{pid}/integrations` requires
  `integration.read`. It returns `capabilities` for data connections without
  contacting providers. Each operation has a `status`.
- **Provider details.** A live `GET /api/v1/projects/{pid}/integrations/{iid}/browse`
  updates `capabilities` and returns `surfaces` with details such as SQL dialect
  and object formats. The `supports_browse` and per-surface action flags are deprecated.

Use the operation status to decide what to offer.

- `available` means the current checks passed. The hub checks access again on use.
- `check_required` means follow `next_action`. Request the live check for
  `check_connection` or open a notebook editor for `open_editor`.
- `unavailable` includes a stable `reason` and `next_action`. For row previews,
  `missing_preview_runtime` means the deployment lacks a compatible executor.
  Iceberg REST with ambient S3 credentials requires a Python sandbox even when
  DuckDB is available. Retry `preview_runtime_unavailable` later.

**Editor credentials.** An editor or higher with `session.start` can start a
notebook that receives enabled integrations and their credentials, even if the
token lacks both `integration.read` and `integration.use`. The hub rechecks
access for the selected notebook. Ephemeral viewer sessions receive no integrations.
Personal sign-in also requires an interactive login, an exclusive editor, and an
approved provider and destination.

For a known connection, `integration.use` allows live checks and previews.
`integration.manage` allows SQL checks and queries independently. Neither grant
requires `integration.read`.

When the package set depends on the connection, the single-connection
`/browse` response includes `surfaces.notebook_requirements` for callers with
`integration.use` and an available notebook capability. For example, SQL Server
returns SQLAlchemy and the selected Python driver. Lists omit these packages.

### Catalog browsing

The hub supports Iceberg REST Catalog, Trino, ClickHouse, PostgreSQL, Databricks,
BigQuery, [Google Sheets](#google-sheets), and [Snowflake](#snowflake). PostgreSQL requires
its separate data-access switch.
Trino and Databricks use catalog → schema → table. ClickHouse uses database →
table. BigQuery lists datasets and tables within the configured project.

**Filter loaded tables** narrows the visible tree as you type. Press **Enter**
or choose **Search source** to search the selected connection, including
collapsed namespaces. Search ignores case and shows each match’s namespace
to distinguish tables with the same name. Selecting a match updates the
namespace and table in the URL without interrupting running SQL in **Query**.

If results are incomplete, try a more specific name. **Search one namespace**
searches an expanded namespace without its children. After a connection change,
expand a namespace in the new catalog before narrowing your search.

If the hub can’t verify access after a search, choose **Retry**. The table tree
and SQL editor stay hidden until the check succeeds.

`GET /api/v1/projects/{pid}/integrations/{iid}/browse/tables/search` accepts
`q` (1–256 characters), an optional `namespace`, and `limit` (default 20,
maximum 50). When `data.coverage.partial` is true, `data.coverage.reason`
explains why the search stopped.

For nested namespaces, repeat `namespace`, `parent` (namespace listing), or
`focus_namespace` (SQL completion) in order. For example, use
`namespace=sales&namespace=eu.central` or `--namespace sales --namespace eu.central`.
Encode each part separately. Dots and commas are literal. Empty parts and U+001F
are invalid. Omit `parent` to list roots or `namespace` to search the whole connection.
The TypeScript client omits empty query arrays. To scope a search, supply at least
one nonempty part. An empty array would search the entire connection.

The hub cannot browse an Iceberg REST integration that uses:

- SigV4, Google, or Entra authentication
- a custom CA or client certificate

These configurations continue to work in notebook sandboxes.

Trino browsing supports no authentication, Basic authentication, and JWT with
system TLS. OAuth2, client certificates, Kerberos, GSSAPI, and custom TLS are
sandbox-only. ClickHouse requires certificate verification when using HTTPS.
Password authentication also requires HTTPS.

Databricks metadata browsing supports personal access tokens and OAuth service
principals. BigQuery browsing requires explicit service-account credentials.
Ambient BigQuery credentials remain available in notebook sessions.

Use **Retry** after a temporary listing failure. The tree keeps loaded entries
and expanded branches. After a role or grant changes, use **Refresh** to reload
the catalog. Data clears listings and table details when access is denied.

### Table details

**Used in notebooks** shows up to 10 **possible references** by table name
in accessible project notebooks. It requires notebook code search and works
in metadata mode without reading rows. The index can miss references or
match a different connection or namespace. **Refresh** clears snippets and
rechecks access under your current role. It never reloads a preview or profile.

In full mode, **Preview** reads up to 20 rows in provider order. **Profile**
reuses that sample or lets you load statistics alone. Each reload runs a new
query and requires fresh approval on [Databricks](#databricks-sql).
Counts cover up to 50 sampled columns. Distinct counts exclude nulls, arrays
and objects. A dash means every non-null value was unsupported.

Both operations require `integration.use` and share the path prefix
`/api/v1/projects/{pid}/integrations/{iid}/browse`. If the connection changes
during a request, refresh the catalog before retrying (`409 Conflict`).

- `GET /notebooks` takes `table`, a repeated `namespace`, and
  optional `limit` (default 20, maximum 50). Matches have `integration_binding`
  set to `unverified`. Check `coverage` for index status and `partial` for omitted
  matches. The 16 KiB limit drops lower-ranked matches first.
- `POST /preview` takes `table`, a `namespace` array and optional `limit` (default
  20, maximum 100). Choose the response with `include_profile`.

| `include_profile`  | CLI flag                     | Response                              |
| ------------------ | ---------------------------- | ------------------------------------- |
| Omitted or `false` | Omit                         | Columns and rows                      |
| `true`             | `--include-profile true`     | Rows and a profile from the same read |
| `"only"`           | `--include-profile '"only"'` | Profile without raw rows              |

A profile reports `rows_sampled`, `truncated` and per-column counts. Pass
`columns` to select up to 50 names for statistics. For [Google Sheets](#google-sheets),
use positional names such as `column_1`. If the profile exceeds
16 KiB, a combined preview keeps the rows, returns statistics for the first
columns that fit and sets `profile.truncated`. A statistics-only request
returns 422 instead. Select fewer columns to retry.

### Object-store browsing

S3, GCS, and Azure Blob browsing supports these read-only operations:

- Navigate configured or accessible roots and prefixes.
- Search a bounded number of object names.
- Read metadata, tags, and version history.
- Load explicit previews and notebook snippets.
- Stream downloads through the hub.

Uploads are opt-in through `allow_write` and require manager access and write-capable integration credentials.
See [Object uploads](./data-browser.md). The browser cannot delete, restore, rename, or edit upstream metadata.

The API retains `bucket`, `key`, and `version_id` as provider-neutral compatibility fields. The UI
calls Azure roots containers. Copied and detail URIs use `s3://`, `gs://`, and `az://` respectively.

When an S3 integration sets `bucket`, the browser exposes only that bucket and does not call
`ListBuckets`. This is a user-interface scope, not an IAM restriction: notebook code still has every
permission granted to the integration credentials. Without `bucket`, the browser calls
`ListBuckets` and shows the accessible result.

Metadata mode prevents the hub from returning object bodies. Full mode permits
explicit previews and downloads. S3 authorizes `HeadObject` with the same read
actions as content. Thus, IAM cannot grant separate metadata-only HEAD access.
Grant only the actions required by the selected features:

- `s3:ListAllMyBuckets` when the integration has no configured bucket.
- `s3:ListBucket` for prefixes and bounded key-name search.
- `s3:GetObject` for current-object metadata, previews, and downloads.
- `s3:GetObjectVersion` for selected-version metadata, previews, and downloads.
- `s3:ListBucketVersions` for version history.
- `s3:GetObjectTagging` to show tags. A denied tag request does not hide other
  metadata.

Substring search is a bounded recursive S3 listing, not a persistent index or content search. The
Data page reports how many keys were scanned and whether more keys may exist. Continue the search
to scan the next bounded segment. Prefix navigation uses S3's native `Prefix` operation and is less
expensive.

Selecting an object performs metadata reads only. Content is fetched after **Load preview** or
**Download**. CSV, TSV, JSON, JSON Lines, Parquet, UTF-8 text/code/Markdown/logs, and magic-byte-
validated PNG, JPEG, GIF, and WebP files can be previewed within configured byte, row, column,
request, result, and deadline limits. HTML, SVG, PDF, archives, executables, unknown binary files,
and oversized images are never rendered inline. Truncated previews say so.

Downloads remain behind hub authorization and stream through the server. They
support one HTTP byte range and preserve ETag or version preconditions. They
also use safe attachment filenames and propagate client cancellation upstream.
The hub does not return provider credentials or presigned URLs.

The raw content endpoint is
`GET /api/v1/projects/{pid}/integrations/{iid}/browse/objects/content`. It requires `bucket` and
`key`; `version_id`, `etag`, and `inline=true` are optional. Editors and higher roles can send one
`Range: bytes=…` header and receive `200` or `206`. Pre-stream failures use the standard JSON error
envelope, including `403`, `404`, `412`, `416`, `429`, and `503` responses.

Static integration credentials are used only for that integration. S3 ambient-auth integrations use
short-lived project WIF credentials when the project enables a compatible target. The WIF storage
endpoint and integration endpoint must be the same canonical origin. Otherwise, ambient object
browsing for S3 remains unavailable unless the operator explicitly sets
`MARIMOHUB_OBJECT_BROWSER_ALLOW_SERVER_AMBIENT_CREDENTIALS=true`. That setting grants project
editors access through the control-plane AWS identity. Enable it only when that
access is intentional.

GCS service-account integrations use `storage.buckets.list` for discovery.
They use `storage.objects.list` for navigation and versions. They use
`storage.objects.get` for metadata and content. Ambient GCS uses ADC only when
the server-ambient option is enabled. Bucket discovery requires a project ID
from the integration, service-account key, ADC environment, or metadata
service. GCS generations map to `version_id`. Version history uses the native
`versions=true` listing and has no delete-marker records.

Azure supports account keys, SAS tokens, connection strings, service principals, and
`DefaultAzureCredential`. Grant container listing only when discovery is needed, blob listing for
navigation and versions, and blob read/tag permissions for metadata and content. Azure blob version
IDs map to `version_id`; accounts without Blob Versions return an empty terminal history while
current blobs remain browsable. Soft-deleted blobs are not labeled as S3 delete markers.

Server-ambient browsing gives project editors the hub control-plane identity for
each ambient provider. GCS accepts standard ADC service-account,
authorized-user, external-account, and metadata credentials. GCS external
accounts and Azure Entra tokens can expose every object that these identities
can read. Keep this option off unless that access is intentional. Provider data
traffic uses the guarded resolver. Provider SDKs manage ambient authentication.
Azure Entra traffic is limited to fixed authority hosts. All browser operations
are read-only.

Custom endpoints use the configured guarded/private integration egress policy. `guarded` rejects
private, loopback, link-local, metadata, and other reserved targets. Use `private` only when an
on-premises S3-compatible endpoint must be reachable. Every final SDK hostname, including generated
virtual-host names and retries, is resolved, checked, and pinned before transport.

Successful object previews and opened downloads create `integration.object.preview` and
`integration.object.download` audit events. Routine listing, search, and metadata navigation do not.
Object content, credentials, signed headers, and provider error text are not stored in browse
caches or audit events.

S3-compatible implementations can omit bucket discovery, tags, checksums, or
versioning. If `ListBuckets` is unavailable, configure a bucket. The Data page
shows optional features that the target or credentials do not support. For a
private endpoint timeout, make sure that the probe is set to `private`. Then
make sure that server DNS and TLS trust are correct. See the object-browser
limits in [Configuration](./configuration.md).

### Row previews

Opening **Preview** or **Profile** runs no query. Each successful sample
read creates an `integration.preview` audit event. The hub does not cache samples.

Trino, ClickHouse, and [Databricks SQL warehouses](#databricks-sql) run bounded
queries through their HTTP APIs. For integrations that supply a preview program,
the hub prefers DuckDB-Wasm when it supports the required features. Otherwise
it runs a fixed Python program in a new sandbox.

The DuckDB executor is enabled by default in full data-browser mode.

The Node server uses a worker thread. Blocking inline execution is unavailable
because a query cannot be preempted at its deadline. Each query runs in a
read-only transaction after the runtime sets its memory limit and locks configuration.
The unbrokered runtime disables external access and rejects remote Node file callbacks.

The brokered runtime supports explicit S3 storage. It requires all these values:

- no authentication, bearer-token authentication, or OAuth2 client credentials
- no access delegation
- explicit S3 storage with an origin-only endpoint, using path-style or virtual-hosted addressing
- static S3 credentials, permitted server ambient credentials, or anonymous access
- one or more guarded S3 read locations
- system TLS and default runtime options

For Iceberg REST, set **Storage** to `s3` and **Access delegation** to `none`. Add allowed
bucket prefixes under `storage.broker_read_locations`. [Server AWS credentials](#server-aws-credentials-for-sql)
require an explicit opt-in for SQL. Ambient row previews use the Python sandbox’s identity.

The worker receives no real catalog or S3 credentials.
The parent broker authorizes each request, injects credentials, checks DNS results, and pins the target socket.
Authenticated catalog, OAuth2, and S3 endpoints require HTTPS by default. Enable
`allow_insecure_transport` only for local development.

For OAuth2, the parent owns the client secret and refreshes the access token. The token endpoint
uses the configured integration egress policy. Access tokens stay in one broker session. The worker
receives only the dummy token from the generated `ATTACH` statement.

The broker also supports S3 credentials from a trusted Iceberg REST catalog. Configure this path as
follows:

```yaml
storage:
  scheme: catalog
  vended_s3:
    endpoint: https://s3.us-east-1.amazonaws.com
    region: us-east-1
    force_virtual_addressing: true
    allowed_locations:
      - bucket: warehouse
        prefix: production/
access_delegation: vended_credentials
```

Each allowed location is a maximum bound. The catalog cannot grant a sibling prefix, bucket, or
endpoint. An empty prefix grants its complete bucket.

The catalog must use HTTPS. The storage endpoint must be an HTTPS origin. The broker supports
path-style and virtual-hosted S3 requests.

The broker reads prefixes from `LoadTable` and table-credentials responses. It installs each route
before DuckDB reads an object. The parent does not store the credential values.

Only SigV4 authorization, date, payload-hash, and session-token headers enter dynamic storage
routes. These headers cannot enter catalog routes or unmatched storage routes.

GCS, Azure storage, remote signing, server-side scan responses, and worker-selected endpoints are
not supported. These configurations use the Python executor.

Bounded vended routes are available when guarded DuckDB HTTP is enabled. R2 Data Catalog routes use
a bound from the catalog URI instead of configured `allowed_locations`.

Other Iceberg configurations continue to use the sandbox executor.

Sandbox previews require `MARIMOHUB_DATA_PREVIEW_IMAGE`. The image must contain
Python, PyIceberg, and PyArrow. The compute backend must support per-sandbox
OCI image overrides. The `local`, `e2b`, `none`, and `noop` backends do not
support them.

At startup, the hub initializes DuckDB-Wasm. The first sandbox preview validates
the sandbox image's runtime dependencies. Missing or incompatible image dependencies
fail that preview request.

Each preview receives the selected integration configuration and applicable WIF
credentials. The hub limits concurrency and removes the sandbox on completion,
failure, or cancellation. If startup finishes after cancellation or timeout,
the hub retries cleanup.

### Run SQL

The `POST …/integrations/{iid}/browse/query` operation is always present in the
API contract. It returns `404` unless integrations are enabled and full data
browsing is selected:

```bash
MARIMOHUB_DATA_BROWSER=full
```

Full browsing supports OAuth2 Iceberg catalogs and [S3 object queries](#s3).
Disable an integration to revoke its access.

Only project managers and administrators can run SQL. Each request receives a
fresh DuckDB-Wasm worker, runs one statement in a read-only transaction, and is
hard-terminated at its deadline. Direct remote callbacks, automatic extension
installation, automatic extension loading, and configuration changes are disabled.
Brokered Iceberg and S3 plans can load only pinned local extensions and approved URLs.
Row, response-byte, concurrency, per-user, memory, and time limits apply.
Successful queries create an audit event that records sizes and row counts, never SQL text.

#### Server AWS credentials for SQL

Both settings default to `false`. Enable only the integration types you need and restart the server.

| Integration                  | Authentication                        | Deployment setting                                             |
| ---------------------------- | ------------------------------------- | -------------------------------------------------------------- |
| Standalone S3                | `auth.method: ambient` (default)      | `MARIMOHUB_S3_SQL_ALLOW_SERVER_AMBIENT_CREDENTIALS=true`       |
| Iceberg REST with S3 storage | `storage.credentials.method: ambient` | `MARIMOHUB_DATA_BROWSER_ALLOW_SERVER_AMBIENT_CREDENTIALS=true` |

> **Limit the server role.** Project managers choose read prefixes. They can read any bucket
> the server identity can access except `MARIMOHUB_STORAGE_S3_BUCKET`.

Use an HTTPS AWS S3 service endpoint such as `https://s3.us-east-1.amazonaws.com` and the
matching region. The region defaults to `us-east-1`. Regional, dual-stack, and FIPS endpoints work.
For bucket names containing dots, enable `path_style` for standalone S3 or leave
`storage.force_virtual_addressing` off for Iceberg REST.
Custom or bucket-qualified endpoints, access point aliases, and directory buckets are unsupported.

The parent broker uses the Node AWS SDK default credential chain and refreshes temporary keys.
Server environment keys or an AWS profile can take precedence over workload credentials.
Readiness checks configuration only. If a read fails, check the server’s credentials and permissions.

Object browsing and notebooks have separate settings. Ambient SQL uses neither project WIF
nor named integration profiles.

### Remote DuckDB database files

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

<!--@include: ./partials/integrations/duckdb_http.md-->

### DuckLake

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

<!--@include: ./partials/integrations/ducklake.md-->

### DuckDB remote-read errors

Remote-read errors include a stable code and a safe explanation. They do not include credentials,
object paths, endpoint URLs, or OAuth2 response bodies. This table lists every code returned to Run
SQL callers.

| Code                            | Action                                                                           |
| ------------------------------- | -------------------------------------------------------------------------------- |
| `capability_expired`            | Retry with a smaller query.                                                      |
| `capability_unknown`            | Retry the query. Reopen the integration if the error continues.                  |
| `credential_failed`             | Make sure that authenticated endpoints use HTTPS and credentials are valid.      |
| `dynamic_route_budget_exceeded` | Narrow the query, or configure fewer vended storage prefixes.                    |
| `header_denied`                 | Remove the unsupported header, or use the sandbox runtime.                       |
| `invalid_capability`            | Edit and re-save the integration. Contact an administrator if the error repeats. |
| `invalid_request`               | Make sure that the remote URL and headers are valid.                             |
| `method_denied`                 | Use a GET or HEAD read, or use the sandbox runtime.                              |
| `object_changed`                | Retry against an immutable versioned DuckDB URL.                                 |
| `range_invalid`                 | Configure the database server to return valid single byte ranges.                |
| `redirect_denied`               | Configure the DuckDB integration with the final exact object URL.                |
| `redirect_budget_exceeded`      | Make sure that the integration endpoint is correct.                              |
| `request_budget_exceeded`       | Narrow the query, or split it into smaller queries.                              |
| `response_budget_exceeded`      | Select fewer columns or rows.                                                    |
| `strong_etag_required`          | Configure the database server to return a strong ETag.                           |
| `target_denied`                 | Make sure that catalog redirects and `broker_read_locations` are correct.        |
| `transport_failed`              | Make sure that DNS, TLS, and the integration egress policy permit the endpoint.  |

### Scope and caching

The browse API resolves an ID in the project tier before the organization tier.
An organization integration is available from each project that inherits it.
A project integration with the same name shadows the organization integration.

Hub checks access before using cached metadata and again after reading
namespaces, tables, or schemas from a provider. It discards results if you
lose access or a project override takes effect during the read. If the
connection revision changes, the API returns `409 CONFLICT`. Retry the
request to read the current revision.

Each replica can cache namespace and table lists for one minute, table schemas
for five minutes, and object-store lists for 15 seconds. Hub skips caching for
search results, previews, tags, versions, content, and errors. **Refresh**
bypasses the cache and counts toward your rate limit.

## Using an integration in a notebook

On the **Data** page, select a Snowflake, MySQL, SQL Server, MongoDB, or Redshift
integration.

- **Open in Notebook** creates a notebook with [inline dependencies](./sandbox-image.md#inline-dependencies).
  Compatible sandboxes install the Python packages at startup.
- **Copy Snippet** copies the connection function. Paste it into a Python cell
  in an existing notebook.

If packages are missing or inline installation is unavailable, add the listed
requirements to `project.dependencies` in `pyproject.toml` and restart the sandbox.

Run the example from the first comment in a separate cell to connect. Opening
the notebook runs no queries. Credentials stay in the sandbox and out of the
notebook source.

### Connection variables and descriptors

The sections below and the add-integration form list each kind’s environment
variables, files, and **Notebook packages**. In variable names, `<NAME>` is the
uppercase instance name with hyphens replaced by underscores (`my-db` → `MY_DB`).

For enabled integrations, `MARIMOHUB_INTEGRATIONS_DIR` (default
`/tmp/marimohub-integrations`) points to the rendered files outside the
workspace. Its `manifest.json` lists instance names, kinds, config versions,
and Python requirements. Restricted viewer sandboxes receive none of these files.

The configuration tables below use dotted field paths. A `field: value`
sub-table lists fields for that selection.

Most kinds render one variable per connection field, named
`MARIMOHUB_<TOOL>_<NAME>_<FIELD>` (for example `MARIMOHUB_MYSQL_PROD_URL`),
alongside a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/<tool>/<name>.json` that mirrors the same fields.
A secret is never written into the descriptor: it appears there as
`<field>_env`, naming the variable that holds it. Notebook code can therefore
read the shape of a connection from one file without that file carrying a
credential.

### Vendor-standard variables and one-click connections

Some kinds also set the variable names their ecosystem already expects, under
the `ambient_env` switch. There are two reasons to do that:

- **Object stores and ML platforms** are reached through libraries that read
  those variables and take no connection argument — `duckdb` and `polars` expect
  `AWS_ACCESS_KEY_ID`, `wandb` expects `WANDB_API_KEY`. These default **on**;
  Weights & Biases and Hugging Face have no other channel, so they always set
  them.
- **Databases and engines** also hand notebook code an explicit URL or
  descriptor, but their discovery variables default **on**. This makes a
  compatible integration show up as a one-click connection in marimo's
  data-source panel with no code to copy.

| Kind             | What marimo looks for                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| PostgreSQL       | `PGHOST`, `PGUSER`, `PGDATABASE` — also `PGPORT`, `PGPASSWORD`, `PGSSLMODE`, `PGSSLROOTCERT`      |
| MySQL            | `MYSQL_HOST`, `MYSQL_USER`, `MYSQL_DATABASE`, `MYSQL_PASSWORD` — also `MYSQL_TCP_PORT`            |
| Trino            | `TRINO_HOST`, `TRINO_USER`, `TRINO_CATALOG` — also `TRINO_PORT`, `TRINO_PASSWORD`, `TRINO_SCHEMA` |
| PySpark          | `SPARK_REMOTE`                                                                                    |
| S3               | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` — plus region and endpoint. On by default            |
| Iceberg catalogs | the rendered `.pyiceberg.yaml`, found through `PYICEBERG_HOME`. Always set                        |

For database discovery variables, the first integration by name claims each set
of shared names. The other connections stay available through namespaced
variables and notebook snippets. The session manifest and provisioning log name
the selected and skipped integrations.

For S3, Google Cloud (GCS, BigQuery), Azure, and the ML platforms, conflicting
shared variables prevent notebook startup. To use more than one storage or
BigQuery connection, disable `ambient_env` on all but one. Namespaced settings
stay available for every connection. Weights & Biases and Hugging Face have no
`ambient_env` switch. Enable only one of each, or give them the same settings.

The integrations page warns about possible shared-variable conflicts between S3,
Google Cloud, Azure, Weights & Biases, and Hugging Face connections. The warnings
ignore disabled integrations, overridden integrations, and connections with
`ambient_env` disabled. They do not compare credentials. Unavailable integration
kinds appear as errors. Restore those kinds or disable the affected integrations
before you start notebooks. Connection tests check connectivity, not conflicts
between integrations.

[Workload identity federation](./workload-identity-federation.md) injects `AWS_*`
for the session's own bucket. Hub-injected variables take precedence over integrations.

Two combinations fall back to the namespaced connection instead of advertising a
connection that is weaker than the one you configured:

- **MySQL with TLS on.** The discovered connection is a PyMySQL URL with no TLS
  arguments, and PyMySQL reads none from the environment, so it would be a
  plaintext path to a server this integration requires TLS for.
- **Trino with anything but Basic-over-HTTPS or no-auth-over-HTTP.** Discovery
  cannot express JWT, OAuth2, Kerberos, or certificate authentication, so the
  suggested connection could not authenticate.

These fallbacks do not block session creation and emit a provisioning warning.
PostgreSQL has no such caveat: libpq reads `PGSSLMODE` and `PGSSLROOTCERT` for
any parameter the caller leaves unset, so a discovered connection verifies
exactly like the rendered URL.

## PostgreSQL

The sandbox gets `MARIMOHUB_PG_<NAME>_URL` (a SQLAlchemy-ready
`postgresql://…` URL) plus `_HOST/_PORT/_DATABASE/_USER/_PASSWORD`, and a
secret-free descriptor at `$MARIMOHUB_INTEGRATIONS_DIR/postgres/<name>.json`.

```python
import os
import sqlalchemy

engine = sqlalchemy.create_engine(os.environ["MARIMOHUB_PG_PROD_URL"])
```

### TLS and certificates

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

### Hub data browser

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
[discoverable in the notebook](#vendor-standard-variables-and-one-click-connections).
Turn it off to expose only the namespaced connection.

<!--@include: ./partials/integrations/postgres.md-->

## MySQL

The sandbox gets `MARIMOHUB_MYSQL_<NAME>_URL` (a `mysql+pymysql://` URL) plus
`_HOST/_PORT/_DATABASE/_USER/_PASSWORD`, and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/mysql/<name>.json`. Works with MariaDB too.

The starter passes passwords as UTF-8 bytes. It includes `pymysql[rsa]` for
servers that require RSA during `caching_sha2_password` or `sha256_password`
authentication.

By default, PyMySQL verifies the certificate chain and hostname. Paste a private
CA into **CA bundle** or set **CA path** to a file in the sandbox image.
Disabling TLS sends traffic in plaintext.

`ambient_env` requests the `MYSQL_*` names for
[discovery](#vendor-standard-variables-and-one-click-connections). They are
emitted only when TLS is disabled; otherwise the namespaced TLS connection stays
available and the provisioning log explains the fallback.

<!--@include: ./partials/integrations/mysql.md-->

## Microsoft SQL Server

The sandbox gets `MARIMOHUB_MSSQL_<NAME>_URL` plus the usual connection
variables and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/sqlserver/<name>.json`.

The starter installs SQLAlchemy and only the configured Python driver.

- **pyodbc** (default) enables encryption and certificate verification. The
  sandbox image needs an ODBC driver manager such as unixODBC and the named
  SQL Server driver.
- **pymssql** needs no system driver and leaves encryption to FreeTDS negotiation.

During a refresh, **Open in Notebook** waits for the current driver.
**Copy Snippet** stays available. If the lookup fails, select **Retry**.

<!--@include: ./partials/integrations/sqlserver.md-->

## MongoDB

The sandbox gets `MARIMOHUB_MONGODB_<NAME>_URL` for `pymongo.MongoClient`, plus
`_HOST/_DATABASE/_USER/_PASSWORD` and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/mongodb/<name>.json`.

`mongodb+srv` (the default) resolves the replica-set members from DNS, which is
how Atlas and most managed deployments are addressed; it ignores the port. A
literal seed list of several members is not supported — use SRV, or point at one
member with the `mongodb` scheme.

<!--@include: ./partials/integrations/mongodb.md-->

## ClickHouse

The sandbox gets `MARIMOHUB_CLICKHOUSE_<NAME>_HOST/_PORT/_SECURE/_DATABASE/_USER/_PASSWORD`
for `clickhouse_connect.get_client()`, a `clickhouse+http://` URL for
SQLAlchemy, and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/clickhouse/<name>.json`. **Test** probes the HTTP
interface with `SELECT version()`.

<!--@include: ./partials/integrations/clickhouse.md-->

## Snowflake

Use an account identifier such as `myorg-account1` or `myorg-account1.privatelink`.
Private addresses require `MARIMOHUB_INTEGRATIONS_PROBE=private`. Snowflake
uppercases unquoted role and database names. Use double quotes to preserve case,
for example `"Sales Reader"`. The [role header](https://docs.snowflake.com/en/developer-guide/snowflake-rest-api/setting-context)
accepts printable ASCII.

**Test connection** and **Browse** require OAuth. Both use metadata requests
without submitting SQL or starting a warehouse.

- **Test connection** checks the account, then the role and exact database name
  if configured. Each check counts toward the limit of 10 requests per minute.
- **Data** and MCP list [databases](https://docs.snowflake.com/en/developer-guide/snowflake-rest-api/reference/database),
  schemas, [tables and columns](https://docs.snowflake.com/en/developer-guide/snowflake-rest-api/reference/table)
  visible to the selected role or the token's default role. The default database
  does not restrict browsing. Row previews and the hub SQL editor are unavailable.

**Running a notebook query can resume a warehouse and [consume credits](https://docs.snowflake.com/en/user-guide/cost-understanding-compute).**
Select a table and choose **Open in Notebook** or **Copy Snippet**. The code
defines `load_table()` without connecting. Install `snowflake-connector-python`
and uncomment `rows = load_table()` to fetch up to 100 rows. The row limit does
not cap costs.

The notebook starter supports OAuth, passwords, and PKCS#8 key pairs. Verify the
user, schema, and warehouse access in a notebook. The sandbox provides
`MARIMOHUB_SNOWFLAKE_<NAME>_ACCOUNT/_USER/_WAREHOUSE/_DATABASE/_SCHEMA/_ROLE`
and `$MARIMOHUB_INTEGRATIONS_DIR/snowflake/<name>.json`. Password connections
also provide `_URL` for `snowflake-sqlalchemy`. For key pairs, `_PRIVATE_KEY_PATH`
points to the key file beside the descriptor.

<!--@include: ./partials/integrations/snowflake.md-->

## Google Sheets

Enable the Google Sheets API and share the spreadsheet with a dedicated service
account's `client_email` as a **Viewer**. Enter the spreadsheet ID from the URL
(between `/d/` and `/edit`) and the account's JSON key. Limit the account to this
spreadsheet because notebook code can use all permissions granted to the key.

**Test connection** checks access without listing Drive or reading cells.
In **Data**, select a grid tab. If the tab is renamed or deleted, choose another
tab from the refreshed list. After restoring access, click **Refresh**.
In full browsing mode, **Preview range** reads columns A–Z and up to 100 rows
below the header. Hub preserves blank cells and duplicate headers, displays
formatted values from Sheets, and treats formula-like text as plain text.
Because Sheets headers contain cell data, [profiles](#table-details) use
`column_1`, `column_2`, and so on for both selection and output.

**Open in Notebook** reads `A1:Z101` on the selected tab using the read-only
Sheets scope, regardless of the preview size.

<!--@include: ./partials/integrations/google_sheets.md-->

## BigQuery

The sandbox gets `MARIMOHUB_BIGQUERY_<NAME>_URL` (a `bigquery://` URL for
`sqlalchemy-bigquery`) plus `_PROJECT_ID/_DATASET/_LOCATION`, and a descriptor
at `$MARIMOHUB_INTEGRATIONS_DIR/bigquery/<name>.json`.

A service-account key is written to a file and referenced by path — the URL
carries the path, never the key. `ambient_env` is off by default here, unlike
the storage kinds: the URL already names the key file, so leaving
`GOOGLE_APPLICATION_CREDENTIALS` to a [GCS integration](#google-cloud-storage),
whose client reads nothing else, keeps the two from colliding. Turn it on if you
want `bigquery.Client()` with no arguments to work and no GCS integration is
claiming it.

<!--@include: ./partials/integrations/bigquery.md-->

### Hub browsing and previews

With service-account credentials, **Test connection** checks metadata access.
It reads the configured dataset, or requests one dataset when no default is set.
An empty successful listing passes. This test does not check row permissions.

The Data page lists accessible datasets, tables, columns, and partition fields.
The default dataset does not restrict this listing. IAM permissions control access.
The hub uses the standard Google token endpoint and the read-only BigQuery scope.
It does not use the server's ambient Google identity.

In full data-browser mode, **Load preview** requests up to 20 rows from a base table.
Previews use `tabledata.list` and do not create query jobs. Row access requires
`bigquery.tables.getData`. Integer and decimal values retain their exact string
representations. Nested records and repeated values retain their structure.

Views, materialized views, and external tables require **Open in notebook**.
The generated notebook runs a bounded SQL query with the selected integration.
The hub does not expose Run SQL for BigQuery.

## Amazon Redshift

The sandbox gets `MARIMOHUB_REDSHIFT_<NAME>_URL` (a
`redshift+redshift_connector://` URL) plus the usual connection variables and a
descriptor at `$MARIMOHUB_INTEGRATIONS_DIR/redshift/<name>.json`.

Both offered SSL modes verify the chain against the driver's bundled Amazon
trust store; `verify-full` also checks the hostname. Disabling TLS is not
offered — the driver takes that as a real boolean, which a URL argument cannot
carry unambiguously.

<!--@include: ./partials/integrations/redshift.md-->

## MotherDuck

The sandbox gets `MARIMOHUB_MOTHERDUCK_<NAME>_URL`, an `md:` connection string
to hand to `duckdb.connect()`, plus `_TOKEN` and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/motherduck/<name>.json`.

```python
import duckdb
import os

con = duckdb.connect(os.environ["MARIMOHUB_MOTHERDUCK_PROD_URL"])
```

DuckDB's own `motherduck_token` variable is lower-case, which the hub cannot
emit (rendered names are POSIX-shell-safe upper-snake only), so the token rides
in the connection string instead.

<!--@include: ./partials/integrations/motherduck.md-->

## Iceberg catalogs

All Iceberg kinds are written into
`$MARIMOHUB_INTEGRATIONS_DIR/.pyiceberg.yaml`; `PYICEBERG_HOME` points there,
so `pyiceberg.catalog.load_catalog("<name>")` works directly:

```python
from pyiceberg.catalog import load_catalog

catalog = load_catalog("prod")
```

The typed storage selector (`storage.scheme`) covers catalog-provided
credentials, S3/compatible stores, GCS, ADLS, HDFS, and Hugging Face.
Process-wide worker/compatibility settings and PyArrow read behavior are also
typed. Non-secret PyIceberg options that are not first-class fields remain
available through `extra_properties`; credential-shaped keys are rejected there
so secrets cannot bypass encryption.

PyIceberg's in-memory catalog is intentionally not an integration kind: the
official documentation describes it as non-concurrent test/demo state, so it
cannot serve as a reusable project data source. Custom catalog implementations
and custom REST authentication managers are also excluded because accepting an
arbitrary Python class path would turn configuration into code loading. A few
PyIceberg settings apply to the whole process rather than one catalog; see the
[failure model](#failure-model) for how conflicting values are handled.

### Iceberg REST Catalog

Connects to an Iceberg REST catalog such as Polaris, Unity, Gravitino, or Glue.
Supports no auth, bearer tokens, Basic, OAuth2 client credentials, personal OAuth device sign-in, AWS SigV4,
Google ADC/service accounts, and Entra; REST/TLS tuning; access delegation; and
the documented remote FileIO families.

#### Personal sign-in for Iceberg REST and Spark Connect

With `auth.method: oauth2_device_code`, the notebook uses the account the editor
approves at the data provider. The catalog or Spark gateway must enforce that
account's permissions.

Set `MARIMOHUB_PERSONAL_OAUTH_PROFILES` to choose who approves the provider and destination.

| Value                  | Who chooses                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- |
| Unset, blank or `[]`   | Personal sign-in is disabled.                                                                              |
| `*`                    | Project managers choose the provider, OAuth client, scopes and catalog or gateway that receives the token. |
| JSON array of profiles | The operator pins these choices and the allowed verification sites.                                        |

Use `*` only if you trust project managers to make these choices for editors.
A manager can pair a genuine identity provider with a destination they control.
Approving the code at that provider then lets the destination receive the editor's token.
The terminal shows the full HTTPS verification URL, which can use a different host from the device endpoint.

Both modes require a public client that supports the device authorization grant.
The helper rejects `offline_access` and caches access tokens for at most one hour.
For pinned profiles, this example approves a catalog at `https://catalog.example.com/api`.

```json
[
	{
		"clientId": "notebook-client",
		"deviceEndpoint": "https://id.example.com/oauth/device",
		"tokenEndpoint": "https://id.example.com/oauth/token",
		"resourceOrigin": "https://catalog.example.com",
		"verificationOrigins": ["https://id.example.com"],
		"scope": "catalog"
	}
]
```

For a pinned profile, match `auth.client_id`, `auth.device_authorization_endpoint`,
`auth.token_endpoint`, and any `scope`, `resource` or `audience` to the profile exactly.
For Spark, set `resourceOrigin` to the gateway's HTTPS origin, including its port.
If Spark reads Iceberg tables, configure the cluster to pass the user's identity to the catalog.

Personal Iceberg connections request `vended_credentials` and reject remote S3 signing.
If the catalog omits storage credentials, PyIceberg can use the editor's credentials.
For table-scoped access, configure the catalog to supply table-scoped credentials and keep broader storage credentials out of the editor.

Personal sign-in requires a Hub user session and a persistent or temporary
editor with `MARIMOHUB_EDITOR_SANDBOX_SHARING=exclusive`.

| Exposure                              | Required configuration                                                                                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Proxy (Node)                          | Route editor traffic through the trusted Hub proxy. Native kernel authentication is optional.                                                                                                                |
| Subdomain (Node or Cloudflare Worker) | Serve the kernel over HTTPS. If native kernel authentication is off or VS Code or OpenCode is enabled (even on demand), restrict ingress to the owner and set `MARIMOHUB_PERSONAL_OAUTH_OWNER_INGRESS=true`. |

Shared editors, viewers, apps, previews, jobs, API tokens and service accounts
cannot use personal sign-in. Hub browsing, previews and Run SQL cannot use the
notebook's grant. An API token cannot attach to an existing personal OAuth editor, even for the same user. Restart the editor after changing the integration or profile.

1. Install `pyiceberg` or `pyspark[connect]` in the notebook environment. Run
   the line for your integration below, using its name in your project.
2. Run the command from the cell in the same editor's terminal. Keep the
   terminal open while you visit the displayed site and approve the code.
3. Rerun the cell within 90 seconds of approval. Sign in again after token
   expiry or a kernel restart.

```python
from marimohub.personal_oauth import connect

catalog = connect("iceberg_rest", "analytics")
spark = connect("pyspark", "compute")
```

Notebook code can use the grant, and other project members can see saved
outputs. The provider controls token revocation after Hub logout or editor shutdown.

<!--@include: ./partials/integrations/iceberg_rest.md-->

### Iceberg SQL Catalog

Stores catalog metadata in PostgreSQL or SQLite, with SQLAlchemy
initialization, liveness, and logging options. The SQLAlchemy URI is encrypted
because it commonly embeds credentials.

<!--@include: ./partials/integrations/iceberg_sql.md-->

### Iceberg Hive Catalog

Connects PyIceberg to a Hive Metastore over Thrift, with Hive 2 compatibility,
Kerberos, and UGI options.

<!--@include: ./partials/integrations/iceberg_hive.md-->

### Iceberg AWS Glue Catalog

Uses AWS Glue as the metastore, with catalog/account/endpoint/retry
configuration and ambient, profile, encrypted static, or shared
catalog/FileIO AWS credentials.

<!--@include: ./partials/integrations/iceberg_glue.md-->

### Iceberg DynamoDB Catalog

Uses an AWS DynamoDB table as the catalog, with the same ambient, profile,
encrypted static, or shared catalog/FileIO AWS credential choices.

<!--@include: ./partials/integrations/iceberg_dynamodb.md-->

### Iceberg BigQuery Metastore

Uses Google BigQuery as the metastore, with ADC or encrypted service-account
JSON and independent FileIO configuration. BigQuery requires
`legacy-current-snapshot-id`, so it cannot share a project with a catalog that
disables it (see the [failure model](#failure-model)).

<!--@include: ./partials/integrations/iceberg_bigquery.md-->

## Trino

The sandbox gets `MARIMOHUB_TRINO_<NAME>_URL` plus connection env vars and a
descriptor at `$MARIMOHUB_INTEGRATIONS_DIR/trino/<name>.json`. Supports Basic,
JWT, OAuth2, client certificates, Kerberos, GSSAPI, TLS verification, headers,
extra credentials, roles, session properties, spooling, retries, timeouts,
isolation, and compatibility options.

By default, `ambient_env` exports `TRINO_HOST`, `TRINO_USER`, `TRINO_CATALOG`,
and the rest for
[discovery](#vendor-standard-variables-and-one-click-connections). It needs a
default catalog, system TLS verification, and an authentication mode discovery
can express. Other configurations keep the namespaced connection and emit a
provisioning warning.

<!--@include: ./partials/integrations/trino.md-->

## PySpark (Spark Connect)

For per-user access, follow [personal sign-in for Spark Connect](#personal-sign-in-for-iceberg-rest-and-spark-connect).

With token authentication or no authentication, pass `MARIMOHUB_PYSPARK_<NAME>_REMOTE`
to `SparkSession.builder.remote()`. Apply the settings from `pyspark/<name>.json`
before calling `getOrCreate()`. Token authentication also sets the named `_TOKEN`
variable. The integration supports a user ID, gRPC keepalive and metadata, and
plain or encrypted Spark settings. Provision the Spark cluster separately.

By default, `ambient_env` also exports `SPARK_REMOTE` for
[marimo discovery](#vendor-standard-variables-and-one-click-connections) and
`SparkSession.builder.getOrCreate()`.

**Test** verifies DNS, TCP reachability, and the TLS handshake when enabled. It
does not create a Spark session or validate authentication and Spark configuration.

<!--@include: ./partials/integrations/pyspark.md-->

## Databricks SQL

The sandbox gets `MARIMOHUB_DATABRICKS_<NAME>_HOST/_HTTP_PATH/_CATALOG/_SCHEMA`
for `databricks.sql.connect()`, plus the credential for the chosen method and a
descriptor at `$MARIMOHUB_INTEGRATIONS_DIR/databricks/<name>.json`. Personal
access tokens also render `_URL` for `databricks-sqlalchemy`; an OAuth service
principal cannot be expressed in a URL, so it renders `_CLIENT_ID` and
`_CLIENT_SECRET` instead.

**Test connection** and browsing use Unity Catalog metadata only. The test checks
the configured catalog and schema, or lists one catalog if no default is set.
A default schema requires a catalog. An empty listing passes. The test does
not check SQL permissions.

In full mode, `/sql/1.0/warehouses/<id>` enables previews and profiles for
managed and external base tables that Unity Catalog can identify. Each request
can start a stopped warehouse and incur charges, even on timeout. Accept costs
on each click or set `allow_warehouse_cost: true` on each approved API request.
If you’re offline, reconnect and click again.

The API caps results at 100 rows and 16 KiB. The hub requests statement
cancellation after 15 seconds. This does not stop the warehouse or cap bytes
scanned or cost.

For cluster paths, views, or larger queries, select **Open in Notebook**.
The notebook defines `load_rows()` and includes connector dependencies.
Run `rows = load_rows()` in a new cell to query the table. Each run can incur charges.
If you copy the snippet, install the dependencies yourself, including
`databricks-sdk` for OAuth. The hub's **Run SQL** action is unavailable.

<!--@include: ./partials/integrations/databricks.md-->

## Amazon Athena

The sandbox gets `MARIMOHUB_ATHENA_<NAME>_URL` for PyAthena's SQLAlchemy
dialect, plus `_REGION/_DATABASE/_WORKGROUP/_CATALOG/_S3_STAGING_DIR` and a
descriptor at `$MARIMOHUB_INTEGRATIONS_DIR/athena/<name>.json`. Athena writes
query results to the staging prefix, so the credentials need write access to it.

With ambient credentials the URL keeps PyAthena's empty userinfo (`://:@`),
which is what makes the driver fall through to boto3's provider chain — an
instance profile, or an [S3 integration](#s3) that claims the ambient AWS
variables.

<!--@include: ./partials/integrations/athena.md-->

## Object storage

These kinds carry no query engine. They configure the credentials that `duckdb`,
`polars`, `pandas`, and the `fsspec` family use to read objects directly, and
they are how an Iceberg or Athena setup gets access to the data files behind its
metadata. See
[vendor-standard variables](#vendor-standard-variables-and-one-click-connections) for what `ambient_env`
claims and how collisions are reported.

### S3

The sandbox gets `MARIMOHUB_S3_<NAME>_BUCKET/_REGION/_ENDPOINT_URL/_ADDRESSING_STYLE`
plus static credentials when configured, and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/s3/<name>.json`. With `ambient_env` on it also sets
`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_REGION`,
`AWS_DEFAULT_REGION`, and `AWS_ENDPOINT_URL_S3`.

`AWS_ENDPOINT_URL_S3` applies only to S3. Other AWS services keep their own endpoints.
With `ambient_env` and `path_style` enabled, boto3 reads the addressing style from
a generated file through `AWS_CONFIG_FILE`. This variable overrides the default
AWS config file. Identical generated AWS config files do not conflict, even when
their paths differ.

Works with MinIO, Cloudflare R2, Ceph, and other S3-compatible stores: set the
endpoint and, for most of them, path-style addressing.

#### Query an S3 file

Choose **Objects** on the S3 connection page. With Run SQL enabled, managers and
administrators can choose **Open in SQL** or **Copy SQL** on a current CSV, TSV
or Parquet file.
In **Query**, choose **Browse S3 files** or type an exact path without listing
access. Double apostrophes in paths. Wildcards and historical versions are unsupported.

**Insert** adds SQL above your draft. **Cancel** preserves it. Only **Run** executes the draft.

- **Inspect columns** reads one file through the audited broker and infers CSV
  and TSV types. Click a column or use completions to insert its quoted name.
  Inspection requires metadata access and an ETag. Results expire in five minutes.
  **Refresh columns** rereads the file.
- **Managed AI** receives your instruction, column types and Parquet column names.
  CSV and TSV headers may contain data, so use the displayed aliases (`column_1`,
  `column_2`, …) in your instruction. For revisions the hub sends the current
  or selected simple `SELECT` with those aliases and `selected_file` in place
  of the reader. The hub restores names and paths locally. Keep sensitive data
  out of instructions. Clear the editor to start fresh.
- **Query selected files** combines up to 32 files of one format in one bucket.
  Columns match by name. Missing values become `NULL`. Filename and partition
  columns are never added.
- **List CSV**, **List TSV** and **List Parquet** include subfolders. Review matches
  and exclusions. Narrow the folder above 16 pages, 512 entries or 32 matches.
  **Run** reads current objects at the listed paths. List again for new files.

Inspection allows 256 columns and 16 KiB of metadata. SQL is limited to 32 KiB.
Incompatible types, missing files, denied paths or exceeding 512 requests or
64 MiB can fail the whole query.

Use `read_json_auto` for JSON arrays and newline-delimited records (JSONL or NDJSON).

```sql
SELECT * FROM read_parquet('s3://<bucket>/<prefix>/file.parquet', hive_partitioning = false) LIMIT 100;
SELECT * FROM read_csv_auto('s3://<bucket>/<prefix>/file.csv', hive_partitioning = false) LIMIT 100;
SELECT * FROM read_csv_auto('s3://<bucket>/<prefix>/file.tsv', delim = '\t', hive_partitioning = false) LIMIT 100;
SELECT * FROM read_json_auto('s3://<bucket>/<prefix>/events.jsonl') LIMIT 100;
```

Run SQL requires an explicit endpoint and at least one bucket prefix in
`broker_read_locations`. The default bucket grants no SQL access.
Choose one authentication method. There is no fallback.

- **Ambient** (default) requires the [standalone S3 opt-in](#server-aws-credentials-for-sql).
- **Static** uses the configured keys over HTTPS. Enable `allow_insecure_transport` only for local development.
- **Anonymous** sends unsigned requests for public data and allows HTTP.

The broker permits only `GET` and `HEAD`. Browsing and downloading files do not grant SQL
access. For a denied path, review **Broker read locations** in the integration settings or ask
an organization administrator for shared integrations. If S3 rejects an approved path, check
the key and S3 permissions.

<!--@include: ./partials/integrations/s3.md-->

### Google Cloud Storage

The sandbox gets `MARIMOHUB_GCS_<NAME>_BUCKET/_PROJECT_ID/_CREDENTIALS_PATH` and
a descriptor at `$MARIMOHUB_INTEGRATIONS_DIR/gcs/<name>.json`. A service-account
key is written to a file; with `ambient_env` on, `GOOGLE_APPLICATION_CREDENTIALS`
and `GOOGLE_CLOUD_PROJECT` point at it, which is what `gcsfs` and
`google-cloud-storage` read.

<!--@include: ./partials/integrations/gcs.md-->

### Azure Blob Storage

The sandbox gets `MARIMOHUB_AZURE_<NAME>_ACCOUNT_NAME/_ACCOUNT_URL/_CONTAINER`
plus the credential for the chosen method, and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/azure/<name>.json`. With `ambient_env` on it sets
the `AZURE_STORAGE_*` names `adlfs` reads, and a service principal's
`AZURE_TENANT_ID`/`AZURE_CLIENT_ID`/`AZURE_CLIENT_SECRET` for
`DefaultAzureCredential`.

<!--@include: ./partials/integrations/azure_blob.md-->

## Weights & Biases

Sets `WANDB_API_KEY`, `WANDB_BASE_URL`, `WANDB_ENTITY`, `WANDB_PROJECT`, and
`WANDB_MODE`, so `wandb.init()` needs no `wandb.login()` and no key in the
notebook. `WANDB_DIR` points run files at `/tmp`, outside the workspace, so they
are not captured into a notebook version. **Test** authenticates against the
GraphQL API.

Because the client only reads these standard names, one project can have one
active Weights & Biases integration.

<!--@include: ./partials/integrations/wandb.md-->

## Hugging Face

Sets `HF_TOKEN` and `HF_ENDPOINT`, which authenticates `huggingface_hub`,
`transformers`, and `datasets` for gated models and private repositories.
`HF_HOME` points the model cache at `/tmp`, outside the workspace — model
weights are large and must not be captured into a notebook version. **Test**
calls `/api/whoami-v2`.

As with Weights & Biases, the client reads only these standard names, so one
project can have one active Hugging Face integration.

<!--@include: ./partials/integrations/huggingface.md-->

## Package registries

A package registry integration points uv at a private Python package index.
Add one under **Package registries** in project or organization integrations.
The integration name becomes the uv index name. Project integrations override organization integrations with the same name.
The hub injects the index settings and credentials before dependency installation for sessions and jobs.

Registries are additional indexes by default, ordered by integration name across both scopes.
Enable **Default index** to replace public PyPI. Only one integration can supply the default index.
That registry needs a PyPI upstream or another source for public dependencies.

The hub writes the indexes to `UV_INDEX` and `UV_DEFAULT_INDEX`:

- If an [Environment variables](#environment-variables) integration also sets `UV_INDEX`, the hub merges the values: registry entries first, then the environment-variable entries, without duplicates.
- If an Environment variables integration sets `UV_DEFAULT_INDEX` to a different value than the registry, session creation stops. Use the registry's **Default index** option instead.
- The injected values replace `UV_INDEX` or `UV_DEFAULT_INDEX` set in the [sandbox image](./sandbox-image.md#private-package-indexes).

[Secret fields](#secret-fields) accept encrypted values or [external references](./integration-secrets.md).
Credentials use `UV_INDEX_<NAME>_USERNAME` and `UV_INDEX_<NAME>_PASSWORD`, separate from URLs and generated files.
For example, `private-registry` becomes `PRIVATE_REGISTRY`.
Notebook code can read these variables, so use read-only credentials.
Running sessions do not refresh credentials. After you update credentials, restart the session before you install packages.
**Test connection** checks index access when the deployment supports connection tests.

For `tool.uv.sources` pins, also declare the named index in `pyproject.toml`.
uv cannot resolve pins from environment-only definitions. See [uv package indexes](https://docs.astral.sh/uv/concepts/indexes/).

Restricted viewers receive no package-index configuration at all, not only no credentials.
Their sessions resolve unpinned dependencies from public PyPI, or from an index set in the sandbox image.
A private package name that also exists on PyPI can then install the public package.
To prevent this, pin each private package to a named index with `tool.uv.sources`, and declare that index with `explicit = true` in `pyproject.toml`.
Keep uv's default `UV_INDEX_STRATEGY` (`first-index`); `unsafe-best-match` lets public versions win for every user.
See [uv index strategies](https://docs.astral.sh/uv/concepts/indexes/#searching-across-multiple-indexes).

### Python package index

Enter the full HTTPS simple-index URL, such as `https://packages.example.com/repository/python/simple/`.
The URL must not contain credentials, a query, or a fragment.
Choose **None** for public access or **Basic** for a username and secret password or token.
For tokens, use the username that your registry requires.

<!--@include: ./partials/integrations/python_package_index.md-->

### JFrog Artifactory

Enter the Artifactory base URL, such as `https://company.jfrog.io/artifactory`, and the PyPI repository key.
Custom installation paths are supported.
Choose **Token** for a JWT token or **Basic** for a username and password.
The preset supplies the empty username for [JWT authentication](https://docs.astral.sh/uv/guides/integration/jfrog/).

<!--@include: ./partials/integrations/jfrog_artifactory.md-->

### Azure Artifacts

Enter the Azure DevOps organization, feed, and optional project. For an organization-scoped feed, omit the project.
Use a personal access token with Packaging read permission and access to the feed.
The preset supplies the [Basic authentication username](https://docs.astral.sh/uv/guides/integration/azure/).

<!--@include: ./partials/integrations/azure_artifacts.md-->

### GitLab Package Registry

Enter the instance URL, select **Project** or **Group**, and enter its numeric ID.
The URL defaults to `https://gitlab.com`. Self-hosted instances can include a base path.

Use a deploy token username and a token with `read_package_registry` permission.
Alternatively, use a personal access token with `api` scope and its token name as the username.
See [GitLab PyPI authentication](https://docs.gitlab.com/user/packages/pypi_repository/#authenticate-with-the-gitlab-package-registry).

To prevent GitLab from forwarding missing package requests to PyPI, disable **Forward PyPI package requests** in the group settings.
The hub's **Default index** option does not disable forwarding by the registry.

<!--@include: ./partials/integrations/gitlab_packages.md-->

### AWS CodeArtifact

Enter the domain, owning AWS account ID, repository, and region.
No AWS CLI, startup script, or keyring is required.

Choose an authentication method:

| Method                        | Requirements                                                                                                                                                |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project AWS workload identity | Project [workload identity](./workload-identity-federation.md) enabled with an AWS broker. Inherited organization integrations use each project's identity. |
| AWS credentials               | Access key ID, secret access key, and optional session token. AWS keys stay on the hub.                                                                     |

Token acquisition requires the Node deployment's AWS credential adapter.
**Test connection** checks token acquisition and repository access. For workload identity, test from a project with AWS cloud access enabled.

Tokens last 12 hours. See [Performance](#performance) for cache reuse.
After expiry, restart the session before installing packages.
Temporary AWS credentials must remain valid for new token requests.

The AWS identity needs `codeartifact:GetAuthorizationToken`, `sts:GetServiceBearerToken`, and `codeartifact:ReadFromRepository`.
A token carries all CodeArtifact permissions of its principal, including publish. Use a read-only role or user.
Cross-account access also requires domain and repository resource policies.
See [AWS token authentication](https://docs.aws.amazon.com/codeartifact/latest/ug/tokens-authentication.html).

An [organization-wide](#organization-wide-integrations) CodeArtifact integration that uses workload identity
fails session and job startup in each project without AWS workload identity.
The hub does not fall back to public PyPI. To opt a project out, create a disabled project integration with the same name.

<!--@include: ./partials/integrations/aws_codeartifact.md-->

## Remote logging

Logging integrations export Python `logging` records from notebook code and marimo to an OTLP/HTTP JSON endpoint.
They apply to new editor sessions, app sessions, and job runs, including snapshot restores.
The hub injects a handler that uses only the Python standard library. It does not install packages or change sandbox images.

Create an `otlp_logs` integration with the full logs URL. Set `auth.method` to `none`, `bearer`, `basic`, or `headers`.
Use `headers` for an API key header or a tenant header, such as `X-Scope-OrgID`.
The [configuration reference](#configuration-reference) lists the fields for each method.

```json
{
	"url": "https://collector.example.com/v1/logs",
	"auth": { "method": "bearer", "token": "YOUR_TOKEN" },
	"level": "INFO",
	"service_name": "analytics-notebooks"
}
```

The hub sends the URL unchanged and rejects redirects.
Each `auth.method` except `none` requires HTTPS. Use plain HTTP only for unauthenticated collectors on trusted networks.
Header names must be unique, ignoring case.
Saving fails if a header sets `Host`, `Content-Type`, `Content-Length`, `Connection`, or `Transfer-Encoding`.
The token, the password, and all header values are [secret fields](#secret-fields). They stay hidden after save.
The exporter reads proxy settings only from `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`, in upper or lower case.
It ignores operating-system proxy settings.

**Test connection** sends an empty OTLP request with the configured credentials and no log records.
The request comes from the hub, so a success does not prove that each sandbox can reach the endpoint.

Use the standard Python logging API in notebook code:

```python
import logging

logging.getLogger(__name__).info("Loaded dataset", extra={"rows": 1200})
```

To limit a destination's exports, set `logger_names`:

```json
{ "logger_names": [{ "name": "my_app" }] }
```

`my_app` matches itself and dotted descendants such as `my_app.worker`, but not `my_application`.
Matching is case-sensitive and does not support wildcards. An omitted or empty list exports all eligible loggers.
Level thresholds still apply. The exporter excludes `opentelemetry`, `urllib3`, `requests`, and their descendants.

Each record includes project, notebook, workload, sandbox, integration, mode, and process identifiers.
Logger levels, filters, or disabled propagation in notebook code can prevent export.
Export includes `logging.exception()` records. It excludes `print()`, rich cell output, unlogged cell errors, existing log files, and exporter diagnostics.

Delivery is best effort. Network failures, forced termination, and sandbox destruction can lose logs.
Each destination queues up to 2,048 records per process. A full queue discards new records.
Records larger than 64 KiB are dropped. The exporter reports dropped-record counts on stderr.
Shutdown allows three seconds to drain all destinations.
The exporter does not require OpenTelemetry packages and does not change installed ones.

Fresh Python interpreters and spawned multiprocessing children run the bootstrap, which imports marimo.
This adds startup time, even in processes that do not use marimo.
Forked children do not import marimo again. They start new exporters and do not resend records queued in the parent.

### Grafana Cloud

Open your stack's **OpenTelemetry** details in the Grafana Cloud portal, then set these values:

- `url`: the OTLP endpoint plus `/v1/logs`, for example `https://otlp-gateway-prod-us-east-0.grafana.net/otlp/v1/logs`. The host differs per region.
- `auth.method`: `basic`, with the instance ID as `auth.username`.
- `auth.password`: an access policy token with the `logs:write` scope.

### Better Stack

Create an OpenTelemetry source in Better Stack Telemetry, then set these values:

- `url`: `https://YOUR_INGESTING_HOST/v1/logs`, with the source's ingesting host.
- `auth.method`: `bearer`.
- `auth.token`: the source token.

### Configuration reference

<!--@include: ./partials/integrations/otlp_logs.md-->

## marimo Studio (experimental)

Enable **marimo Studio (experimental)** and start a new session to edit reports, apps, and presentations beside your notebook.
The default package, `marimo-studio[deno]==0.4.2`, requires **marimo 0.25.2**.
Build the [sandbox image](./sandbox-image.md#build-the-maintained-image) with `--build-arg MARIMO_VERSION=0.25.2` or choose a [compatible Studio version](https://marimo-team.github.io/marimo-studio/reference/compatibility).
A mismatch prevents startup.

::: warning Studio view files are shared
Local editors automatically [save Studio views](./persistence.md#studio-views) with notebook versions. Readers can access every saved file in the view folder, including hidden files. Use a dedicated directory for a custom `view_root`.
See [how to serve Studio views](./apps.md#use-marimo-studio).
:::

<figure class="doc-screenshot">
  <a href="/screenshots/marimo-studio.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot: marimo Studio notebook and interactive HTML view (new tab)">
    <img src="/screenshots/marimo-studio.png" alt="marimo Studio with notebook code beside an HTML view showing a slider and its squared value" width="1280" height="720" loading="lazy" decoding="async" />
  </a>
  <figcaption>Studio displays an interactive view beside the notebook that powers it.</figcaption>
</figure>

Studio uses a [local workspace copy](https://marimo-team.github.io/marimo-studio/reference/compatibility#workspace-storage).
The editor runs with `--watch`. Save before editing the same cell elsewhere because reloading can replace unsaved changes.

Studio packages take precedence in the kernel and its child processes. Independent terminals use the base environment.
Disabling the integration leaves saved view files and notebook metadata intact.
Studio remains available if the notebook or image supplies it separately.

<!--@include: ./partials/integrations/marimo_studio.md-->

## Startup script

Create a **Startup script** integration. Import a UTF-8 `.sh` file or paste its contents into **Script** (maximum 64 KiB).
Start a new session or job to apply it.

Scripts run in integration-name order after workspace and credential injection, before Python dependency setup.
Each runs as `sh -e` in a separate process, from the workspace root, with the sandbox user's permissions and environment.
Use POSIX shell syntax, or invoke `bash` explicitly. A failed script stops startup. Scripts and dependency setup share the startup timeout.

```sh
#!/bin/sh
mkdir -p assets
printf '%s\n' 'Workspace prepared' > assets/startup.txt
```

Exports and directory changes do not carry into the notebook process or other scripts.
Use an **Environment variables** integration for shared variables and secrets. Script text is stored as ordinary configuration.

The hub copies the workspace, and edits follow the normal save rules.
Scripts live outside it at `/tmp/marimohub-integrations/startup/<integration-name>.sh`.

Make scripts safe to repeat: enabled scripts run again after snapshot restore.
Disabling or deleting an integration stops future runs, but does not undo files, installed packages, or external side effects.

<!--@include: ./partials/integrations/startup_script.md-->

## Custom CSS

Create a **Custom CSS** integration and import a UTF-8 `.css` file or paste CSS (maximum 64 KiB).
Styles apply to new marimo editors, apps, and HTML exports. They do not affect Hub pages or Studio views.

```css
:root {
	--marimo-heading-font: Georgia, serif;
}
```

The hub sets `display.custom_css` in its generated `marimo.toml`, with stylesheets ordered by integration name.
Normal CSS cascade rules apply. Use absolute URLs for fonts and images because marimo inlines the stylesheets.

Marimo's configuration precedence still applies: a workspace `.marimo.toml` can replace the generated user configuration.
Project and notebook settings can override display settings. See [Changes and removal](#changes-and-removal) for restart and cleanup behavior.

<!--@include: ./partials/integrations/custom_css.md-->

## HTML head

Create an **HTML head** integration and import a UTF-8 `.html` or `.htm` file, or paste an HTML fragment (maximum 64 KiB).
Fragments apply to new marimo apps and HTML exports. They do not affect editor or Hub pages.

```html
<meta name="author" content="Analytics team" />
```

The hub combines fragments in integration-name order and overrides the notebook's `html_head_file` for that launch, without editing notebook source.
Scripts run in the viewer's browser. All fragment contents are visible to viewers; do not include secrets.
Use absolute URLs for scripts, fonts, and images.

When no HTML head integration applies, new launches use the notebook's own head setting.
See [Changes and removal](#changes-and-removal) for restart and cleanup behavior.

<!--@include: ./partials/integrations/html_head.md-->

## OpenTelemetry traces

The Node server exports one trace per project chat turn, grouped by conversation ID.

1. Add the exact HTTPS traces URL to `MARIMOHUB_CHAT_TRACE_ENDPOINTS` and restart the server. For Weave Cloud, use `https://trace.wandb.ai/agents/otel/v1/traces`. For self-hosted Weave, use its Agents traces URL.
2. Add **OpenTelemetry traces** in organization or project integrations. Select **weave** and enter your W&B entity, project, and API key. For an OTLP/HTTP protobuf collector, select **otlp** and enter its URL, headers, and resource attributes.
3. Send a chat message. In Weave, open **Agents → marimohub.project-chat**.

**Chat feedback.** Thumbs up and thumbs down are saved in the private conversation. Select the same thumb again to clear it. Set `MARIMOHUB_CHAT_FEEDBACK=false` to disable ratings and forwarding.

Weave project members can see the rating and hub user ID for turns exported to `/agents/otel/v1/traces`. Ratings save locally before forwarding. A full queue drops the update, and a disabled or changed integration stops forwarding for that turn. Untraced replies and plain OTLP destinations keep ratings local.

By default, traces include potentially sensitive messages, system instructions, and tool inputs and outputs. For metadata-only traces across all projects, set `MARIMOHUB_CHAT_TRACE_CAPTURE_CONTENT=false` and restart the Node server.

Metadata includes timing, models, token counts, tool names, call IDs, and outcomes. See the [GenAI conventions v0.1.0](https://github.com/open-telemetry/semantic-conventions-genai/tree/v0.1.0).

Weave’s **Top tools** groups loads by skill. Even with content capture off, all destinations receive `gen_ai.tool.name` (for example, `load_agent_skill:analytics`) and `marimohub.skill.name` (`analytics`).

A project integration overrides an organization destination of the same name, even if the project integration is disabled.

If traces are missing, check the endpoint allowlist, credentials, routing fields, and server logs for `chat_trace_export_unavailable`. A full queue can drop traces. `OTEL_SDK_DISABLED=true` disables export.

<!--@include: ./partials/integrations/otlp_traces.md-->

## MCP server

Add the exact HTTPS URL of the Streamable HTTP endpoint to `MARIMOHUB_CHAT_MCP_ENDPOINTS`.
Create an **MCP server** integration at organization or project scope. Project managers
can also use **+ → MCP servers → Add server** in chat. Set `bearer_token` if required.
List each permitted tool in `allowed_tools`. An empty or omitted list exposes no tools.
Chat never installs local commands or plugins.

An integration named `wandb` maps the server's `list_artifacts` tool to `mcp__wandb__list_artifacts`.

```json
{
	"url": "https://wandb.example.com/mcp",
	"allowed_tools": [{ "name": "list_artifacts" }]
}
```

After applying [conversation exclusions](./ai.md#mcp-servers-in-chat), chat discovers
up to 16 enabled servers per turn and accepts up to 64 tool names per server.
The 128-tool limit includes Hub tools, the attachment loader and any available
skill tools. The skill loader also reads bundle references. Proposing an update
uses a separate tool.
Chat reports how many tools it omitted. It skips a server with a warning if tool
names collide or the combined external tool definitions exceed 48,000 UTF-16
code units of serialized JSON.

Enable **Send user identity** to include a 60-second RS256 token in
`X-MarimoHub-User-Assertion` on approved calls. Discovery uses only the shared credential.
On the server, verify the signature against the hub's `/.well-known/jwks.json`.
Check the configured WIF issuer, token lifetime, and exact endpoint URL as audience.
Use `user_id` and `project_id` to authorize the call.

<!--@include: ./partials/integrations/mcp_server.md-->

## Agent context

To share instructions with a project, open **Integrations → Add integration → Agent context**
or edit an existing integration. Each integration holds up to 16 skills. Give
each skill a unique name across active sources so Chat can load it unambiguously.
Project managers can also [manage skills in Chat](./ai.md#manage-skills)
without leaving a draft.

Under **Skills**, search by name or description and press Enter to open the
first match. Choose **New skill** to start from scratch or **Duplicate** to
adapt a skill. **Preview** renders the Markdown body. **All skills** keeps
your edits in the draft. Saving applies all edits to the integration together.

### Restore one skill

Project managers can restore project skills. Super admins restore inherited
skills in **Org defaults** after reviewing **Project impact**. For org defaults,
**History** requires a complete scan or a partial scan covering at least one
project.

1. Save or discard your drafts. Open **History** from the skill list or an
   individual skill.
2. Select a change to load its diff. Choose **Load older versions** for earlier
   changes. If history has a gap or the preceding revision is incompatible,
   **Snapshot** shows the saved files without a diff or author.
3. Choose **Preview restore** to review `SKILL.md` and its supporting files.
   **Restore skill** saves a new integration version. Other skills and settings
   stay unchanged.

History follows exact names. To recreate a removed or renamed skill, select
its old name and a version before removal. The renamed copy stays in place.
If the name was reused or a gap prevents checking for reuse, rename the
current skill first.

When you return to the tab, **Restore skill** waits for history and access
checks. If the integration changed, reopen the editor. Losing access hides
the history.

### Import skills

1. Select **Import skills** in the integration editor or **+ → Skills → Import skills**
   in Chat. Use **Choose SKILL.md** for instructions alone. Use **Choose folder**
   for a skill with supporting files, a `skills/` directory, a Claude Code plugin,
   or a collection of plugins.
2. Review the source paths and select the skills to import. Unchanged skills
   are skipped. Use **Replace** only for a copy in this draft. If another
   integration or the deployment uses the name, **Rename** the incoming skill.
3. Choose **Import selected** and review the draft. In Chat, select **Save skills**.
   In Integrations, select **Add integration** or **Save changes**. If someone
   else edited the integration, copy your changes before reopening it.

<figure class="doc-screenshot doc-screenshot--narrow">
  <a href="/screenshots/skill-folder-import.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot: Review a skill folder before importing it (new tab)">
    <img src="/screenshots/skill-folder-import.png" alt="Import skills preview for weekly-report with references/metrics.md expanded alongside a CSV asset and a Python script" width="871" height="869" loading="lazy" decoding="async" />
  </a>
  <figcaption>Chat can read the text reference. Assets are available in sandboxes. Imported scripts are stored for review only.</figcaption>
</figure>

After saving, open **Chat** and type `/` followed by the skill name, such as
`/weekly-report`. Select the skill and check that it appears above your message.

The browser finds `<name>/SKILL.md` under `skills/`, `.agents/skills/`, and
`.claude/skills/`, including inside nested plugins. A plugin’s
`.claude-plugin/plugin.json` can point to additional local directories such as
`./guides`. If the manifest omits `skills` and the plugin has no `skills/`
directory, the importer looks for `SKILL.md` at the plugin root.

Imported skills need a YAML `name` and a `description` of 1–1,024 characters.
Use single hyphens only between letters or digits, including when renaming.
A folder import includes files under `references/`, `assets/`, and `scripts/`.
Expand files to review text for secrets before sharing. Editing Markdown keeps
supporting files. Replacing or restoring a skill replaces the whole bundle.

- Each skill allows 32 supporting files, 256 KiB per file and 512 KiB total.
  References must be UTF-8 text up to 64 KiB. The integration limit is 2 MiB.
- Relative paths allow 240 characters and up to six components below the
  supporting directory. Each component allows 1–64 ASCII letters, digits,
  underscores, dots, or hyphens. Start with a letter, digit, or underscore.
  Trailing dots, hidden files, and nested agent instructions are rejected.

The importer rejects YAML aliases and merge keys, embedded hooks,
`allowed-tools` grants, and inline or fenced Claude Code dynamic context commands.
Ordinary Markdown code examples are preserved.

See [Shared instructions and skills](./surfaces.md#shared-instructions-and-skills)
for limits, naming rules, and file locations.

### Chat updates

Enable **Allow skill updates from chat** on a project **Agent context**
integration to let Chat propose edits to existing skills. A manager must
[approve each diff](./ai.md#review-an-assistant-edit) separately.
The setting defaults to off, including on copies and overrides. Managers can
[save a workflow as a new skill](./ai.md#save-a-workflow-as-a-skill) or edit
skills manually with it off.

<!--@include: ./partials/integrations/agent_context.md-->

## Environment variables

Adds the exact environment variables that you configure. It supports plain
variables, secret variables, and secret JSON bundles with optional prefixes.

<!--@include: ./partials/integrations/custom_env.md-->

## Managing integrations

Open a project and select **Integrations** in the sidebar.
Members can view the list and protected configuration. Project managers and
[super admins](./auth.md#super-admins-marimohub_super_admins) can make changes.

- Select **Add integration** and filter by name, category, or capability.
  Each match supports all selected capabilities. Access depends on your
  deployment, permissions, and credentials.
- **Test connection** checks the draft from the Hub server. The result explains
  what the provider verified. Metadata access doesn't prove you can query rows.
  Snowflake tests require OAuth. You can save without testing.
- Failed tests keep your draft. Edits clear the result. If you reach the test
  limit, wait for the suggested interval before retrying. If someone else
  changed the integration, copy your edits and reopen it.
- To keep a stored header value, keep its original name and capitalization.
  Enter a value for each new or renamed header.
- **Save and explore** opens the connection in **Data**. **Save and connect**
  opens notebook instructions. Select **Open in Data** to return later.
- When Data browsing is off, editors can select **Notebook setup** on active
  connections to see packages and code examples without contacting the provider.
- Ask a super admin to change inherited settings through **Manage in Org defaults**.
- **Edit** opens the current settings and [revision history](#compare-and-restore-revisions).
- **Enable or disable** controls whether the integration applies. See
  [Changes and removal](#changes-and-removal) for timing and cleanup.
- **Delete** removes the integration and its complete version history.
- **Copy from another project** copies the current version and starts at v1.
  You need manager access to both projects. Inline values get new encryption for
  the destination. External references remain unchanged.

Connection tests allow only public targets by default. The egress policy blocks
redirects and private, loopback, link-local, metadata, and CGNAT addresses.
It also limits response size, duration, and request rate.

Set `MARIMOHUB_INTEGRATIONS_PROBE=private` for private targets. Set it to `off`
to disable connection tests.

PostgreSQL connection tests open a native guarded socket instead of an HTTP
probe. They use the same address policy, deadline, and request rate.

### Compare and restore revisions

Project managers can restore project integrations. Super admins restore shared
integrations in **Org defaults**, even when a project overrides the same name.

1. Open **Edit** → **Revision history**. Save or discard pending edits first.
2. Select **Compare** beside an older revision. Review the changed settings
   against the current revision. Both sides hide secret values and reference locators.
3. Keep, replace or clear each credential where allowed. Changing plain
   environment variables requires replacing retained secrets. Use the settings
   editor to change runtime authentication, including Hive Kerberos or switching
   from a Google service account to Application Default Credentials.
4. For an org default, review **Project impact** and confirm it. Select **Restore**
   to save a new revision. The name, enabled state and earlier revisions stay intact.

Restoring v2 while v5 is current creates v6 without retrieving credentials
from v2. **Delete** permanently removes all revisions.

For an enabled **Agent context** integration, restore can update or remove
existing skills. If a revision would activate a new skill name, select
**Edit skills in settings**, add or rename the skill, save and compare again.
Project restores check for conflicts with active project integrations and
inherited defaults. Org restores check other active defaults.

### Updates and concurrency

Send the integration's ETag as `If-Match` on updates and deletes. A stale ETag
returns HTTP 412. Reload the integration and review the changes before retrying.
Renaming, enabling or disabling an integration changes its ETag even when the
configuration version stays the same.

`GET …/integrations/{iid}/versions` returns metadata only. For **Agent context**,
managers receive up to 20 revisions per page. Each `skill_index` lists names
and digests covering `SKILL.md` and supporting files. An empty array means no
skills were saved. A `null` index means the metadata is unavailable. Other
callers receive no index.

A single-skill restore uses `PATCH` with the integration’s ETag. Its version
note identifies the source revision and omits the skill name. Anyone who can
list revisions can read notes, including names in earlier notes.

`GET …/integrations/{iid}/versions/{version}` returns the comparison ETag in
the response header and in `data.etag`. Send it unchanged as `If-Match` to
`POST …/integrations/{iid}/versions/{version}/restore`. In the CLI, pass the
`etag` from `compare` to `restore --if-match`, preserving the embedded quotes.

Provide a `credentials` object keyed by the paths in the comparison. Each action
is `"keep"`, `"clear"` or `{"value": …}`. Use `{}` for `credentials` when there
are no paths. Org restores also require `confirm_impact: true`. If the server
returns HTTP 412, compare again and review your choices.

Draft tests that reuse stored secrets require `If-Match`. The hub checks it
before using the stored credentials.

Managed markers keep unchanged inline values. References include their complete
backend and locator. See [Integration secret sources](./integration-secrets.md)
for retention and testing rules.

## Catalog

<span id="all-connections"></span>

**Catalog** and project **Data** show connections that support notebook access,
table browsing, object browsing, or SQL. Manage other integrations, such as
Custom CSS, in **Integrations**.

Select **Catalog** in the header or open `/connections` to filter connection
summaries by project, kind, source, or status. If the [inventory](#connection-inventory)
is incomplete, choose a project to scan it directly. Select **Retry** if connections
fail to load or **Retry project list** if the project filter fails to load.

Each organization default appears once. Its status varies by project.

- **Inherited** — the enabled default applies to the project.
- **Project override** — an enabled project connection with the same name takes precedence.
- **Blocked by disabled override** — a disabled project connection with the same name blocks inheritance.
- **Disabled at source** — the connection itself is disabled.

Viewers see summaries only. Editors and managers can select **Open Data** for
enabled connections that support [data browsing](#browse-data). For inherited
connections, choose a project when several qualify or the scan is partial.
The chooser lists only confirmed projects.

If you manage both projects, select **Copy** on a project connection and choose
a destination. The suggested name tracks source renames until you edit it.
Check the name, then select **Confirm copy**.
**The copy starts enabled**, even if the source is disabled.

## Organization-wide integrations

[Super admins](./auth.md#super-admins-marimohub_super_admins) manage integrations for all
projects under **Org defaults** in the user menu or through `/api/v1/org/integrations`.

Before you edit, restore, enable, disable or delete a default, **Project impact** lists
projects that can inherit it and projects with overrides. Renaming a default
also previews the proposed name. The [inventory](#connection-inventory) covers
accessible projects only. It cannot show which workloads use the default.

An **Incomplete scan** may omit affected projects. Overrides can change after
the scan. Select **Refresh preview** to check again. If the default changed,
copy your edits and reopen it before saving.

A broken sandbox default can [prevent launches](#failure-model) in every project that inherits it.
If a network or server error prevents a preview, or a partial scan covers no
projects, select **Disable** → **Review emergency disable**. The hub rechecks
the default separately. Type its name and select **Disable anyway**. This affects
all inheriting projects, including those missing from the preview. See
[Changes and removal](#changes-and-removal) for session and chat timing.

Emergency disable requires the same admin access and original ETag as a normal
disable. If the inventory recovers during confirmation, cancel and review the
impact again. You cannot use this option to enable, edit or delete a default.

The project integration list marks inherited entries with an **org** badge. Project managers
can select **View** only for inherited **Agent context** and **MCP server** entries that
are enabled and have no project override. Other inherited integrations show only a summary.

- **Agent context** shows instructions and a searchable list of skills. You can preview each skill or read its source.
- **MCP server** shows allowed tools and whether calls send the user's identity.

Viewers and editors see the list summary. The manager view omits raw agent settings,
server URLs, credentials, and secret references.

## Secret fields

Each secret field uses an inline encrypted value or an external reference.
Current settings show a marker for inline values and metadata for references.
Revision comparisons hide both. See
[Integration secret sources](./integration-secrets.md) for setup and API shapes.

## Performance

Each process caches up to 4,096 encrypted integration versions per store.
Heads stay fresh on each start. Decrypted configurations and rendered environments are not cached.

Kubernetes integrations share one Secret fetch per render, with separate authorization checks.
Later renders read secrets again unless `MARIMOHUB_SECRETS_KUBERNETES_CACHE_TTL_SECONDS` is set above `0`.
AWS Secrets Manager caching defaults to off. For a 60-second cache, set
`MARIMOHUB_SECRETS_AWS_CACHE_TTL_SECONDS=60`. Secret rotation can take that long to reach new sessions.

WIF credentials share a bounded cache per configuration, project, and workload kind.
The refresh margin is `min(20 minutes, remaining lifetime / 2)`, calculated when the exchange completes.
One-hour credentials allow 40 minutes of reuse. Ten-minute credentials allow five minutes.
Undated credentials are not reused. Restricted viewers and projects with federation disabled cannot use the cache.
Sessions keep separate endpoint entries and authorization tokens. The exchanged JWT identifies the first workload.

CodeArtifact tokens share a bounded cache by domain, owner, region, and credential source, with the same WIF scope boundaries.
STS rotation preserves cached tokens. Static credential rotation selects a new entry.
Reuse requires at least ten hours remaining, allowing two hours of reuse for a twelve-hour token.
Concurrent starts share requests. Cancellable requests remain separate.
The `codeartifact_token_cache_hit` debug event reports remaining lifetime without credential values.

## Failure model

Integration rendering fails closed. A secret-source or configuration error
stops session creation without disclosing secret values or locators.

Automatic data-source discovery is best effort. An incompatible discovery
contract or a second integration claiming the same standard variables falls
back to namespaced variables and a notebook snippet instead of failing the
session. The session manifest and provisioning log record the fallback.
Only discovery variables fall back.
[Shared-variable conflicts](#vendor-standard-variables-and-one-click-connections)
stop session creation.

Saving a reference does not fetch its value. **Test connection** resolves the
current draft for supported kinds. **Environment variables** has no connection
test, so its resolution errors can first appear during session creation.

Environment-name precedence is sandbox image &lt; integrations &lt; hub, WIF,
AI, and marimo configuration. An integration cannot replace a hub-controlled
value, and an injected value replaces the same variable set in the image.

A few PyIceberg settings (`legacy-current-snapshot-id`, `max-workers`) apply to
the whole process, not to one catalog, so two Iceberg integrations in the same
project must agree on them. They cannot be reconciled automatically — choosing
one value would change how the other integration reads data — so a disagreement
fails the session with an error naming both integrations and both values. Note
that the BigQuery catalog requires `legacy-current-snapshot-id`, so it cannot
share a project with a catalog that disables it. Align the values or disable one
of the two.

## Configuration

| Variable                       | Description                                                                                                                  |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `MARIMOHUB_INTEGRATIONS`       | `on` (default) or `off` to disable routes and session injection. Replace the removed `true`/`none` aliases before upgrading. |
| `MARIMOHUB_INTEGRATIONS_PROBE` | "Test connection" egress policy: `guarded` (default), `private`, `off`.                                                      |
| `MARIMOHUB_SECRETS_KEK`        | Enables inline encrypted integration secret fields.                                                                          |

## Developing integration kinds

For source layout, kind contracts, schema evolution, and tests, see the
[integration developer guide](https://github.com/marimo-team/marimohub/blob/main/development_docs/integrations.md).

## Object uploads

S3, GCS, and Azure Blob integrations can opt into uploads with `allow_write: true`.
See [Object uploads in the data browser](./data-browser.md) for credentials, permissions, limits, and resume behavior.

For typed project provisioning scripts, see [Integrations as code](./integration-iac.md).
