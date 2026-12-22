# Integration architecture and kind development

This guide is for maintainers adding or changing integration kinds. For
deployment configuration, project administration, and notebook usage, see the
[integrations guide](../docs/integrations.md). The object layout and
concurrency protocol are specified in
[`bucket_spec.md`](./bucket_spec.md) §4.12.

## Architecture

Integrations store versioned configuration for connections, runtime tools, and agent context.
Each kind renders its contributions. Browsing and connection tests are optional.

Integrations follow the repository's ports-and-adapters boundary:

- `packages/core/src/ports/integrations.ts` defines the provider and render
  contracts used by the API and session pipeline.
- `packages/core/src/services/integrations/sdk.ts` defines a kind: its Zod
  config schema, UI hints, renderer, optional connectivity probe, and migration.
- `packages/core/src/services/integrations/registry.ts` turns registered
  definitions into JSON Schema descriptors for the API and web form.
- `packages/core/src/services/integrations/ProjectIntegrationsStore.ts` contains
  shared storage, versioning, name-claim, secret, migration, and rendering
  logic. `ProjectIntegrationsStore` uses this logic under
  `projects/{pid}/integrations/`. `OrgIntegrationsStore` uses it under
  `_system/integrations/`.
- `packages/core/src/services/integrations/bundle.ts` merges rendered files and
  environment variables into the session payload. Structured YAML fragments
  sharing a path are recursively merged, with conflicting leaves rejected.
- `packages/api/src/routes/integrations.ts` exposes management routes, while
  `packages/api/src/routes/sessions.ts` resolves enabled integrations during
  provisioning.

Concrete deployment wiring stays in `packages/config` and entrypoints. Core and
API code must not import vendor adapters.

The kind's Zod schema is the source for write validation, secret-field
discovery, generated JSON Schema, and the schema-driven web form. At session
launch, the store loads each enabled integration's current version and migrates
it to the current kind schema. It decrypts managed fields and resolves external
references before it calls the renderer. The session then records that version
as its audit pin. Rendered files
and environment variables are bundled outside the notebook workspace so
credentials cannot be captured in a notebook version.

Before rendering, `ProjectIntegrationsStore` combines the project and
organization tiers. It includes each enabled organization integration unless
the project has an integration with the same name. The project entry takes
precedence even when it is disabled. This rule supports overrides and opt-outs,
and it prevents duplicate names in the bundle.

The renderer receives the session's project ID for integrations from either
tier. Organization configuration and secret-encryption contexts remain under
`_system/`. Org management requires `org-integration.manage`.

See the [selective distribution decision](./selective_project_distribution.md) for proposed
limits on which projects inherit organization data connections.

## Revision restore

The store masks historical secret boxes before migration. The comparison
ETag binds the scope, integration, revision, schema and redacted settings
to the current head. Restore checks that ETag and passes the reviewed head
timestamp to the owning store's conditional update. Only current credentials
can be retained.

`integrationVersions.ts` rechecks management access with a fresh request memo
before returning a comparison and at each publication attempt. The publication
guard checks active skill names before the final access check. Each integration
has its own head, so concurrent restores cannot safely claim a new skill name.
The comparison flags additions on enabled integrations with `requires_skill_edit`.

For new authentication methods, check `usesRuntimeCredentials` and `canClear`
in `revision.ts`. Test both a destination change and any fallback triggered by
omitting a credential. See [Compare and restore revisions](../docs/integrations.md#compare-and-restore-revisions).

## Adding a kind

1. Define the kind under `packages/core/src/services/integrations/kinds/` and export it from `definitions.ts`.
2. Add a sample to `kinds/sampleConfigs.ts` and tests for the kind's behavior.
3. Add a guide in `docs/integrations/<kind>.md` with hyphens in place of underscores.
   Include the generated `../partials/integrations/<kind>.md` using the original kind ID.
   Link the guide from `docs/integrations.md` and the VitePress sidebar, then run `pnpm schemas:generate`.

The registry loads every exported definition. Routes, forms, schemas, and field references come from that registry.

```ts
export const postgres = defineIntegration({
	kind: 'postgres',
	title: 'PostgreSQL',
	description: 'Direct Postgres connection for SQL cells and SQLAlchemy.',
	category: 'database',
	brand: { color: '#4169E1' },
	schemaVersion: 1,
	configSchema: z.object({
		host: z.string().min(1),
		port: z.number().int().min(1).max(65535).default(5432),
		password: zSecret(),
	}),
	requirements: ['sqlalchemy>=2'],
	uiHints: { host: { group: 'Connection', order: 1 } },
	render({ config, instanceName }) {
		const segment = envSegment(instanceName);
		const hostEnv = `MARIMOHUB_PG_${segment}_HOST`;
		return {
			env: { [hostEnv]: config.host },
			files: [
				{
					path: `postgres/${instanceName}.json`,
					content: JSON.stringify({ host_env: hostEnv }),
				},
			],
		};
	},
});
```

The `kind` discriminator is permanent; changing it is a data migration. Keep
`render` pure and synchronous: all session-specific values arrive in its input,
and identical input must produce byte-identical output.

`requirements` is informational. It is shown in the UI and written to the
integration manifest, but the hub does not install or preflight those packages.
For installed tools, use `runtimePackages` in the render output.

## Extension points

| Extension point                                       | Responsibility                                                       |
| ----------------------------------------------------- | -------------------------------------------------------------------- |
| `configSchema`, `uiHints`                             | Validation, secret fields, generated forms, and file import controls |
| `validate`, `migrate`                                 | Cross-field rules and stored schema upgrades                         |
| `render`                                              | Pure configuration and runtime contributions for one workload        |
| `testConnection`                                      | Optional connection check through the guarded probe                  |
| `browse`, `objectBrowse`, `databaseBrowse`, `preview` | Optional data access capabilities                                    |
| `packageRegistry`                                     | Optional credential resolution before rendering                      |

Data access and connection tests are optional. All kinds share versioning, inheritance, and authorization.
Use `boundedText` for UTF-8 limits, or `textFileContent` for nonblank text files without NUL characters (64 KiB maximum).
A textarea with `file_accept: ['.sh']` imports file contents into its configuration field.

`RuntimeContributions` is the common contract for rendering, environment composition, and launch planning.
`mergeRuntimeContributions` carries its fields through each stage. Kinds that use existing contributions need no launch or adapter changes.

## Startup scripts

Render script contents through `files` and list their relative paths in `startupScripts`.
Each path must reference a file from the same integration. The bundler rejects invalid paths, duplicate execution, and file collisions.
It sorts integrations by name and preserves script order within each integration.

The shared launch planner applies the [startup script execution contract](../docs/integrations/startup-script.md).
It uses the existing setup deadline and failure reporting. A failure prevents launch and destroys the sandbox.
Only the current bundle selects scripts, so stale snapshot files cannot activate disabled hooks.
Use `workspaceLoadMode: 'copy-only'` for scripts that need local filesystem semantics, as the `startup_script` kind does.

## Runtime packages and lifecycle

Return `watch: true` to enable `marimo edit --watch` without a secondary editor. App and job launches ignore it.

`runtimePackages` accepts exact index pins such as `marimo-studio[deno]==0.4.2`.
`mergeRuntimePackages` normalizes names, combines extras, and rejects version conflicts or marimo overrides.
Paths, URLs, markers, installer flags, and version ranges are unsupported.

`SessionEnv` carries these packages to `runtimePackageCommand`.
After notebook dependency setup, this helper resolves the layer once with `uv run --with` and starts the process.
It uses the configured package registries and pins marimo to the installed base version.
The local backend supplies marimo through `uv run --with marimo` for both the version lookup and launch.
Other layer packages override base packages. Resolution failure stops launch.

The layer covers the notebook process, bridge, and children. Independent terminals use the base environment.

Resolution adds no sandbox request and uses the existing startup deadline or job execution timeout.
Boot, credential injection, and bridge upload remain concurrent.
The base environment and dependency files remain unchanged.
Removal omits the layer on subsequent launches, including snapshot restores. Caches and notebook-declared dependencies can remain.

See `kinds/marimoStudio.ts` for an example. Its experimental label is display text only.
For each new contribution, document its destination, precedence, and behavior after update, disable, delete, and snapshot restore.
Renderers cannot edit workspace files. Persistent source changes require an ownership and cleanup contract.
See [Changes and removal](../docs/integrations.md#changes-and-removal) for existing cleanup behavior.

## Presentation contributions

Return `presentation: { css, htmlHead }` from `render`; both text fields are optional (`PresentationContent`).
`composePresentation` builds separate CSS assets and one combined HTML fragment, ordered by integration name.
Assets live under `/tmp/marimohub-integrations/presentation/` and pass the bundler's path collision checks.
Their paths form `PresentationFiles`, carried by `RuntimeContributions.marimoPresentation`.
`mergePresentationFiles` deduplicates CSS paths in order and rejects conflicting HTML head paths.

Before injection, `prepareMarimoPresentation` sets `display.custom_css` in the generated `marimo.toml`, preserving editor and AI settings and resolving local compute paths.
Apps and jobs also receive `_MARIMO_APP_OVERLOAD_HTML_HEAD_FILE`, which overrides the notebook's head file for that launch.
Editors omit this override so saves cannot persist generated paths into notebook source.

Snapshot restores rebuild configuration from current contributions, leaving retained assets unreferenced when disabled.
Without an active HTML head contribution, restores set the override to the literal string `None`.
Marimo treats this as unset; an empty string does not clear the override correctly.
See [Custom CSS](../docs/integrations/custom-css.md) and [HTML head](../docs/integrations/html-head.md) for configuration precedence, scope, and user examples.

## Workspace requirements

Render `workspaceLoadMode: 'copy-only'` for tools that require local filesystem semantics, such as Studio.
The bundler and environment merger preserve this requirement from any integration.
Mount-capable launches await the existing integration result before choosing the loader. They make no additional resolution request.
Existing copy-only paths still prefetch during integration resolution and boot.
The copied workspace uses the existing save flow. Disabling the integration restores the source's normal loading policy on subsequent launches.

## Supported schema dialect

`kinds.test.ts` requires every registered kind to stay within the form
renderer's supported JSON Schema dialect:

- strings, numbers, integers, booleans, and enums;
- nested objects and discriminated unions;
- `z.record(z.string(), z.string())` for key/value fields;
- arrays of objects; and
- `zSecret()` for secret-bearing strings.

Scalar arrays and other unsupported constructs fail the schema-dialect test so
they cannot reach users as uneditable forms. `uiHints` can control presentation
such as grouping, order, widgets, and advanced sections, but must not change
validation or storage semantics.

## Render contract

Renderers emit relative POSIX file paths, mergeable YAML fragments, and
environment variables. The bundler
rejects:

- absolute paths, backslashes, empty segments, `.` or `..`;
- the reserved `manifest.json` path;
- malformed or process-sensitive environment variable names; and
- conflicting file paths or environment values across integrations.

Use `yamlFiles` only when multiple instances must contribute to one
tool-owned configuration document. Leaves must be scalar/array/object data and
must either be unique or byte-equivalent after JSON serialization; the bundler
fails on divergent values rather than choosing an owner.

Kinds live in `core`, so they cannot import vendor SDKs. Render text files and
environment variables instead. The bundle is placed under
`/tmp/marimohub-integrations`, outside the notebook workspace.

## Package registry authentication

Kinds in the `package_registry` category configure uv package indexes; user
docs are in `docs/integrations.md#package-registries`. A kind's render returns
`packageIndexes` (name, URL, default flag) and keeps credentials out of URLs.

Static Python indexes share `definePythonIndex` in `kinds/pythonPackageIndexes.ts`.
Each definition supplies its schema and a pure URL/credentials mapping.
The helper validates that mapping locally before rendering or testing a connection.
Connection tests make network requests only through `IntegrationProbe`.
Static credentials require no credential adapter.

Kinds that mint credentials (`aws_codeartifact`) declare `packageRegistry` with a credential source; the index URL still comes from the preset's `connection` mapping, which receives the minted credentials.
Before rendering, the store resolves credentials through `PackageRegistryCredentialProvider`.
The Node configuration supplies the AWS adapter and guarded probe. AWS requests use explicit credentials, never the server's ambient identity.
`static` auth uses the stored access key; `ambient` auth uses project WIF credentials from a lazy resolver that session and job callers supply.
A missing resolver or project WIF fails the render; there is no fallback to public PyPI.

The bundle combines `packageIndexes` into `UV_INDEX` and `UV_DEFAULT_INDEX`, and writes credentials to
`UV_INDEX_<NAME>_USERNAME` / `UV_INDEX_<NAME>_PASSWORD`.
A `custom_env` `UV_INDEX` is merged after the registry entries, with duplicates removed.
A second default index, or a `custom_env` `UV_DEFAULT_INDEX` that differs from the registry's, fails the bundle; an identical value is tolerated.
Restricted-viewer renders skip integrations entirely, so they get no index configuration.
In `SandboxProvisioner`, dependency setup and its timeout start after credential injection.

## Connectivity probes

`testConnection` must access the network only through the injected
`IntegrationProbe`. Never use ambient `fetch`. The probe is the deployment's
SSRF boundary: the Node adapter validates and pins resolved addresses, blocks
redirects, caps response size and time, and rate-limits requests.

HTTP-native kinds use `fetch`. Protocols without an HTTP endpoint may use
`connect` for DNS, TCP, and optional TLS reachability only; it does not validate
application-protocol authentication.

When no probe is wired, every kind reports `supports_test: false`. This is the
case for the Cloudflare Worker example because Workers do not expose the DNS
hooks needed to pin validated addresses.

Probe results and errors must never include credentials or resolved plaintext
secret values.

## Data browsing

A kind can implement `BrowseCapability` when it has an HTTP metadata API. The
capability lists namespaces, tables, and schemas. It also creates a notebook
snippet. `MARIMOHUB_DATA_BROWSER` controls access to this capability.

Object stores implement the provider-neutral `ObjectBrowser` port separately from table
`BrowseCapability`. The S3 adapter lives in `packages/object-browser-s3`; only `packages/config`
imports it. Core owns source/context/result contracts, and API/web dispatch on the advertised
`tables` or `objects` surface instead of importing provider code.

Kinds can implement `previewRows` for bounded reads through the guarded HTTP
path. Otherwise, `IntegrationDefinition.preview` emits DuckDB SQL and/or Python
programs. `DataPreviewService` selects `DuckDBWasmDataPreview` first when its
required runtime features are healthy, then `SandboxDataPreview`. Neither
executor switches on integration kind.

The DuckDB SDK lives in `packages/duckdb-wasm-runtime`. Core owns only the runtime-neutral orchestration seam.
The Node implementation locks its configuration and runs each result query in a read-only transaction.

The unbrokered runtime disables external access. Its Node file callbacks reject all remote protocols.
The configured runtime advertises `guarded-http` and uses a parent-owned HTTP broker.
It keeps `iceberg-http` as a compatibility alias.
The worker submits synchronous requests through fixed shared-memory buffers.
The parent authorizes each target, injects credentials, checks DNS results, and pins the socket.

Iceberg supports explicit S3 prefixes, parent-owned OAuth2, and catalog-vended S3 routes.
R2 uses a bearer token and a bound from the catalog URI. Other catalogs must stay within
administrator-defined storage bounds. Unsupported preview configurations use the sandbox.

Standalone S3 and Iceberg REST require separate opt-ins for ambient signing. The query gate
runs before and after secret resolution to catch concurrent integration updates.
See the [DuckDB-Wasm broker guide](./duckdb_wasm_iceberg_broker.md) for supported formats,
access checks, and tests.

The sandbox adapter renders only the selected integration. It uses
`MARIMOHUB_DATA_PREVIEW_IMAGE` and injects applicable WIF credentials.
The first sandbox preview validates the image's runtime dependencies. Replica startup
does not create a sandbox for this check. Missing or incompatible Python imports
produce an error that identifies the import and points to the image setting.
DuckDB-Wasm still initializes during replica preflight.

Per-user and process-wide limits control admission across both executors.
Deadlines bound startup and execution. A `finally` block destroys each sandbox;
DuckDB failures poison and close the affected engine slot before later traffic.

Run SQL has a separate, fail-closed `DataQueryService` contract and does not
reuse trusted preview programs. It selects an executor from the plan's engine.
The Node composition root wires a fresh DuckDB-Wasm worker per request only when
`MARIMOHUB_DATA_BROWSER=full`. The
route remains in OpenAPI while the runtime is disabled and returns `404`.
Read-only execution, one-statement validation, row, byte, memory, concurrency,
and deadline limits apply; inline execution is forbidden.

Database-native browsers use `DatabaseBrowseDefinition` and the `DatabaseBrowser` port. The
definition creates a closed connection capability from resolved configuration. Only the matching
adapter can open it. PostgreSQL uses one worker and one connection per operation. The adapter pins
guarded DNS results, preserves the original hostname for TLS, streams arrays with a cursor, and
normalizes values before they cross the worker boundary. Its query plan uses the `postgres` engine
and advertises the `postgresql` dialect. The insecure-transport switch is checked before secret
resolution.

BigQuery also implements `DatabaseBrowser`, through `packages/database-browser-bigquery`.
Its adapter signs service-account assertions and sends requests through the injected
guarded probe. It uses fixed Google API and token endpoints. Metadata and connection
tests use separate probe budgets. The core kind rejects ambient authentication before
browse operations resolve secrets. The adapter permits base-table previews only in full mode.

Google Sheets and BigQuery share the guarded HTTP client and service-account
authentication in `packages/database-browser-bigquery`, with separate token caches
and scopes. Sheets maps grid tab titles to tables under `tabs`. Only previews read
cells, including headers. Sheets metadata bypasses the server cache. A denied
read clears the tab list and all cached starters for that connection.

Databricks uses the guarded probe for OAuth M2M or a configured PAT.
Connection tests and browsing use only Unity Catalog. After cost approval,
previews and profiles recheck the table type and full name outside the schema
cache. The [Statement Execution API](https://docs.databricks.com/api/statement-execution/v1/execute-statement)
enforces `on_wait_timeout=CANCEL` even if the client disconnects before
receiving a statement ID. Check the encoded result size separately because
Databricks measures `byte_limit` before serialization.

All network access must use the injected browse probe. This probe has a separate
request budget and a larger response limit than the connection-test probe.

Browse errors must not include secrets. `defineIntegration` replaces transport
errors with a generic failure. It also replaces a `DomainError` that contains a
schema-marked secret value.

`browse.available(config)` checks whether the hub supports one stored instance.
For example, it can reject unsupported authentication methods or TLS material.
This function receives secret placeholders, so it must not inspect secret
values.

The kind descriptor reports theoretical support in `data_support` and installed
adapters in `browse_surfaces` and `supports_sql`. The `GET …/browse` route checks
the caller’s operations on one connection. Metadata and previews require
`integration.use`, while SQL requires `integration.manage`.

The API resolves a browse ID in the project tier before the organization tier.
A project integration shadows an organization integration with the same name.
Browse operations do not write to the bucket.

Data and MCP share a per-replica cache of up to 1,024 results and 1,024
listing or schema IDs. A miss counts against each caller’s rate limit, even
when callers share a provider read. Before caching or returning metadata,
Hub rechecks access and the connection revision with a fresh request memo.
This includes pages fetched during table search.

A provider denial retires the ID for that user, project, and connection
revision. This invalidates all page sizes and cursors for a listing, or all
pending replies for a schema. A superseded read cannot evict a newer refresh.

SQL completions and managed AI SQL share a separate five-minute schema cache.
Each request checks `integration.manage`, SQL availability, and table access.
A warm hit needs only that initial check. On a miss or expiry, the loader
rechecks access and revision before storing the snapshot. Callers that join
the load recheck their own access before using it. The schema endpoint sends
`Cache-Control: no-store` so browsers cannot bypass these checks.

S3 content routes are the raw-response exception to the JSON envelope on success. They authorize
and resolve the integration before opening a stream, accept at most one byte range, set no-store and
nosniff headers, sanitize `Content-Disposition`, and release the provider client on completion,
failure, deadline, or client cancellation. Pre-stream failures still use the standard envelope.

Metadata lists use a short state-token cache. Short-lived federated credentials are cached in memory
until their refresh window; details, search, previews, tags, versions, streams, provider clients, and
failures are not cached. Explicit preview/download reads append audit events; navigation does not.
Live S3 transport behavior is covered by
`objectBrowseContract` against pinned MinIO in the Object browser conformance workflow.

Servers differ in pagination and namespace addressing, so the `iceberg_rest`
client filters listings to direct children, stops on a non-advancing page
token, and honors a `namespace-separator` declared by `/v1/config`.

Every browsable kind must provide a shared live suite: `browseContract`
(`@marimo-hub/core/testing/browse-contract`) pins the cross-kind guarantees —
roots without descendants, exact direct children under a parent, tables in
their namespace, schema round-trip — while the kind supplies config, probe,
and seeding. See `icebergRest.browse.live.test.ts` for the shape; suites gate
on a `MARIMOHUB_TEST_*` env var and skip otherwise. On every PR, the
`Catalog conformance` workflow runs the Iceberg REST, Trino, ClickHouse, and
PostgreSQL suites against pinned containers. Add new container-backed kinds
and their env vars there. Run the hosted suites for
[Databricks and BigQuery](#databricks-and-bigquery-live-suites) and
[Snowflake](#snowflake-oauth-live-test) separately.

## Secrets

Mark secret-bearing string fields with `zSecret()`. The framework derives their
paths from JSON Schema and transforms values through three shapes:

| Context   | Shape                                           |
| --------- | ----------------------------------------------- |
| Authoring | Plaintext string or the keep marker             |
| Stored    | `{ $secret: { kind: 'managed', envelope: … } }` |
| API read  | `{ $secret: { set: true } }`                    |

Encryption context combines the integration head path with the wildcard field
path. A secret in an array therefore remains decryptable after item reordering,
but an envelope copied to another integration or field does not.

Every array item that contains `zSecret()` must have a required, unique, and
stable `name` field. Keep-marker resolution uses this field to match an edited
item to its stored value. Without it, matching falls back to the array position.
Deleting or reordering items can then attach stored ciphertext to the wrong
item.

The `custom_env.secret_bundles` schema follows this rule. Its deletion and
reorder tests make sure that each retained ciphertext stays with its named
bundle. Add the same coverage for every new secret-bearing array.

Do not move a `zSecret()` field in a normal schema migration. Its envelope is
bound to the old path and must be decrypted and resealed under the new one.
Until a dedicated resealing migration exists, treat a secret-field rename as
unsupported.

## Schema evolution

Bump `schemaVersion` for incompatible config-shape changes and provide a
stepwise `migrate(stored, fromVersion)` implementation. Migrations receive the
stored shape, including secret envelopes, and must preserve those envelopes
unchanged.

Reads fail closed when:

- the stored schema version is newer than the running deployment;
- a migration step is missing;
- the migrated config no longer matches the current schema; or
- a secret envelope appears outside a registered secret path.

The store applies migrations before redaction, keep-marker resolution, testing,
and session rendering so every consumer sees the current shape.

## Tests

### Databricks and BigQuery live suites

The warehouse suites read dedicated, pre-existing test resources. They do not create or delete
cloud resources. Ordinary tests use deterministic fixtures and run the same browse contract.

Set these environment variables before a live run:

| Provider   | Configuration variable             | Fixture variable                    |
| ---------- | ---------------------------------- | ----------------------------------- |
| Databricks | `MARIMOHUB_TEST_DATABRICKS_CONFIG` | `MARIMOHUB_TEST_DATABRICKS_FIXTURE` |
| BigQuery   | `MARIMOHUB_TEST_BIGQUERY_CONFIG`   | `MARIMOHUB_TEST_BIGQUERY_FIXTURE`   |

Configuration values are JSON. Databricks uses its integration configuration with a PAT or
OAuth M2M credentials. BigQuery uses `provider: "bigquery"`, `project_id`, and `credentials_json`.
The latter contains the service-account key as a JSON string. Supply credentials through your
test environment's secret manager.

Each fixture value follows `BrowseContractFixture` in `packages/core/src/testing/browseContract.ts`.
For Databricks, use `hierarchy: "two-level"`, a catalog root, at least two schema children,
and a table in the first child. For BigQuery, use `hierarchy: "flat"`, a dataset root,
an empty children array, and a base table. Set `grandchild` to an empty string in both fixtures.
Include the expected columns. BigQuery can also include expected preview rows.

```sh
pnpm --filter @marimo-hub/core test src/services/integrations/kinds/databricks.browse.live.test.ts
pnpm --filter @marimo-hub/database-browser-bigquery test src/bigquery.live.test.ts
```

Each suite skips when either variable is absent. These hosted-provider suites do not run in
the container-based catalog workflow. Record live results separately from fixture test results.

### Snowflake OAuth live test

Use a dedicated, publicly reachable account and a restricted OAuth token.
Set these variables with the prefix `MARIMOHUB_TEST_SNOWFLAKE_` in the test environment.

- `ACCOUNT` and `TOKEN` identify the account and short-lived access token.
- `ROLE` must see `DATABASE`. Set `DENIED_ROLE` to an existing role the token cannot use.
- Optional `FIXTURE` enables `browseContract`. Supply a JSON `BrowseContractFixture`
  with `hierarchy: "two-level"`, the database as `root`, all visible schemas as
  `children` (at least two), and `grandchild: ""`. Specify a `table` in the first
  schema and its `expectedColumns`. Use exact names, including `INFORMATION_SCHEMA`
  if visible.

```sh
MARIMOHUB_TEST_SNOWFLAKE_LIVE=1 pnpm --filter @marimo-hub/config exec vp test run src/snowflake.live.test.ts
```

The suite reads existing metadata only. Use a small catalog because the contract
requests two items per page.

### Repository checks

Add kind-specific coverage to
`packages/core/src/services/integrations/kinds/kinds.test.ts`. The shared tests
enforce:

- deterministic rendering;
- the supported schema dialect;
- collision-free static outputs;
- no ambient network access from probes; and
- registry descriptors that can be serialized for the web form.

Also test URL encoding, authentication headers, sensitive-field handling,
connectivity responses, and any kind-specific validation. Run the repository
done criteria before finishing:

```sh
pnpm check
pnpm typecheck
pnpm test
pnpm build
```

## Logging runtime

The `otlp_logs` kind renders typed `logging` destinations and no `runtimePackages`.
[Remote logging](../docs/integrations/otlp-logs.md) documents configuration, delivery limits, and process startup cost.

`SandboxProvisioner` writes the bootstrap and destination configuration to the fixed directory `/tmp/marimohub-logging`.
Each launch overwrites the previous credentials there. Credentials stay outside the integration manifest.
After uv selects the package environment, the launch command adds that directory to `PYTHONPATH` for the workload command only.
Launches without logging contributions leave retained bootstrap files inactive.

The bootstrap chains an existing `sitecustomize` and initializes once per process, including spawned kernels.
It attaches handlers to the root and marimo loggers and suppresses duplicate records.
It does not change global OpenTelemetry providers.

Each destination has a bounded queue and a background thread.
The thread sends [OTLP/HTTP JSON](https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding) with `urllib.request`.
The exporter uses only the Python standard library and starts no other process.
Records keep timestamps, structured attributes, and exceptions.
The exporter reads trace context only when the notebook already loaded the OTel trace API.

Each batch gets two HTTP attempts. Their socket timeouts share a two-second budget.
A retry waits for jitter, or for `Retry-After` when it fits the budget.
Partial acceptance is not retried. Response bodies are read up to 64 KiB and never appear in diagnostics.

Two marimo compatibility hooks keep remote verbosity (`_loggers.set_level`) and flush before kernel `os._exit()` (`handlers.construct_sigterm_handler`).
Normal exit and multiprocessing finalization call the same shutdown function.
Each hook initializes independently after handler installation. A failed hook emits a diagnostic, and log export continues.

Forked children inherit the hooks without rerunning `sitecustomize`.
An at-fork callback replaces inherited handlers, queues, locks, and workers, and does not replay parent records.
Multiprocessing clears its finalizer registry after that callback, so a separate multiprocessing callback restores the child's shutdown finalizer.
The exporter skips system-proxy discovery because on macOS it can crash a forked child through CFNetwork.

The `otlp_logs` connection test probes the configured URL through `IntegrationProbe`, with the same header validation and credentials as runtime export.
It posts an empty `resourceLogs` array and never returns response bodies or transport error text.
All custom header values are secrets, including tenant identifiers. A later plain-header field can be additive without moving existing secret paths.

### Runtime tests

Use a Python environment with the marimo, uv, and test dependency versions from `.github/workflows/ci.yml`.
Run the suite with that environment:

```sh
PATH="/absolute/path/to/venv/bin:$PATH" \
MARIMO_INTEGRATION_PYTHON=/absolute/path/to/venv/bin/python \
pnpm exec vp test packages/core/src/services/runtime/logging.integration.test.ts
```

The suite executes the generated bootstrap in real Python and marimo processes and decodes JSON with the official Protobuf schema.
It covers marimo sessions, absent and old OTel packages, typed attributes, retries, partial acceptance, and bounded shutdown.
OTel packages are test dependencies only. Compatibility cases install OTel 1.20.0 into disposable environments.
CI enables this suite. Without `MARIMO_INTEGRATION_PYTHON`, tests are skipped.

## Embedded notebook launches

A trusted embedding host can supply `hostIntegrations` to the in-process
`launchNotebookSession` API. These are code-defined defaults for that launch.
They have no stored version, management route or secret resolution. Use
organization or project integrations for administrator-managed configuration.

```ts
const hostIntegrations: HostIntegration[] = [
	{ css: notebookStyles },
	{ env: notebookDefaults },
	{ editor: { config: () => loadPreferences(userId) } },
	{ editor: { env: editorDefaults, config: (sessionId) => sessionConfig(sessionId) } },
];
```

Common CSS is appended to deployment branding before project styles. Environment
variables and TOML tables merge in registration order, with later values winning.
Project variables and Hub-owned environment values take precedence over host
defaults. Hub applies its sharing, home and AI policy after host TOML.

Only new, non-isolated persistent editors receive `editor` contributions.
Reused sessions keep their original settings. Keep personal data and credentials
out of shared CSS and environment defaults.

For an isolated editor, launch as the project owner with `isolatedEditor: true`.
Set `initiatorId` to the host user's ID. The host must assign a separate local
notebook ID per user, authorize each access and manage retention. Hub persists
workspace edits and checks the initiator on reuse. Isolated sessions omit
personal homes, editor defaults, project credentials, secondary surfaces and
filesystem snapshots.

Before copying a live workspace, use `sessionCaptureCoordinator(deps).capture`
with `includeWorkspace: 'required'`. Check for both a durable notebook and a
captured workspace. File reads can fail even when notebook publication succeeds.
