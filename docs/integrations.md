---
title: Integrations and data connections for marimo notebooks
description: Find data connections in Catalog, preview and profile tables, and configure databases, storage, package registries and tools for marimo notebooks.
---

# Integrations

Use **Catalog** to find a connection across projects. Open **Data** in a
project to explore a table, inspect a file or start a notebook. To change
credentials, install packages or configure the notebook environment, open
**Integrations**.

- [Find an existing connection](#catalog) or [request a missing one](#set-up-a-missing-connection).
- [Choose an integration](#integration-guides) for setup instructions.
- [Preview a table and check its columns](#table-details) before loading it into a notebook.
- [Compare revisions and restore settings](#compare-and-restore-revisions).

Project managers can [add integrations](#managing-integrations) for a project.
[Super admins](./auth.md#super-admins-marimohub_super_admins) can set
[organization defaults](#organization-wide-integrations). Each save creates
an immutable revision. Each session records the revisions it uses.

## Catalog

<span id="all-connections"></span>

1. Select **Catalog** in the header.
2. Use **Filters** to narrow results by project, provider, source or status.
   If the [inventory](#connection-inventory) is incomplete, select a project
   to scan it directly. The active filter count and **Clear filters** remain
   visible when you collapse **Filters**.
3. Check the status beside your project. Hover over the row or press Tab to
   reach **Open Data**. On a phone, tap the diagonal arrow. Choose a project
   if prompted.

<figure class="doc-screenshot">
  <a href="/screenshots/connection-catalog.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot of connection catalog in a new tab">
    <img src="/screenshots/connection-catalog.png" alt="Catalog showing the reporting default across four projects and the Open Data and Copy actions for sales-warehouse" width="1008" height="574" loading="lazy" decoding="async" />
  </a>
  <figcaption>Sales Analytics overrides <code>reporting</code>. The other three projects inherit the organization default.</figcaption>
</figure>

**Catalog** and project **Data** list connections that support notebooks,
table browsing, object browsing or SQL. For settings such as [Custom CSS](./integrations/custom-css.md),
open **Integrations** instead.

Each **Org default** shows a status per project.

- **Inherited** — the project uses the default.
- **Overridden** — the project uses its own integration with the same name.
- **Blocked by disabled override** — a disabled project integration blocks the default.
- **Disabled at source** — the connection itself is disabled.

Filter by **Project override** to see overridden defaults and the data
connections that replace them. For overrides outside Catalog, open the
project’s **Integrations**.

Viewers can read summaries. Editors and managers can open [Data](#browse-data)
when browsing is enabled. The chooser lists only confirmed projects.

To copy a connection between projects you manage, select **Copy** (overlapping
squares), choose a destination and check the name before selecting **Confirm copy**.
The name follows source renames until you edit it. **The copy starts enabled**,
even if the source is disabled.

If loading fails, select **Retry** for connections, **Retry project list** for
the project filter or **Retry permissions** for unavailable actions.

## Set up a missing connection

If the project already has connections, open **Integrations → Add integration**
and [choose a type](#integration-guides). You need manager access to save it.

When **Data** is empty, managers can select **Set up a connection** to open
the same editor. Other members can select **Request a connection**, choose
a type and copy a message to send to a manager. The Hub does not send the
message or store a setup request.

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

## Integration guides

Choose a guide for the connection you want to add. Each guide lists the
configuration fields and any Python packages your notebook needs.

### Databases and warehouses

- <span id="postgresql"></span>[PostgreSQL](./integrations/postgres.md) · <span id="tls-and-certificates"></span>[TLS and certificates](./integrations/postgres.md#tls-and-certificates) · <span id="hub-data-browser"></span>[Hub data browser](./integrations/postgres.md#hub-data-browser)
- <span id="mysql"></span>[MySQL](./integrations/mysql.md)
- <span id="microsoft-sql-server"></span>[Microsoft SQL Server](./integrations/sqlserver.md)
- <span id="mongodb"></span>[MongoDB](./integrations/mongodb.md)
- <span id="clickhouse"></span>[ClickHouse](./integrations/clickhouse.md)
- <span id="snowflake"></span>[Snowflake](./integrations/snowflake.md)
- <span id="bigquery"></span>[Google BigQuery](./integrations/bigquery.md) · <span id="hub-browsing-and-previews"></span>[Hub browsing and previews](./integrations/bigquery.md#hub-browsing-and-previews)
- <span id="amazon-redshift"></span>[Amazon Redshift](./integrations/redshift.md)
- <span id="motherduck"></span>[MotherDuck](./integrations/motherduck.md)
- <span id="google-sheets"></span>[Google Sheets](./integrations/google-sheets.md)

### SQL and compute

- <span id="databricks-sql"></span>[Databricks SQL](./integrations/databricks.md)
- <span id="amazon-athena"></span>[Amazon Athena](./integrations/athena.md)
- <span id="trino"></span>[Trino](./integrations/trino.md)
- <span id="pyspark-spark-connect"></span>[PySpark (Spark Connect)](./integrations/pyspark.md)
- <span id="remote-duckdb-database-files"></span>[Remote DuckDB](./integrations/duckdb-http.md)
- <span id="ducklake"></span>[DuckLake](./integrations/ducklake.md)

### Buckets and containers

- <span id="s3"></span>[Amazon S3](./integrations/s3.md) · <span id="query-an-s3-file"></span>[Query an S3 file](./integrations/s3.md#query-an-s3-file)
- <span id="google-cloud-storage"></span>[Google Cloud Storage](./integrations/gcs.md)
- <span id="azure-blob-storage"></span>[Azure Blob Storage](./integrations/azure-blob.md)

### Apache Iceberg

- <span id="iceberg-rest-catalog"></span>[Iceberg REST](./integrations/iceberg-rest.md) · <span id="personal-sign-in-for-iceberg-rest-and-spark-connect"></span>[Personal sign-in for Iceberg REST and Spark Connect](./integrations/iceberg-rest.md#personal-sign-in-for-iceberg-rest-and-spark-connect)
- <span id="iceberg-sql-catalog"></span>[Iceberg SQL](./integrations/iceberg-sql.md)
- <span id="iceberg-hive-catalog"></span>[Iceberg Hive](./integrations/iceberg-hive.md)
- <span id="iceberg-aws-glue-catalog"></span>[Iceberg AWS Glue](./integrations/iceberg-glue.md)
- <span id="iceberg-dynamodb-catalog"></span>[Iceberg DynamoDB](./integrations/iceberg-dynamodb.md)
- <span id="iceberg-bigquery-metastore"></span>[Iceberg BigQuery Metastore](./integrations/iceberg-bigquery.md)

### Python packages

- <span id="python-package-index"></span>[Python package index](./integrations/python-package-index.md)
- <span id="jfrog-artifactory"></span>[JFrog Artifactory](./integrations/jfrog-artifactory.md)
- <span id="azure-artifacts"></span>[Azure Artifacts](./integrations/azure-artifacts.md)
- <span id="gitlab-package-registry"></span>[GitLab Package Registry](./integrations/gitlab-packages.md)
- <span id="aws-codeartifact"></span>[AWS CodeArtifact](./integrations/aws-codeartifact.md)

### Machine learning and agents

- <span id="hugging-face"></span>[Hugging Face](./integrations/huggingface.md)
- <span id="weights-biases"></span>[Weights & Biases](./integrations/wandb.md)
- <span id="mcp-server"></span>[MCP server](./integrations/mcp-server.md)
- <span id="agent-context"></span>[Agent context](./integrations/agent-context.md) · <span id="restore-one-skill"></span>[Restore one skill](./integrations/agent-context.md#restore-one-skill) · <span id="import-skills"></span>[Import skills](./integrations/agent-context.md#import-skills) · <span id="chat-updates"></span>[Chat updates](./integrations/agent-context.md#chat-updates)

### Runtime and appearance

- <span id="environment-variables"></span>[Environment variables](./integrations/custom-env.md)
- <span id="startup-script"></span>[Startup script](./integrations/startup-script.md)
- <span id="custom-css"></span>[Custom CSS](./integrations/custom-css.md)
- <span id="html-head"></span>[HTML head](./integrations/html-head.md)
- <span id="marimo-studio-experimental"></span>[marimo Studio](./integrations/marimo-studio.md)

### Observability

- <span id="remote-logging"></span>[OpenTelemetry logs](./integrations/otlp-logs.md) · <span id="grafana-cloud"></span>[Grafana Cloud](./integrations/otlp-logs.md#grafana-cloud) · <span id="better-stack"></span>[Better Stack](./integrations/otlp-logs.md#better-stack) · <span id="configuration-reference"></span>[Configuration reference](./integrations/otlp-logs.md#configuration-reference)
- <span id="opentelemetry-traces"></span>[OpenTelemetry traces](./integrations/otlp-traces.md)

## Browse data

`MARIMOHUB_DATA_BROWSER=metadata` is the default: the Data page and browse API
are enabled for metadata. Set it to `full` to enable table profiles,
previews, and object downloads, or to `off` to disable browsing. Browsing
requires integrations and an integration probe that is not `off`. The default
yields silently when integrations or the probe are off; an explicit `metadata`
or `full` setting fails at startup instead.

Choose **Data** in the project sidebar or **Browse data** on the project page.
Select a connection to open `/projects/{pid}/data/{iid}`. **Integration settings**
opens the editor for connections you manage and a summary or
[shared settings](#organization-wide-integrations) for others.
When browsing is off, use **Integrations** in the sidebar.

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
BigQuery, [Google Sheets](./integrations/google-sheets.md), and [Snowflake](./integrations/snowflake.md). PostgreSQL requires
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

Open **Data**, expand a connection and select a table. Start with **Schema**
to check column names and types without reading rows. **Used in notebooks**
lists up to 10 possible references by table name when notebook code search
is enabled. Check the code before assuming it uses this connection. The index
can miss references or match the same table name in another namespace.

In [full mode](#browse-data), choose **Preview** and load a sample of up to
20 rows in provider order. On [Databricks SQL](./integrations/databricks.md),
accept the warehouse cost before loading. A read can start a stopped warehouse
and incur charges even if the request times out.

<figure class="doc-screenshot">
  <a href="/screenshots/table-preview.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot of table preview in a new tab">
    <img src="/screenshots/table-preview.png" alt="Preview of the orders table in Databricks SQL with a missing status in two rows" width="766" height="684" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check the selected table path and sample values before opening the table in a notebook.</figcaption>
</figure>

Switch to **Profile** to see counts from the same rows without another
query. If you only need counts, open **Profile** first and load it directly.
The Hub reads a sample and returns the statistics without row values.

<figure class="doc-screenshot">
  <a href="/screenshots/table-profile.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot of table profile in a new tab">
    <img src="/screenshots/table-profile.png" alt="Profile of 12 orders with null, non-null, distinct and unsupported counts for each column" width="766" height="560" loading="lazy" decoding="async" />
  </a>
  <figcaption>Two of the 12 sampled orders have no status. The other 10 have four distinct status values.</figcaption>
</figure>

Counts cover up to 50 columns in the sample. They do not describe the whole
table. Distinct counts exclude nulls, arrays and objects. A dash means every
non-null value was unsupported.

**Reload** runs another query and requires fresh approval on Databricks.
**Refresh** clears the sample and snippets and rechecks access without
running a query. Choose **Open in Notebook** to [work with the table](#using-an-integration-in-a-notebook).

#### Table details API

Notebook search and table previews require `integration.use` and share the path prefix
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
`columns` to select up to 50 names for statistics. For [Google Sheets](./integrations/google-sheets.md),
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

Trino, ClickHouse, and [Databricks SQL warehouses](./integrations/databricks.md) run bounded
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
OCI image overrides. The `local`, `e2b`, `boxd`, `none`, and `noop` backends do not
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

Full browsing supports OAuth2 Iceberg catalogs and [S3 object queries](./integrations/s3.md).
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

See [Remote DuckDB](./integrations/duckdb-http.md) and [DuckLake](./integrations/ducklake.md) for file and catalog settings.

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

Each new, non-ephemeral session receives the configured environment variables
and files. Notebook code reads them locally. Runtime tools such as
[marimo Studio](./integrations/marimo-studio.md) supply their own packages.

On **Data**, select a connection such as Snowflake, MySQL, SQL Server, MongoDB
or Redshift. For connections with a notebook starter, choose one of these actions.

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

## Iceberg catalogs

[Choose the catalog that stores your Iceberg metadata](#apache-iceberg).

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

## Object storage

These kinds carry no query engine. They configure the credentials that `duckdb`,
`polars`, `pandas`, and the `fsspec` family use to read objects directly, and
they are how an Iceberg or Athena setup gets access to the data files behind its
metadata. See
[vendor-standard variables](#vendor-standard-variables-and-one-click-connections) for what `ambient_env`
claims and how collisions are reported.

## Package registries

[Choose your Python package registry](#python-packages) to configure authentication.

A package registry integration points uv at a private Python package index.
Add one under **Package registries** in project or organization integrations.
The integration name becomes the uv index name. Project integrations override organization integrations with the same name.
The hub injects the index settings and credentials before dependency installation for sessions and jobs.

Registries are additional indexes by default, ordered by integration name across both scopes.
Enable **Default index** to replace public PyPI. Only one integration can supply the default index.
That registry needs a PyPI upstream or another source for public dependencies.

The hub writes the indexes to `UV_INDEX` and `UV_DEFAULT_INDEX`:

- If an [Environment variables](./integrations/custom-env.md) integration also sets `UV_INDEX`, the hub merges the values: registry entries first, then the environment-variable entries, without duplicates.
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

## Changes and removal

On each turn, including in existing conversations, project chat reloads
[Agent context](./integrations/agent-context.md) instructions and skills. It also checks
[MCP servers](./integrations/mcp-server.md) and [trace destinations](./integrations/otlp-traces.md).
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

Integrations are enabled by default. Set `MARIMOHUB_INTEGRATIONS=off` to make
the routes return `404` and prevent the Hub from injecting configuration into sessions.

| Variable                       | Description                                                             |
| ------------------------------ | ----------------------------------------------------------------------- |
| `MARIMOHUB_INTEGRATIONS`       | `on` (default) or `off` to disable routes and session injection.        |
| `MARIMOHUB_INTEGRATIONS_PROBE` | "Test connection" egress policy: `guarded` (default), `private`, `off`. |
| `MARIMOHUB_SECRETS_KEK`        | Enables inline encrypted integration secret fields.                     |

## Developing integration kinds

For source layout, kind contracts, schema evolution, and tests, see the
[integration developer guide](https://github.com/marimo-team/marimohub/blob/main/development_docs/integrations.md).

## Object uploads

S3, GCS, and Azure Blob integrations can opt into uploads with `allow_write: true`.
See [Object uploads in the data browser](./data-browser.md) for credentials, permissions, limits, and resume behavior.

For typed project provisioning scripts, see [Integrations as code](./integration-iac.md).
