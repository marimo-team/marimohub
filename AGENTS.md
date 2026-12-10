# AGENTS.md

Guidance for coding agents working in this repository (a pnpm + vite-plus
TypeScript monorepo for marimohub). Read this before making changes.

## Build / test / lint commands

| Purpose          | Command                          | Expected on success |
| ---------------- | -------------------------------- | ------------------- |
| Install          | `pnpm install --frozen-lockfile` | exit 0              |
| Check (fmt+lint) | `pnpm check`                     | exit 0, no errors   |
| Typecheck        | `pnpm typecheck`                 | exit 0, no errors   |
| Tests            | `pnpm test`                      | all pass            |
| Coverage         | `pnpm test:coverage`             | report (v8)         |
| Build            | `pnpm build`                     | exit 0              |

The toolchain is **vite-plus** (`vp`). `pnpm check` runs `vp check`
(format + lint; it does not run the TypeScript compiler). `pnpm typecheck` runs
`vp run -r typecheck` — each package's `tsc --noEmit`. CI runs both. `pnpm test`
runs the root tests and each package's `test:vitest` task; `pnpm build` builds every package.
Use these as the done-criteria for any change.

While iterating, run the affected test files from their package, for example
`pnpm --filter @marimo-hub/server test run src/sandboxProxyWs.test.ts`.
Run the affected package typechecks and update docs snapshots with the prose they cover.
Finish regression coverage (including HTTP coverage for route changes) before
starting repository-wide verification. Run `pnpm verify` to execute check,
typecheck, test, and build in sequence, stopping at the first failure.
If a test flakes, retry that file with any diagnostic worker or timeout flags.
Keep the standard `pnpm test` invocation for full runs: changing its arguments
changes the cache keys across packages.
Use the repository command for the full web suite during final verification.
A direct `vp test` run bypasses the task cache and repeats that work.

The recursive tasks already run packages concurrently. Starting the four commands
together compounds CPU and memory pressure when several worktrees share a machine.
After an unexpected cache miss, run `pnpm exec vp run --last-details` before the
next Vite Task command replaces the summary.

Local worktrees share pnpm's package store. Each worktree has its own Vite Task
results in `node_modules/.vite/task-cache`. If experimenting with warm starts,
restore a snapshot from a completed run after installing dependencies. Check hits
for typecheck, build, and test separately: Vite+ 1.3.0 can fingerprint the
absolute checkout path in the arguments for `vp pack` and `vp test`.

Every workspace package's `vite.config.ts` comes from `@marimo-hub/vite-config`
(`packages/vite-config`, declared as a devDependency): `libraryConfig()` for
libraries, or `testTasks` spread into a bespoke config. Most package test scripts run
`vp run test:vitest`, a task whose cache config excludes Vitest's on-disk caches
and fingerprints the test opt-in environment variables; a plain `vp test` script
is never cached by Vite Task. A new package copies one of its neighbours. The
repository root's own `test:root:vitest` task reuses the same `vitestTaskCache`
and runs the cross-package metadata placement check. To run the durability tests
with the same cache entry used by full verification and CI, use
`pnpm exec vp run @marimo-hub/server#test:durability`.

## Architecture

- **Ports and adapters.** Every external dependency — storage, compute, identity
  — sits behind a TypeScript interface (a _port_). The domain depends on the
  interface, never on a vendor SDK.
- **`packages/core`** holds the domain model, services, and the port interfaces.
  It imports **no vendor SDK** — nothing that speaks to a specific provider or
  performs I/O. Its deps are generic, side-effect-free utilities only: `ulidx`, `colorjs.io` (shared hub/notebook palette generation),
  `croner` (cron evaluation for notebook jobs; no timers are ever started),
  `zod`, `parse5` (in-memory HTML text extraction), `better-all`, `tldts` (public suffix parsing for cookie isolation),
  `@opentelemetry/api` and `@opentelemetry/api-logs` (no-op
  tracing/logs facades unless an entrypoint registers a provider), the format
  serializers `smol-toml` and `yaml` (core renders `marimo.toml` and integration
  config files), `fflate` (in-memory archive decompression for workspace
  ingest), and the framework-free `./bridge` and `./retry-store` subpaths of the
  workspace library `@marimo-hub/host-protocol` (see below). A
  serializer is a pure function, not a vendor, so a
  port around it would buy no substitutability.
  Anything that _reaches_ something — a store, a cluster, an IdP — is a port.
- **Adapters** (`packages/storage-*`, `packages/compute-*`, `packages/auth-*`,
  `packages/object-browser-*`, `packages/notify-*`, `packages/source-control-*`,
  `packages/search-bucket`, `packages/embeddings-http`, `packages/metadata-*`, and the
  credential, secret, and DuckDB runtime packages) implement the ports.
  `packages/api` wires the services to Hono/OpenAPI routes via
  `@hono/zod-openapi`.
- **`packages/config`** is the ONLY package that imports concrete adapters: it
  reads `MARIMOHUB_*` env vars, selects an adapter per `*_BACKEND` selector, and
  wires the system together.
- **`packages/host-protocol`** is the platform-neutral marimo host protocol server over a
  `HostPlatform` port: routing, problem responses, SSE streams, catalog diffing,
  Idempotency-Key semantics, and runtime ID rewriting. It depends only on `hono` and `zod`.
  The hub adapter is `createHubHostPlatform` in `packages/api/src/host`; core's
  `HostRetryStore` implements the retry port. Core imports only the framework-free `./bridge`
  (loopback Python client and schemas) and `./retry-store` (retry contract) subpaths;
  `dependencyRule.test.ts` fails on any other import path.
- **Project chat's turn runner lives in `packages/api/src/chat`**, not core: it
  depends on the vendor-neutral `ai` SDK and the in-process MCP tool server. Core
  keeps the conversation record and its invariants (`ConversationService`); the
  concrete model is still built in `config`. Do not use this as precedent for
  moving other domain logic into `api`.
- **Entrypoints** compose everything: `apps/server` (Node, for Docker/k8s) and
  `examples/cloudflare-worker` (Cloudflare Workers). See
  [`development_docs/architecture.md`](./development_docs/architecture.md).

## The dependency rule

Dependencies point **inward only**. `core` and `api` never import an adapter;
adapters depend on `core`'s port interfaces. `config` (and the entrypoints) are
the only places concrete adapters are imported. **Reject PRs that violate this**
— for example, an adapter import in `packages/core` or `packages/api`. The rule
is enforced mechanically: a
`no-restricted-imports` override in `vite.config.ts` (files `packages/core/**`,
`packages/api/**`) bans `@marimo-hub/{storage,compute,auth,credentials,secrets}-*`
imports, `@marimo-hub/{notify,object-browser,database-browser,source-control,search,embeddings}-*`
imports, `@marimo-hub/{duckdb-wasm-runtime,postgres-runtime}`, `@marimo-hub/metadata-*`, and
`@marimo-hub/notebook-bridge` (including its subpaths). A colocated `package-dependencies.test.ts` in
each of `core` and `api` fails if one of these packages appears in its
`package.json`.

Adapters use focused core exports such as `@marimo-hub/core/errors`,
`@marimo-hub/core/ports/bucket`, and `@marimo-hub/core/testing/contract`.
The root, ports, testing, and search barrels are prohibited in adapters, including type
imports: traversing their re-exports makes unrelated core changes invalidate
adapter task caches. Service-backed integration tests can use the focused
`@marimo-hub/core/testing/workspace-fixtures` export.

## Conventions

- Use `hub.marimo.io/` for new Kubernetes label and annotation keys.

- **Formatting** (from `.oxfmtrc.json`): tabs for indentation, single quotes,
  semicolons, `printWidth: 100`, `trailingComma: all`. Run `pnpm check` (or
  `vp fmt`) before finishing; CI fails on unformatted files.
- **Tests** are colocated `*.test.ts` files using **vitest**, with the
  `MemoryBucket` test double imported from `@marimo-hub/core/testing/memory-bucket`. Reusable
  conformance suites live at `@marimo-hub/core/testing/contract` (`bucketContract`,
  run by every storage adapter), `@marimo-hub/core/testing/compute-contract`
  (`computeContract`, run by the hermetic compute adapters), and
  `@marimo-hub/core/testing/browse-contract` (`browseContract`, run by every
  browsable integration kind against a live catalog — env-gated, served in CI by
  the `Catalog conformance` workflow). Result-envelope
  assertions (`expectExecResult`, `expectFileResult`) are exported from
  `@marimo-hub/core/testing/result-assertions` — prefer them over hand-rolled `{ success, … }` checks.
- **API response envelope** is always `{ success: true, data }` or
  `{ success: false, error: { code, message } }` (see `packages/api/src`).
  Exceptions: routes serving raw content (e.g. the notebook HTML snapshot at
  `GET …/notebooks/{nid}/html`) return the bytes directly on success; their
  errors still use the envelope. `GET …/working-branch/saves/{save_id}/recovery`
  returns a raw ZIP. `GET /api/wif/v1/credentials` also returns a
  raw body: the AWS container credential protocol requires it.
  `/api/host/v1` uses the marimo host protocol's JSON, SSE, and RFC 9457 problem responses.
  `/api/run-follow/v1` serves a live run's follow view: marimo's health probe, a read-only SSE
  stream, and RFC 9457 problems for other marimo routes.
- **Committed specs.** `packages/api/openapi.yaml` and
  `internal/schemas/{bucket,integrations}.yml` are generated from the zod
  schemas; drift tests fail the build when they are stale. Regenerate with
  `pnpm schemas:generate`. CI diffs each spec against `main` with oasdiff and
  fails on breaking changes. See `internal/schemas/README.md`.
  `/api/app-jobs/v1`, called by the in-sandbox `marimohub.jobs` client, is outside
  `openapi.yaml`; `packages/api/src/jobs/appJobs*.test.ts` pins its contract.
- **Frontend** (`packages/web`) is a React 19 SPA using Tailwind v4
  (`@tailwindcss/vite`) with shadcn-style UI (`class-variance-authority`,
  `clsx`, `tailwind-merge`, `lucide-react`, `sonner`) plus
  `react-aria-components`, TanStack Query, and React Router. Helpers live in
  `src/lib/utils.ts`; theming in `src/context/ThemeContext.tsx`; UI primitives in
  `src/components/ui/`. It is plain CSS **no longer** — use Tailwind utilities.

## Workflow

- Use a Conventional Commit title for each PR. Omit headings and test plans from the PR description unless explicitly requested.

- **Documentation targets the latest code**, including unreleased features. Describe
  current behavior and configuration. Do not add historical upgrade walkthroughs,
  old-version workarounds, or compatibility matrices to the guides.

- **Final task: remove AI slop comments.** Always add a to-do item to the end of
  your task list to review your changes and strip AI-slop comments — verbose
  restatements of what the code plainly does, narration of the change ("now we
  also…"), or obvious-from-signature doc blocks. Keep only comments that explain
  _why_ (non-obvious intent, invariants, gotchas), matching the surrounding
  style.

## Key invariant

`_system/catalog.json` (see `packages/core/src/paths.ts`) is the only mutable
pointer in the catalog snapshot chain. All writes to this object go through
`CatalogService.mutateSnapshot`
(`packages/core/src/services/catalog/CatalogService.ts`). This method uses an
ETag compare-and-swap (conditional PUT) with retries. There are two exceptions:
`CatalogService.initialize()` creates the pointer once with create-if-absent, and the
private `CatalogService.commitRecovery`, reached only from `recover()` with writers
stopped, replaces it with one ETag CAS.

These CAS-managed records also have one writer each:

- `MigrationService` owns `_system/migrations/{id}.json`: batch leases, cursors, and permanent completion receipts. Domain writes remain with their existing owners.

- `NotebookMoveService` owns `_system/notebook-moves/{nid}.json`, the destination receipt at
  `projects/{pid}/cancelled-notebook-moves/{nid}.json`, the `move_id` fence on notebook and preview
  metadata, and the source catalog's `moving` stamp (via `mutateSnapshot`). Other owners copy their
  records under its lease. See [move recovery](development_docs/notebook_moves.md#stuck-moves).
- `BucketSearchIndex` owns `_system/search/projects/{pid}/{source}/head.json`, immutable search snapshots, and retained deletion tombstones. `SearchIndexer` owns resumable crawl checkpoints, immutable pages, and `_system/search/cursor.json`. A notebook move's publishing `mutateSnapshot` write sets `search_refresh` on both project entries to request fresh crawls.
- `IdempotencyService` owns the response and delivery claim records at
  `_system/idempotency/{digest}.json` and their retention cursor at
  `_system/idempotency-prune-cursor.json`. Retain released records to fence key reuse.
- `ProjectService` owns the retention cursor at `_system/project-purge-cursor.json`.
- `NotebookService` owns the retention cursor at `_system/notebook-purge-cursor.json`.
- `NotebookService` owns each local notebook `source.json` publication head, immutable version payloads, and capture sidecars. Every accepted capture, including unchanged content, advances that head with ETag CAS. Editor handover and artifact GC use the same publication fence.
- `SessionService` owns session stop attempts, bounded receipts, save-dirty generations, durable-capture acknowledgements, the pending terminal publish request and its renewable confirmation lease, and the startup progress and startup-completion receipt fields in each session record. It keeps immutable PR text and verified commit SHAs under the notebook’s `publish-requests/{id}/` prefix and removes them on replacement, dismissal, or terminal session reaping.
- `NotebookService` owns the notebook artifact rotation cursor at
  `_system/notebook-gc-cursor.json`, written by CAS in `sweepNotebookArtifacts`.
- `MaintenanceService` owns the snapshot-expiry cursor at `_system/snapshot-expiry-cursor.json`,
  written by CAS in `expireSnapshots`. Retention cursors are disposable: a corrupt one restarts
  its scan and is CAS-replaced.
- `ThumbnailService` owns each notebook-local `thumbnail.json` CAS record, immutable
  `thumbnails/{id}.png` images, and create-once `thumbnail-attempts/{sandbox-id}.json` markers.
- `DeepLinkService` owns each slug at `_system/deep-links/{slug}.json` and each
  notebook-local `deep-links/{slug}.json` index marker. Global records use CAS
  release markers and must not be deleted.
- `SourceControlAccountService` owns `_system/source-control-accounts/{user-id}/head.json`, each connection record, and `_system/source-control-account-cleanup.json`. Retain heads and credential-free connection tombstones to fence delayed callbacks and refreshes.
- `NotebookAgentHistory` owns each notebook-local `agent-history/{user-id}.json` record. Restore uses CAS to assign the exclusive session that can save chats.
- `IdentityService` owns each identity at `_system/identities/{user-id}.json`.
- `CliAuthorizationService` owns each short-lived CLI login grant at
  `_system/cli-authorizations/{authorization-id}.json`.
- `OAuthClientStore` owns each registered client at
  `_system/oauth-clients/{client-id}.json`.
- `OAuthAuthorizationService` owns each short-lived MCP OAuth grant at
  `_system/oauth-authorizations/{authorization-id}.json`.
- `HostRetryStore` owns each host mutation claim and receipt at
  `_system/host-retries/{digest}.json` and its expiry markers under
  `_system/host-retry-expiry/`. The backfill cursor lives at
  `_system/host-retry-cleanup.json`, updated by CAS. Keep the CAS head after receipt expiry. Claims are reclaimable after a five-minute lease
  if undispatched, or two to four minutes after the first claim if runtime-bound. Other
  dispatched claims never expire.
- `OAuthRateLimitService` owns each shared MCP OAuth request window at
  `_system/oauth-rate-limits/{endpoint}.json`.
- `ConversationService` owns each private chat conversation at
  `projects/{pid}/conversations/{uid}/{cid}.json` (turn claim, stop flag, and
  consent decisions included) and the per-user index `…/{uid}/_index.json`.
- `ChatPermissionStore` owns remembered chat consents at
  `projects/{pid}/chat-permissions/{uid}.json`.
- `ProjectAlertStore` owns each project alert configuration at
  `projects/{pid}/alerts.json`.
- `SessionService` owns each per-user session index at
  `_system/session-index/users/{user-id}.json`. It is a CAS-managed projection;
  cap checks validate session records, and lifecycle sweeps reconcile membership.
- `SessionService` owns each editor claim at
  `_system/editors/{pid}/{nid}.json`.
- `WarmPoolStore` owns each deployment warm-pool record at `_system/warm-pools/{backend}.json`, including creation reservations, claims, and pending reclamation.
- `AppPoolStore` owns each app pool at `_system/app-pools/{pid}/{nid}.json`,
  including reservations, account assignments, visit leases, and retained deletion tombstones.
- `SessionService.claimApp`/`releaseApp` owns each legacy app claim at
  `_system/apps/{pid}/{nid}.json`.
- `SessionService` owns each monotonic version-prune cutoff at
  `_system/version-prune-cutoffs/{pid}/{nid}.json`.
- `NotebookPreviewService` owns each preview CAS record at
  `_system/previews/{pid}/{nid}/{preview-id}.json`, and hidden immutable runtime notebooks. Admission reservations and pruning share this
  CAS record. Runtime metadata uses `preview-runtime.json`, never `meta.json`.
  Deletion records remain until cleanup and grace complete. Runtime notebooks
  never enter the catalog and inherit live parent authorization.
- `PreviewStore` owns the bounded project membership and artifact reservations at
  `_system/preview-projects/{pid}.json`, seven-day receipts at `_system/preview-receipts/{pid}.json`,
  preparation claims, the rotation cursor, and the bounded (1,000-project) `pending` priority queue at `_system/preview-work.json`, and `_system/preview-cleanup-cursor.json`.
  Active PR automation groups, retention decisions, event ordering, and pending memberships
  also live in its project CAS head. Desired membership excludes runtime preparation, leases,
  admissions, revisions, and cleanup deadlines. Retired groups move to permanent CAS tombstones
  at `_system/preview-automations/{pid}/{automation_key}.json` before leaving the project head. It also owns removable active-project markers at `_system/preview-active-projects/{pid}/{work_id}.json`.
  Marker removal must CAS-fence the project head first; each activation uses a new work ID.
  Retain these CAS heads; remove individual preview records after confirmed cleanup.
- `WorkingBranchService` owns `_system/working-branches/`: immutable creation receipts,
  notebook `head.json` CAS records, save `receipt.json` CAS records, immutable captured
  source payloads, and the bounded cleanup cursor. Head records fence publication and
  retain deletion tombstones. Keep creation and save receipts after payload expiry;
  saves in `ref_dispatched`, `remote_committed`, or `hub_synced` retain their capture until
  they finish, and their baseline while the save is `active_save` and the notebook exists.
  A dispatch unconfirmed after 15 minutes finishes as `conflict` on the next retry.
  `WorkingBranchStore` implements its CAS claims; `SyncedNotebookService` takes the `head.json`
  lease through that store on each pull sync of a working-branch notebook, and notebook
  deletion retires the claim through it.
- `NotebookProposalService` owns each proposal publication at
  `projects/{pid}/notebooks/{nid}/proposals/{proposal-id}/publication.json`.
- `ProjectIntegrationsStore` owns each project integration head at
  `projects/{pid}/integrations/{iid}/integration.json`.
- `OrgIntegrationsStore` owns each org integration head at
  `_system/integrations/{iid}/integration.json`.
- `SandboxDiagnosticLease` owns each per-admin diagnostic lease at
  `_system/sandbox-diagnostics/{user-id}.json`.
- `NotebookImportService` owns the CAS item receipts at
  `projects/{pid}/imports/{import-id}/items/{entry-sha256}.json`
  (`preparing | publishing | complete | expired`).
  Its preparation record and uploaded snapshot are immutable. Attempts use distinct
  notebook IDs. Only `NotebookImportService` calls `NotebookService.publishImportNotebook`,
  and only after fencing its receipt to `publishing`.
  Receipts are retained 7 days past import expiry for reconciliation and late-attempt
  cleanup; then maintenance deletes the whole import prefix.
- `ResumableUploads`, scoped by `NotebookWorkspaceService` or the object-upload routes,
  owns upload receipts and the reservation index at
  `projects/{pid}/notebooks/{nid}/uploads/{id}.json`, `.../uploads/index.json`,
  and `projects/{pid}/object-uploads/{id}.json`, `.../object-uploads/index.json`.
  Staged parts under `{id}/parts/{n}`, relative to each upload prefix, are immutable.
  Direct workspace uploads on S3 and R2 reserve each part checksum by CAS before
  sending bytes to an isolated multipart session. Other backends use staged parts.
  Publication is fenced by CAS;
  an uncertain publication is never replayed. Maintenance retains receipts for
  seven days past expiry to clean up late parts and native multipart uploads.
- `NotebookWorkspaceService` owns each short-lived workspace mutation claim at
  `projects/{pid}/notebooks/{nid}/workspace_mutation_claim.json`.
- `JobsService` owns each job definition head at
  `projects/{pid}/notebooks/{nid}/jobs/{jid}/job.json`, each immutable
  `job-index/{created-at}_{jid}.json` pagination entry, and the snapshot's
  per-notebook `jobs` index (written through `mutateSnapshot`). Sole exception:
  `CatalogService.recover` rebuilds that index during offline recovery, only when
  `--writers-stopped` is asserted.
- `JobRunService` owns the bounded retention CAS cursor at `_system/job-prune-cursor.json`
  and each job-local `prune-runs.json` and `prune-occurrences.json` CAS cursor,
  and each run record at
  `projects/{pid}/notebooks/{nid}/jobs/{jid}/runs/{rid}/run.json`, each
  immutable occurrence claim at `…/jobs/{jid}/occurrences/{key}.json`
  (create-if-absent), each immutable newest-first history entry at
  `…/jobs/{jid}/run-index/{reverse-ulid}.json`, and each execution/finalization
  marker at `_system/job-runs/{pid}/{rid}.json` (create-once, deleted after
  terminal side effects finish). `JobRunService` also owns the per-job operation claim at
  `_system/job-operations/{pid}/{nid}/{jid}.json` and deletion fence at
  `_system/job-deletions/{pid}/{nid}/{jid}.json`. Run outputs under `runs/{rid}/`
  are write-once. `JobRunService` also owns the create-once project run locators at
  `projects/{pid}/run-index/{reverse_ulid}.json`; run records stay authoritative
  ([`development_docs/project-run-history.md`](./development_docs/project-run-history.md)).
- `MetadataTransfer` (`packages/metadata-postgres/src/transfer.ts`) owns the backend marker at
  `_system/metadata-backend.json` by ETag CAS; hosts only read it at startup.

Each integration store owns the `integrations/_admissions.json` CAS record in its scope.
It bounds concurrent creates and fences expired reservations against their staged head ETags.
Each integration store also owns its immutable `versions/{n}.json` history and
its `integrations/_names/{name}.json` uniqueness claim. Version writes use
create-if-absent. Name claims use the same pattern as app claims.

Deleting a notebook or project can delete its subordinate claims and objects as
cleanup, except app pool records (retain their deletion tombstones and members awaiting reclamation)
`PreviewStore` records (retain project heads, automation tombstones, and unexpired idempotency receipts),
and `WorkingBranchService` heads (retain deletion tombstones).
Everything else is immutable, append-only, or an operational record,
such as a session, identity, token, or secret. Do not bypass the owners listed
above.
See [`development_docs/bucket_spec.md`](./development_docs/bucket_spec.md).

## Outstanding work

See [`plans/`](./plans) for planned changes and their status.
