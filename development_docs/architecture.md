# Architecture

marimohub is a self-hostable platform for storing, managing, and running
[marimo](https://marimo.io) notebooks. It is built as a small set of **modular
components connected by stable interfaces**. Each component has one job and one
interface (a _port_); concrete technologies plug in behind that interface as
_adapters_, and every component can be swapped without touching the rest of the
system.

> **The one idea to take away:** marimohub is not tied to any provider. It is a
> provider-agnostic core with interchangeable adapters. Swap the storage adapter
> and it runs on MinIO; swap the compute adapter and it runs on Modal; swap the
> auth adapter and it runs behind any OIDC provider. Nothing in the domain logic
> knows which adapter is loaded.

---

## 1. Design Principles

1. **Ports and adapters.** Every external dependency sits behind a TypeScript
   interface. This includes storage, compute, identity, external data, secrets,
   credentials, and notification delivery. Domain services depend on these
   interfaces, never on vendor SDKs. To add a provider, implement its interface
   and register the adapter.
2. **Config-driven for the common case, library-based for the complex case.**
   A standard deployment is configured entirely through prefixed environment
   variables (`MARIMOHUB_*`). When you need behavior the config surface doesn't
   expose — a bespoke storage backend, a custom authorizer, an embedded
   deployment — you import the packages and wire the adapters yourself in code.
3. **No database by default.** All durable state — notebook content, metadata, project
   membership, audit events — lives in the storage layer. There is no separate
   database to provision or run schema migrations against unless the optional
   PostgreSQL metadata backend ([metadata_storage.md](./metadata_storage.md)) is enabled. The object store
   **is** the database, though: it is the one thing you must back up, and it has
   a real operational story (backup/DR, retention, recovery, rolling-upgrade
   compatibility, observability) — see [`operations.md`](./operations.md). (The
   storage schema itself is in [`bucket_spec.md`](./bucket_spec.md).)
4. **The API is the contract.** The boundary between frontend and backend is a
   versioned OpenAPI 3.1 spec. Any client — the bundled SPA, a CLI, a third-party
   integration — speaks the same documented HTTP surface.
5. **Deploy anywhere.** Because the components are decoupled from their
   providers, the same code deploys to Cloudflare Workers, a single Docker
   container, or a Kubernetes cluster. Only the entrypoint and the loaded
   adapters change.

---

## 2. System Overview

```
                         ┌──────────────────────────┐
                         │   Frontend assets (SPA)   │
                         │   React · static files    │
                         └─────────────┬─────────────┘
                                       │  HTTP (OpenAPI 3.1)
                                       ▼
        ┌──────────────────────────────────────────────────────────┐
        │                      API layer (Hono)                      │
        │   /projects · /notebooks · /sessions · /sandbox · /me      │
        │                                                            │
        │   ┌────────────┐   ┌────────────┐   ┌──────────────────┐   │
        │   │ Authenticator│ │ Authorizer │   │  Domain services │   │
        │   │   (AuthN)   │   │  (AuthZ)   │   │ catalog/notebook │   │
        │   │ OAuth/OIDC  │   │ role check │   │ project/session  │   │
        │   └─────────────┘   └─────┬──────┘   └────┬────────┬────┘   │
        └──────────────────────────│───────────────│────────│────────┘
                                   │               │        │
                  reads roles from │               │        │ provisions
                                   ▼               ▼        ▼
                       ┌────────────────────┐  ┌──────────────────────┐
                       │  Notebook Storage  │  │   Compute / Sandbox  │
                       │      (port)        │  │        (port)        │
                       ├────────────────────┤  ├──────────────────────┤
                       │ S3-compatible      │  │ Cloudflare Containers│
                       │ R2 (binding)       │  │ Modal · CoreWeave    │
                       │ GCS                │  │ Kubernetes · Docker  │
                       │ memory (for tests) │  │ E2B · local (dev)    │
                       └────────────────────┘  └──────────────────────┘
```

A request flows top to bottom: the SPA calls the OpenAPI surface; the API layer
authenticates the caller (AuthN), authorizes the action against roles stored in
the notebook storage (AuthZ), then invokes a domain service, which reads/writes
through the **Storage** port and — when running a notebook — provisions a kernel
through the **Compute** port.

Data requests use the same direction. Core describes browse, preview, and query
operations. The configured adapters perform provider I/O. Notification events
also flow from core through a `Notifier` port to the configured delivery
adapters.

Federated search uses separate source and index ports. Its authorization flow,
publication protocol, assumptions, and scaling limits are described in
[`search.md`](./search.md).

---

## 3. Components

Each component below is independently swappable. The "Port" is the interface the
rest of the system depends on; "Adapters" are the interchangeable
implementations.

### 3.1 Notebook Storage

The durable home of everything: notebook code, notebook metadata, project
records (including membership), versions, sessions, and the audit log. There is
no separate database — **storage is the single source of truth**.

|              |                                                                                                                                                                                                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Port**     | `Bucket` — `get` / `head` / `put` / `delete` / `list`, with conditional `put` (compare-and-swap on ETag) for atomic commits                                                                                                                                                     |
| **Adapters** | **S3-compatible** (AWS S3, Cloudflare R2, MinIO, Tigris, Ceph) · **R2** (Cloudflare Workers binding) · **GCS** (native JSON API, generation-based CAS) · **Azure Blob Storage** (native SDK, ETag-based CAS) · **filesystem** (single process) · **memory** (tests / local dev) |
| **Schema**   | Iceberg-inspired: a single mutable `catalog.json` pointer → immutable snapshots → per-notebook folders, each with a latest-only `workspace/` (code, deps, runtime files) beside an immutable `versions/`. Full detail in [`bucket_spec.md`](./bucket_spec.md).                  |

**Why an object store is enough.** The schema uses an atomic pointer
(`catalog.json`) swapped via conditional PUT (`If-Match` on ETag) as the only
mutable content pointer. Immutable snapshots and versions retain content
history. Mutable operational records, such as sessions and claims, remain
outside that chain and use their own write discipline. This gives consistent
reads, safe concurrent writes, and free audit history without a transactional
database.
The single hard requirement on an adapter is **strong
read-after-write consistency plus conditional writes** — verify these for any
S3-compatible target before adopting it.

**Storage adapter vs. source type — two different axes.** Storage answers two
questions, and they are independent:

- _Where is the catalog/metadata index?_ — Always the object store, behind the
  `Bucket` adapter. This is the **storage adapter** axis (S3-compatible, R2,
  GCS, memory).
- _Where do a notebook's source bytes live?_ — Declared per-notebook in
  `source.json` as a **source type**:
  - `local` — bytes stored in the object store (`workspace/notebook.py`).
  - `git` — an external pusher sends a Git revision to the sync API. The object
    store holds the pushed workspace and Git coordinates. The hub does not pull
    from the repository host.

Each local version stores `notebook.py`, `pyproject.toml`, and `version.json`.
Each Git version stores the pushed tree under `workspace/` and a
`version.json`. A local version can also contain optional HTML and marimo
session snapshots. See [`bucket_spec.md`](./bucket_spec.md) §8.

A source type is **not** a storage adapter. The catalog always lives in the
`Bucket`; an individual notebook's code may come from the bucket (`local`) or a
Git push (`git`). `github` is the current `provider` value inside the `git`
source record. It is not a `source.type` value. See the public
[sync guide](../docs/syncing.md) for the push protocol and token lifecycle.

**Notebook Storage holds authorization data too** — see [§3.4](#34-authorization-authz).

### 3.2 Compute (Sandbox)

Runs a marimo kernel in an isolated environment so users can edit and execute
notebooks. The API never talks to a vendor's container SDK directly; it talks to
the Compute port.

|                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Port**          | `SandboxProvider` — `create(id)` → `SandboxInstance`, optional `connectExisting(id, options)`, plus `proxy(request)` for forwarding traffic to a running kernel                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|                   | `SandboxInstance` — the kernel control surface: `exec`, `startProcess`, `writeFiles`/`readFile`, `mountBucket`, `exposePort`, `destroy`, …                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Adapters**      | **Cloudflare Containers** (Durable Object-backed) · **Modal** · **CoreWeave** (CoreWeave Sandboxes via the `@coreweave/cwsandbox` SDK, Node/gRPC) · **AWS ECS Fargate** (RunTask plus a private authenticated in-task agent) · **Kubernetes** (a Pod + Service and optional Ingress per session via the cluster API) · **Docker** / **Podman** (a container per kernel through the engine CLI) · **E2B** (E2B sandboxes; bring-your-own `e2b` SDK) · **boxd** (an isolated boxd machine per session; bring-your-own `@boxd-sh/sdk`) · **local** (host subprocess via `uv run marimo edit`, dev only) |
| **Orchestration** | `SandboxProvisioner` is provider-agnostic: it creates a sandbox, makes notebook files available (mount the bucket, or fall back to copying files in), starts marimo, waits for the port, and exposes a URL. Teardown reverses it.                                                                                                                                                                                                                                                                                                                                                                    |

Warm-pool claims skip discovery when the member stores an opaque, credential-free
[reconnect reference](./warm_pools.md#reconnect-references).

An edit sandbox can also expose secondary **surfaces**. `SurfaceRegistry` owns
the provider-neutral process specification, and `SurfaceManager` probes,
prepares, starts, and exposes the process. Surface state lives on the session
record and every transition goes through `SessionService` CAS mutation. The
The `vscode` and `opencode` surfaces run beside `marimo` and share its workspace.
Each surface has independent CAS-fenced lifecycle state. A surface is not a
session mode or sandbox. OpenCode supports only subdomain exposure because its
client uses root-relative paths.

**Lifecycle (provider-independent):**

```
provision: project cap → warm reservation + probe, or cold boot
           → publish session → concurrent user cap scan + admission checks
           → await boot or probe + warm handoff → restore workspace + inject credentials
           → reserve URL → start marimo → wait for port → confirm URL
teardown:  read notebook back → cut a new version (if code changed)
           → copy __marimo__ snapshots (notebook.html / session.json, if present)
           into that version → destroy sandbox
```

A warm probe overlaps session publication and admission. Cold boot waits for admission when a per-user cap applies.
Without that cap, cold boot can overlap publication and admission.
A single user cap scan runs after publication so it can rank concurrent starts.
The scan, preview commit, and editor claim run concurrently. Cap errors take precedence.
Workspace writes and credential injection wait for admission and [warm handoff](./warm_pools.md#ownership-and-lifecycle).
On Node, a rejected cold start returns at once and destroys the speculative sandbox in background work.
Workers destroy it inline. `provision_boot_overlap_ms` records the time until the booted sandbox is reachable.

Cold starts prefetch after session publication. Warm starts can prefetch immutable workspaces
at reservation. Mutable reads always wait for publication.

Object restores prefetch one batch during each write, within the shared byte budget.
Writes containing overlays stay sequential. If the budget is full, reads run sequentially.
Packed archives and mounts do not use batch prefetch.
Failed restores drain pending reads and writes. Cold cleanup cancels prefetch before sandbox destruction.

For launches that require runtime capture, bridge upload and environment configuration failures abort provisioning before kernel launch. Fresh compute is reclaimed; supplied compute follows the caller's cleanup policy. Optional UI bridge failures still allow the ordinary launch. Jobs and `uv-sandbox` retain their separate launch paths.

A successful proxied save records a `save_dirty` generation on the session before the response
returns, then queues a capture. Hub host protocol saves record the same intent and capture
before they respond. The lifecycle sweep captures any intent that remains.
Only a durable receipt clears the dirty generation it covers. Publication fences also apply to periodic capture and stop.
For queue bounds and retry timing, see [Proxy save intent](./safe-session-stops.md#proxy-save-intent).

Periodic saves use bounded sandbox commands to collect artifact sizes and SHA-256 hashes.
Only changed artifacts require a file read. A successful save caches up to 128 sandbox captures within a 64 MiB budget.
Reused artifacts are probed again before commit. A changed or failed probe falls back to bounded reads.
Unchanged captures still commit cached contents to repair missing artifacts and descriptors.
Failed commits and mismatched probe hashes do not advance the cache.

Persistent editors publish under the source lease and heartbeat it before they proceed.
Heartbeat and release reuse the acquired ETag. On Node, session starts defer release to background work.
Workers and other mutation callers await release.

> **Teardown versions the session's edits.** Interactive kernel edits land on the
> live `notebook.py` without going through the API write path, so teardown reads
> the notebook back, cuts a new version, and attaches marimo's optional
> `__marimo__/notebook.html` and `__marimo__/session/{notebook}.py.json` to that
> same version — the snapshots are a copy, not an export, and the code/HTML/session
> stay coherent. See [`bucket_spec.md`](./bucket_spec.md) §8.

A new compute backend only has to satisfy the `SandboxProvider` /
`SandboxInstance` contract. `SandboxProvisioner`, sessions, and the API are
unchanged whether the kernel runs in a Cloudflare Container, a Modal sandbox, or
a local host subprocess.

With `supportsLaunchSetupOutput`, the provisioner combines ready file transfers and runs setup inside the launch supervisor.
The adapter must support binary-safe `writeFiles` and provide `python3` on PATH for the command transport.
Launch results must include separate setup stdout and stderr on success and failure.
Missing setup output on success fails provisioning. CoreWeave supports this capability.
Ordinary workspace loading accepts an explicit write callback. Slow credential resolution does not delay workspace uploads.
Other adapters run setup as a separate step. Headless `prepare()` completes setup before it returns.

`execInput` sends internal requests through stdin without session environment injection.
Without `execInput`, agent requests use temporary files. Combined launch includes requests in the shared file transfer.
Before marimo starts, the provisioner obtains the public URL and configures its exact browser origin.
`prepareExposure` can reserve and return this URL without waiting for the kernel to listen.
If it returns no URL, `exposePort` must support calls before launch.
The provisioner calls `exposePort` again after kernel readiness and rejects a changed origin.
Adapters that wait for kernel readiness in `exposePort` must return a stable URL from `prepareExposure`.

**Editor sessions.** `MARIMOHUB_EDITOR_SANDBOX_SHARING` selects shared or
exclusive access to one persistent sandbox per notebook. In exclusive mode,
other editors can start a temporary sandbox or confirm a takeover. A CAS claim
at `_system/editors/{pid}/{nid}.json` permits only its holder to save. See
[`docs/editor-sessions.md`](../docs/editor-sessions.md).

**App sessions (`mode: "app"`).** Besides the persistent edit session, a notebook
can be served as a read-only application via `marimo run` — a second session
class sharing the same provision/teardown machinery with three deliberate
differences:

- **Shared singleton.** One app sandbox per notebook, shared by everyone
  admitted to it: reuse is user-blind, any editor may stop/restart it, and a
  CAS'd claim object (`_system/apps/{pid}/{nid}.json`) prevents concurrent
  starts from double-provisioning. Liveness is collective — any open app tab
  heartbeats it.
- **Copy-only, never written back.** The app sandbox loads a copy of the
  workspace at provision time (never a read-write mount — app code must not
  write through to the mirror the edit session owns) and skips every
  persistence path at teardown: no version, no HTML/session snapshot, no
  workspace mirror, no FS-snapshot capture. Consequently an app serves a
  snapshot; edits made after it started don't appear until it is restarted
  (the UI surfaces this via `source_version_id` staleness).
- **Kernel-per-viewer memory model.** `marimo run` spawns one kernel per
  connected browser inside the single sandbox, so memory scales with concurrent
  viewers in a fixed-size sandbox; marimo's default session TTL garbage-collects
  disconnected viewers' kernels. Size app-heavy deployments accordingly.

**Apps are editor-only by default; viewer access is a deployment opt-in.**
Under the default `MARIMOHUB_VIEWER_MODE=static`, viewers cannot start, open,
or reach an app: session create, heartbeat, and stop require editor+, the
proxy authorizes every HTTP request and WebSocket upgrade in `proxy` exposure
(an established socket lives until it closes). App admissions are never
cached; only editor admissions reuse the five-second cache described in
[Metadata reads](#metadata-reads). In `subdomain`
exposure, [native kernel authentication](../docs/security.md#native-kernel-authentication)
is optional (`MARIMOHUB_SANDBOX_AUTH=on`, default `off`). Session read projections
(list/get) withhold `sandbox_url` from callers the kernel gates would reject.
The UI says so rather than dangling an unopenable indicator. The reason is
credential exposure: app sandboxes keep WIF credentials and integration
secrets injected (apps commonly exist to query project data), and `marimo run`
exposes UI-driven inputs into arbitrary notebook code — acceptable inside the
editor trust boundary (editors can already reach those credentials via an edit
session), but a real exfiltration surface for an untrusted audience. Setting
`MARIMOHUB_VIEWER_MODE=applications` (or its superset `ephemeral-sandbox`)
accepts that trade-off deployment-wide: viewers may then start, open, and
heartbeat the shared app — it is the same full-fat singleton regardless of who
started it — while stop/restart stays editor+. All of these decisions flow
from one pure evaluator in core (`sessionCan`/`canStartSessionMode` in
`services/runtime/sessionAuthz.ts`, over the `VIEWER_SESSION_MODES` admission
table in `constants.ts`): the API's throwing gates (`assertSessionControl`,
`assertSessionAccess`), the `sandbox_url` projection, and the per-caller
`can: { attach, stop, surfaces: { vscode, opencode } }` grants in each session response use the same
function and facts. The web renders from `session.can`
and `capabilities.viewer_session_modes` instead of re-deriving policy, so
client and server cannot disagree. Apps skip
managed-AI injection (no editor surface). They are excluded from the per-user
_edit_ cap; instead they are capped per project
(`MARIMOHUB_MAX_APPS_PER_PROJECT`) and per starter (the per-user cap also
bounds apps a user has started, so freely creatable projects are not a
cost-ceiling escape).

### 3.3 Authentication (AuthN)

Identifies the requester. marimohub stores no passwords. It accepts a verified token or trusted proxy headers.

|                  |                                                                                                                                                                |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Port**         | `Authenticator` — `authenticate(request) → AuthUser \| null` (`AuthUser` = `{ id, email }`)                                                                    |
| **Adapters**     | **OIDC** (Auth0, Google, Okta, Keycloak, GitHub OAuth) · **proxy header** (oauth2-proxy, Tailscale Serve, Google IAP) · **Cloudflare Access** · **dev bypass** |
| **Verification** | OIDC, Google IAP, and Cloudflare Access verify JWT claims and signatures. Raw proxy-header mode trusts headers from an isolated proxy.                         |

Raw proxy headers require network isolation and removal of client-supplied headers.
The **dev bypass** supplies a fixed local identity. Never enable it for real users.

### 3.4 Authorization (AuthZ)

Establishes _what_ an authenticated user may do. **Authorization data lives in
the notebook storage**, not in a separate service: each `project.json` carries a
`members` list mapping `user_id` → `role`.

|                     |                                                                                                                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Service**         | `AuthorizationService` (core) — `authorize(subject, action, resource)` / `authorizeMany(...)`, async, over a bounded action vocabulary (`packages/core/src/services/authorization/actions.ts`) |
| **Roles**           | `admin` (reserved owner/deployment authority) · `manager` (project settings, delete, membership) · `editor` (create/edit notebooks) · `viewer` (read-only)                                     |
| **Source of truth** | `projects/{pid}/project.json` → `members[]`, read through the same `Bucket` adapter as everything else                                                                                         |

Because membership is just more metadata in the store, authorization needs no
extra infrastructure: the caller loads the relevant `project.json` and hands it
to the service as a bounded resource descriptor; the service applies the role
matrix, lifecycle rules (a soft-deleted project is nonexistent for everyone),
visibility masking (a hidden project answers 404, never 403), viewer-mode
session admission, and deployment standing (super-admin, project creation), and
returns a decision with a bounded denial category. The API's guards
(`assertProjectRole`, `loadVisibleProject`, the session gates, the sandbox
proxies, and project listings) all route through this one service, so the
answers cannot drift between surfaces. `effectiveRole` remains the baseline
role calculation for display (`your_role`); it is not the complete
authorization result. This keeps the "no database" property intact all the way
through access control.

Resource security only restricts role-based access. `AuthorizationService`
requires both `roleAllowed` and `constraintsSatisfied`. Project labels and
notebook overrides use the deny-only `ResourceConstraintPolicy` port. The
`SubjectSecurityContextProvider` resolves bounded clearance and compartment
data for each principal, never from raw provider claims. A labeled resource
fails closed and returns 404 when its constraints are not satisfied.

PAT grants add a third deny-only boundary:

```text
allowed = current user authority ∧ resource security ∧ credential grant
```

`AuthorizationService` applies this boundary to every fast path and projection.
It masks an out-of-grant project as 404 and returns 403 for an omitted action.
Lifecycle, visibility, and label masking still take precedence. See
[`auth.md`](./auth.md#personal-access-token-grants) for grant semantics.

#### Metadata reads

Project and notebook metadata reads default to `consistency: 'fresh'`.
Metadata-only notebook authorization uses validated reads without source or README reads.
Session and proxy authorization also use `consistency: 'validated'`.
Fresh reads use GET. Validated reads follow these rules:

- A cold cache uses GET. A warm cache sends a conditional GET with the cached ETag.
- An unchanged response reuses parsed metadata. A changed response supplies both the new bytes and their ETag.
- Adapters without conditional-read support can return the full object for every GET.
- Missing records, storage errors, and invalid metadata never return cached data.
- An empty ETag from the backend is never cached.

Session prefix scans reuse parsed session records when the listing's ETag
matches the cached entry, so an unchanged record is not downloaded again.

These caches are per Node process, bounded by entry count, and have no TTL.
They reduce downloads and parsing without adding a revocation delay.
Subject contexts are shared only within a request and expire at `expiresAt`.
App-only decisions, preview validity, expiry, and parent authorization remain live checks.
Detail reads and provisioning rechecks use fresh reads. Project lists validate cached metadata against storage before authorization.
The Cloudflare Workers example builds its services per request, so these caches do not persist across requests.

#### Request and operation reads

`PromiseMemo` in `core/cache` shares concurrent and sequential reads within an explicit scope.
It has no TTL and no invalidation API. A rejected read is evicted, so a later call can retry.
Tuple keys compare each element with JavaScript `Map` equality, SameValueZero.
Primitives compare by value. `NaN` equals `NaN`, and `0` equals `-0`.
Objects and functions compare by identity. Each key must identify one value type and loader policy.

`requestMemoMiddleware` creates one memo per request at `c.get('deps').readMemo`.
Authorization guards share subject context through this memo and enforce its `expiresAt`.
Long-running operations, such as [chat turns](./chat-runtime.md) and MCP streams, re-authorize in a fresh `withRequestMemo(deps)` scope.
The fresh scope observes revocation before the cached context expires.
Deployment-wide caches and rate limits use `deploymentState` to keep their deployment lifetime.

The scheduler uses separate memos for firing and admission. Checks after writes use fresh scopes.
CAS retry loops never read through a memo.
To read after a write in the same request, use a fresh read or start a new scope.

`KnownObject` still carries the value and ETag for the first mutation attempt.
A no-op can return that snapshot without revalidation. A write conflict requires a fresh read.

#### Proxy admission cache

The Node proxy caches a successful editor admission, including VS Code and
other surface proxies, for up to five seconds per process. The entry expires
sooner when the credential or entitlements expire. Token signature, sign-in,
suspension, and session and subject-context authorization deadlines are still
checked on every request. The suspension check reads `IdentityService`'s
stale-while-revalidate cache, so an active result can lag a suspension by up to
its 30 s maximum age; that window predates the admission cache. App and preview
admissions are never cached. Stopping a session, revoking a role, deleting a
project, or changing labels can take up to five seconds to block the next
request or WebSocket upgrade from an editor that was already admitted; an
established WebSocket closes only at its authorization deadline.

The catalog snapshot includes owner, membership, and default-role projections to select candidate projects.
Authorization still reads each candidate's `project.json`, because projections can lag membership changes.
Missing projections keep legacy projects eligible for these checks.
An entry without `default_role` stays a default-access candidate until the entry is next written or [`catalog recover`](../docs/operations.md#catalog-recovery) rebuilds it.
See [snapshot cache and authorization](./bucket_spec.md#snapshot-cache-and-authorization).

### 3.5 API Layer (OpenAPI)

The single HTTP contract between any client and the backend. Routes are defined
with `@hono/zod-openapi`, so the **Zod schemas, runtime validation, and the
published OpenAPI 3.1 document are one and the same** — the spec can never drift
from the implementation.

- **Served at** `/api/v1/doc` (machine-readable spec); routes under `/api/v1/*`.
- **Envelope** — JSON responses use `{ success: true, data }` or
  `{ success: false, error: { code, message } }`. The HTML snapshot route
  returns raw HTML on success.
- **Middleware chain** — `AuthN` (reject unauthenticated) → auto-initialize
  catalog → route handler. Handlers resolve services per-request from the
  configured adapters (no global singletons).

| Group        | Representative routes                                                                                                   |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Auth         | `GET /api/v1/me` · `POST/GET /api/v1/me/tokens` · `DELETE /api/v1/me/tokens/{tokenId}`                                  |
| Projects     | `GET/POST /api/v1/projects` · `GET/PATCH/DELETE /api/v1/projects/{pid}` · project members and events                    |
| Notebooks    | `GET/POST …/{pid}/notebooks` · `GET/PATCH/DELETE …/{nid}` · code, Git sync, versions, restore, and duplicate routes     |
| Sessions     | `GET …/{pid}/sessions` · create/get/heartbeat/delete a notebook session · inspect/take over editor ownership            |
| Integrations | Discover kinds · manage project or organization instances · list versions · copy a project instance · test connectivity |
| System       | `GET /api/v1/version` · `GET /api/v1/capabilities` · `GET /api/health`                                                  |

Notebooks are addressed by `{project_id, notebook_id}`. Clients never receive
raw storage paths. The API owns ID generation, source handling, snapshot
management, and event logging. Storage credentials are never exposed to
clients.

### 3.6 Frontend Assets

A React 19 single-page application, built to static files and served by whatever
fronts the deployment (Cloudflare's asset handler, an nginx sidecar in Docker, a
CDN in front of k8s). The SPA is a pure consumer of the OpenAPI surface — it
holds no server secrets and could be replaced by any other client.

- **Stack** — React 19 + React Router (SPA mode) + TanStack Query for
  server-state, talking exclusively to `/api/*`.
- **Decoupling** — because the frontend depends only on the documented API, a
  generated TypeScript client (`@marimo-hub/client`, from the OpenAPI doc) keeps
  it type-safe without importing any backend or entrypoint code.

The [browser notebook runtime](./browser-runtime.md) runs in a separately
hosted iframe. The SPA handles authorized workspace reads and conditional saves
without creating a server session.

### 3.7 Domain Core (Services)

The provider-agnostic heart that the ports serve. These services contain all the
business logic and depend only on interfaces:

- **CatalogService** — owns the atomic snapshot chain (read catalog → mutate →
  write snapshot → compare-and-swap the pointer, with retry).
- **NotebookService / ProjectService** — CRUD + versioning over the Storage port.
- **SessionService** — kernel session records and lifecycle.
- **EventService** — append-only audit log (one immutable object per event).
  `CatalogService` appends one event per successful snapshot commit
  (best-effort: a failed append never fails the mutation); read via the
  manager-only `GET /projects/{pid}/events`.
- **SandboxProvisioner** — orchestrates the Compute port (see [§3.2](#32-compute-sandbox)).
- **DataPreviewService** — selects a bounded preview program and an available
  DuckDB-Wasm or sandbox executor.
- **DataQueryService** — runs user SQL through a fresh, disposable executor with
  separate limits. It does not reuse trusted preview programs.
- **ProjectAlertStore** — owns the CAS-managed project alert configuration.
- **NotebookPreviewService** — creates, prepares, and retires notebook
  previews: one CAS record per preview and hidden immutable runtime notebooks
  that never enter the catalog.
- **PreviewStore** — owns the bounded per-project preview membership, artifact
  reservations, idempotency receipts, and deployment-wide preparation leases.
  Its project head holds the active PR automation groups. Retired groups move
  to permanent automation tombstones. Removable active-project markers let
  maintenance find projects with preview work.

`createServices(bucket)` composes them; nothing here imports a vendor SDK.

#### Background work

Inject `BackgroundWork` through `CreateServicesOptions` for best-effort side effects.
The API reads the same port from `ApiDeps.backgroundWork`.
Tasks must use their existing owner, tolerate repeats, and produce nothing a later request step reads.
Without a scheduler, `deferOrAwait` awaits the work inline.
Failures log `background_work_failed` through `logEvent`, so they carry the request's trace IDs to OTLP log export.
Three metrics carry a `label` tag:

- `background.failed` counts failed tasks.
- `background.in_flight` counts running tasks.
- `background.duration_ms` records execution time, excluding time queued in the scheduler.

Node drains core and API tasks before it disposes compute clients.
Workers use `waitUntil` for short tasks. `teardownInline: true` keeps teardown inline.
If the host rejects scheduling, audits and teardown run inline without repeating started work.

Stop marks the session `terminating` and invalidates any app-pool entry.
It then defers teardown and returns `202`.
Restart clients send `wait=true`, which keeps teardown synchronous and returns `200`.
Content and filesystem capture stay synchronous during restart, replacement, and takeover.
Editor claims are released only after confirmed destruction.
Stop, restart, replacement, and takeover skip thumbnails.
Idle and expiry teardown can render thumbnails within a three-second budget.
`ThumbnailService` checks thumbnail freshness. Session starts do not render thumbnails.

Notebook and project deletion commit first, then schedule app retirement concurrently.
Version pruning, audits, and deletion of old filesystem snapshots also use the host scheduler.
See [stop and recovery](../docs/operations.md#session-stop-and-recovery) for client behavior and crash recovery.

### 3.8 External Data and Notifications

The external-data ports keep provider SDKs out of core and API:

| Boundary              | Core contract                                         | Adapters                                      |
| --------------------- | ----------------------------------------------------- | --------------------------------------------- |
| Object browsing       | `ObjectBrowser`                                       | S3, GCS, and Azure Blob packages              |
| Row preview           | Preview programs selected by `DataPreviewService`     | Guarded HTTP, sandbox, or `DuckDBWasmRuntime` |
| SQL query             | `DataQueryExecutorFactory` used by `DataQueryService` | Fresh DuckDB-Wasm worker per request on Node  |
| Notification delivery | `Notifier`                                            | SMTP, Slack, and signed webhook packages      |

Table integrations implement provider-neutral browse and preview capabilities
in core. Object stores use the separate `ObjectBrowser` port because their
bucket, prefix, and object model is not a table hierarchy.

Preview and query execution are separate security seams. Preview programs are
server-authored and can use a reusable DuckDB-Wasm engine. User SQL requires a
fresh disposable executor. For details, see
[`integrations.md`](./integrations.md#data-browsing).

---

### 3.9 Source control

`SourceControlReader` and `SourceControlPublisher` are independent ports. The registry
advertises pull and publish capabilities from registered adapters, including optional Git downloads.
Each registration carries its own repository policy and host mappings.
Preview capabilities currently support GitHub only. A new preview provider also requires changes
to the capability route and preview flows.

To add a bundled provider:

1. Implement the ports in `packages/source-control-<provider>`. Reuse
   `source-control-git` for credential-free Git directories when appropriate.
2. Add the provider ID and host matcher in `packages/core/src/integrations/gitRepo.ts`.
3. Add its factory in `packages/config/src/sourceControl.ts`. Return its reader, publisher,
   host mappings, and repository policy. Document new environment variables in `packages/config/src/spec.ts`.
4. Add its UI entry in `packages/web/src/lib/git.ts`: labels, links, change-request terms,
   and pull-input validation. Use `null` for unsupported pull inputs.
5. Add adapter and wiring tests, then regenerate configuration docs with
   `pnpm --filter @marimo-hub/config docs:generate`.

The host matcher, configuration factory, and UI tables use exhaustive `Record<GitProvider, …>` mappings.
A new provider ID produces type errors until each table handles it.
Shared pull and publish flows need no provider-specific branches.

`source-control-git` owns the reusable adapter helpers:

| Export        | Shared behavior                                               |
| ------------- | ------------------------------------------------------------- |
| Root          | Shared Git transport, bounded fetches, credential-free `.git` |
| `validation`  | Git branch and commit validation, proposal validation         |
| `file-tree`   | Blob hashes, tree comparison, proposal changes                |
| `workspace`   | Subtree selection and workspace file/byte limits              |
| `http`        | Bounded response reads, cancellation, sanitized stream errors |
| `publication` | Publication stage and HTTP status metadata                    |
| `publish`     | Git commit creation and branch updates with an expected head  |

Every provider fetches Git data through the shared transport, which refuses redirects, pins
requests to the repository's origin and path, and bounds time to headers and between body chunks.
Authentication, repository URLs, response schemas, pagination, and publication protocols stay in each adapter.
GitHub uses repository archives for workspace reads. Azure DevOps and GitLab use the shared tree reader.
Provider IDs on the ports remain strings so library consumers can register custom adapters.

Azure DevOps Server can later add collection-based URLs and credentials without changing the domain ports.

---

## 4. Configuration Model

Standard deployments are configured entirely through environment variables.
Every variable is **prefixed by the component it configures**, so it is always
obvious which knob belongs to storage, compute, or auth. The global prefix is
`MARIMOHUB_`.

Most adapter families use a `*_BACKEND` selector and adapter-specific settings.
Notifications use a backend list because they can send one event to several
destinations.

> The tables below summarize the main knobs. For the **complete, always-current**
> reference (every variable with its description, default, and example), see
> [`docs/configuration.md`](../docs/configuration.md) — it is generated from
> `packages/config/src/spec.ts` and kept in sync by a test, so it never drifts.

### Storage — `MARIMOHUB_STORAGE_*`

| Variable                                 | Purpose                                                           |
| ---------------------------------------- | ----------------------------------------------------------------- |
| `MARIMOHUB_STORAGE_BACKEND`              | `s3` \| `gcs` \| `azure` \| `fs` \| `library` \| `r2` \| `memory` |
| `MARIMOHUB_STORAGE_LIBRARY`              | External npm package or ESM file when the backend is `library`    |
| `MARIMOHUB_STORAGE_S3_BUCKET`            | Bucket name (S3-compatible)                                       |
| `MARIMOHUB_STORAGE_S3_ENDPOINT`          | Endpoint URL (MinIO/Tigris/R2-via-S3)                             |
| `MARIMOHUB_STORAGE_S3_REGION`            | Region                                                            |
| `MARIMOHUB_STORAGE_S3_ACCESS_KEY_ID`     | Access key (secret)                                               |
| `MARIMOHUB_STORAGE_S3_SECRET_ACCESS_KEY` | Secret key (secret)                                               |
| `MARIMOHUB_STORAGE_S3_FORCE_PATH_STYLE`  | `true` for MinIO and most non-AWS stores                          |

> On Cloudflare Workers, R2 is supplied as a native **binding** rather than
> credentials, so the worker entrypoint uses the `r2` backend and the binding
> name; the `S3_*` keys are for off-Cloudflare deployments.

### Compute — `MARIMOHUB_COMPUTE_*`

| Variable                                        | Purpose                                                                                                                 |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `MARIMOHUB_COMPUTE_BACKEND`                     | `cloudflare` \| `modal` \| `coreweave` \| `kubernetes` \| `docker` \| `e2b` \| `boxd` \| `local` \| `library` \| `none` |
| `MARIMOHUB_COMPUTE_LIBRARY`                     | External npm package or ESM file when the backend is `library`                                                          |
| `MARIMOHUB_COMPUTE_IMAGE`                       | Sandbox image reference                                                                                                 |
| `MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME`            | Public hostname used when exposing kernel ports                                                                         |
| `MARIMOHUB_COMPUTE_MODAL_TOKEN_ID` / `_SECRET`  | Modal credentials (secret)                                                                                              |
| `MARIMOHUB_COMPUTE_MODAL_ENVIRONMENT`           | `modal` backend: named Modal environment (defaults to the workspace environment)                                        |
| `MARIMOHUB_COMPUTE_COREWEAVE_API_KEY`           | `coreweave` backend: CoreWeave Sandbox API key (secret)                                                                 |
| `MARIMOHUB_COMPUTE_COREWEAVE_HOSTNAME_TEMPLATE` | `coreweave` backend: public kernel URL scheme (`{sandboxId}`/`{port}`/`{host}`)                                         |
| `MARIMOHUB_COMPUTE_LOCAL_HOST`                  | `local` backend: host for the kernel URL (default `localhost`)                                                          |
| `MARIMOHUB_COMPUTE_LOCAL_ROOT`                  | `local` backend: parent directory for sandboxes (default: OS temporary directory)                                       |

Modal sets its idle limit to 1.5 times each session's effective timeout. App
sessions can use `MARIMOHUB_SESSION_APP_IDLE_TIMEOUT_SECONDS`. The lifecycle
sweep uses the earlier deadline. Modal is only the fallback.

> The `coreweave` backend has no `listActive`, so the reconciler skips
> provider-truth reconciliation for it (the SDK list API does not echo tags, so a
> CoreWeave sandbox can't be mapped back to a session's `sandbox_id`). Session
> lifetime, idle reaping, and periodic saves are instead owned by the
> record-driven lifecycle sweep (`development_docs/operations.md` §7);
> `MARIMOHUB_COMPUTE_COREWEAVE_MAX_LIFETIME_SECONDS` is only the hard orphan
> backstop behind it (defaults to 2× `MARIMOHUB_SESSION_MAX_LIFETIME_SECONDS`,
> must not be set below it).

> On Cloudflare, the sandbox is a Durable Object **binding**; `cloudflare` is the
> backend and the DO is provided by the platform.

### Authentication — `MARIMOHUB_AUTH_*`

| Variable                                               | Purpose                                                                        |
| ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `MARIMOHUB_AUTH_BACKEND`                               | `oidc` \| `proxy-header` \| `cloudflare-access` \| `dev`                       |
| `MARIMOHUB_AUTH_OIDC_ISSUER`                           | OIDC issuer URL                                                                |
| `MARIMOHUB_AUTH_OIDC_CLIENT_ID`                        | OAuth client ID                                                                |
| `MARIMOHUB_AUTH_OIDC_CLIENT_SECRET`                    | OAuth client secret (secret)                                                   |
| `MARIMOHUB_AUTH_OIDC_AUDIENCE`                         | Deprecated and ignored; `aud` must contain client ID                           |
| `MARIMOHUB_AUTH_OIDC_LOGIN_POLICY_BACKEND`             | `library` loads a trusted external login-policy module                         |
| `MARIMOHUB_AUTH_OIDC_LOGIN_POLICY_LIBRARY`             | External npm package or ESM file when the login-policy backend is `library`    |
| `MARIMOHUB_AUTH_OIDC_LOGIN_POLICY_TIMEOUT_SECONDS`     | Login-policy evaluation timeout (1–30s, default 5)                             |
| `MARIMOHUB_AUTH_OIDC_LOGIN_POLICY_SESSION_TTL_SECONDS` | Policy-session lifetime (300–2592000s, default 3600)                           |
| `MARIMOHUB_AUTH_DEV_USER_ID` / `_EMAIL`                | Fixed identity for the `dev` bypass (local only)                               |
| `MARIMOHUB_PROJECT_CREATION`                           | `open` (default) \| `restricted`: super admins + `project-creator` entitlement |
| `MARIMOHUB_AUTHZ_CLASSIFICATION_ORDER`                 | Classification lattice for security labels, lowest to highest                  |
| `MARIMOHUB_AUTHZ_SUBJECT_CONTEXT_BACKEND`              | `library` loads a trusted subject-context provider (requires the order)        |
| `MARIMOHUB_AUTHZ_SUBJECT_CONTEXT_LIBRARY`              | External npm package or ESM file when the subject-context backend is `library` |

> Roles need no env vars — they are data in the notebook storage
> ([§3.4](#34-authorization-authz)). The `MARIMOHUB_PROJECT_CREATION` and
> `MARIMOHUB_AUTHZ_*` variables above configure deployment standing and the
> deny-only resource-security layer, independent of the auth backend.

> **Cloudflare Worker example** — the `examples/cloudflare-worker` entrypoint
> reads a flatter set of vars from the Workers runtime binding
> (not the `MARIMOHUB_AUTH_*` prefix): `AUTH_MODE` (`access` | `dev`),
> `ACCESS_TEAM`, `ACCESS_AUD`. These are set in `wrangler.jsonc` and documented
> in `auth.md`. The worker refuses to start if `AUTH_MODE` is unset or
> unknown.

---

## 5. Three Ways to Run It

### Config-driven (the common case)

Set the `MARIMOHUB_*` variables, point them at your providers, and run a
prebuilt artifact (the Worker, or the Docker image). A small `@marimo-hub/config`
package reads the env, selects each adapter from its `*_BACKEND` selector, and
wires the system together. No code required.

### External adapter library (custom storage, compute, OIDC login policy, or subject context)

The Node server can load an external adapter without a custom entrypoint. Four
kinds exist — `storage`, `compute`, `oidc-login-policy`, and
`subject-security-context`. Select `library` and provide an npm package or ESM
file:

```sh
MARIMOHUB_STORAGE_BACKEND=library
MARIMOHUB_STORAGE_LIBRARY=/etc/marimohub/storage.mjs
MARIMOHUB_COMPUTE_BACKEND=library
MARIMOHUB_COMPUTE_LIBRARY=@myorg/marimohub-compute
MARIMOHUB_AUTH_OIDC_LOGIN_POLICY_BACKEND=library   # oidc backend only
MARIMOHUB_AUTH_OIDC_LOGIN_POLICY_LIBRARY=/etc/marimohub/oidc-login-policy.mjs
MARIMOHUB_AUTHZ_SUBJECT_CONTEXT_BACKEND=library    # requires MARIMOHUB_AUTHZ_CLASSIFICATION_ORDER
MARIMOHUB_AUTHZ_SUBJECT_CONTEXT_LIBRARY=/etc/marimohub/subject-context.mjs
```

At startup, the server loads each module once and validates its version and port
shape. It passes the `MARIMOHUB_*` environment to the module factory. Relative
paths start at the server working directory.

Only the Node server supports external adapters. Cloudflare Workers continue to
use bindings and hand-wired composition. Load only trusted modules. They run
with server privileges. See
[`ports.md`](./ports.md#external-adapter-libraries) for the contract.

### Library composition (the complex case)

When you need something the config surface doesn't cover — a proprietary storage
backend, a custom `Authorizer`, multi-tenant routing, or embedding marimohub
inside a larger application — import the packages and compose them yourself:

```ts
import { createServices } from '@marimo-hub/core';
import { createApi } from '@marimo-hub/api';
import { S3Storage } from '@marimo-hub/storage-s3';
import { ModalCompute } from '@marimo-hub/compute-modal';
import { MyCustomAuthenticator } from './my-auth';

const storage = new S3Storage({
	/* ... */
});
const services = createServices(storage);
const app = createApi({
	services,
	bucket: storage,
	compute: new ModalCompute({
		/* ... */
	}),
	authenticator: new MyCustomAuthenticator(),
	sandboxBucket: {
		name: 'my-bucket',
		endpoint: 'https://s3.us-east-1.amazonaws.com',
		credentials: { accessKeyId: '...', secretAccessKey: '...' },
	},
	sandboxHostname: 'hub.example.com',
});
// mount `app` in any host: Workers, Node/Hono, etc.
```

The ports are the extension points. Implementations of `Bucket`,
`SandboxProvider`, `Authenticator`, `Authorizer`, `ObjectBrowser`, and
`Notifier` can replace the bundled adapters. Preview and query runtimes use
their own executor contracts.

---

## 6. Deployment Variations

The same core runs in three shapes. What changes is the **entrypoint** and the
**loaded adapters** — never the domain logic or the API.

|                | Cloudflare                                          | Docker (single host)                           | Kubernetes                                 |
| -------------- | --------------------------------------------------- | ---------------------------------------------- | ------------------------------------------ |
| **Entrypoint** | Workers (`examples/cloudflare-worker/src/index.ts`) | Node server (`@marimo-hub/server`)             | Same Node server, replicated               |
| **Storage**    | R2 (binding)                                        | S3 / MinIO / filesystem / Azure                | S3 / MinIO / Ceph / GCS / Azure            |
| **Compute**    | Cloudflare Containers (DO)                          | Docker/Podman, Modal, E2B (or `local` for dev) | in-cluster pods (`kubernetes`), Modal, E2B |
| **AuthN**      | Cloudflare Access (OIDC)                            | OIDC or trusted SSO proxy                      | OIDC or trusted SSO proxy                  |
| **Frontend**   | Cloudflare static assets                            | nginx sidecar / same server                    | CDN or ingress                             |
| **Scaling**    | automatic, edge                                     | single host                                    | horizontal (stateless API)                 |

The API tier is **stateless** — all state is in the Storage and Compute layers —
so the Docker and Kubernetes shapes scale by simply running more API replicas
behind a load balancer.

---

## 7. Monorepo & Packages

marimohub is a **TypeScript monorepo** of composable packages. The split mirrors
the ports-and-adapters boundary: the core and the API never import a vendor SDK;
each adapter is its own package; deployable entrypoints compose them.

**Packages:**

```
packages/
  core/                   domain model, services, and the port interfaces
  api/                    OpenAPI/Hono app — wires services to HTTP routes
  config/                 env (MARIMOHUB_*) → adapter selection & wiring
  storage-s3/             S3-compatible adapter (AWS S3 / MinIO / Tigris)
  storage-r2/             Cloudflare R2 binding adapter
  storage-gcs/            Google Cloud Storage adapter (native JSON API)
  storage-azure/          Azure Blob Storage adapter (native SDK)
  storage-fs/             local filesystem adapter (single process)
  compute-cloudflare/     Cloudflare Containers adapter
  compute-modal/          Modal adapter
  compute-coreweave/      CoreWeave Sandboxes adapter (cwsandbox SDK)
  compute-kubernetes/     Kubernetes adapter (Pod + Service, optional Ingress)
  compute-container/      Docker and Podman adapters (a container per kernel)
  compute-e2b/            E2B sandboxes adapter (bring-your-own e2b SDK)
  compute-boxd/           boxd machines adapter (bring-your-own @boxd-sh/sdk)
  compute-fargate/        AWS ECS Fargate adapter (one task per kernel + agent)
  compute-commons/        vendor-free helpers shared by the compute adapters
  compute-local/          local host-subprocess adapter (dev)
  object-browser-commons/ shared transport, preview, and validation helpers
  object-browser-s3/      S3-compatible object-browser adapter
  object-browser-gcs/     Google Cloud Storage object-browser adapter
  object-browser-azure/   Azure Blob Storage object-browser adapter
  duckdb-wasm-runtime/    isolated DuckDB-Wasm preview and query runtime for Node
  postgres-runtime/       isolated PostgreSQL query worker for the data browser
  database-browser-bigquery/ BigQuery database-browser adapter
  notify-smtp/            SMTP notification adapter
  notify-slack/           Slack incoming-webhook notification adapter
  notify-webhook/         signed JSON webhook notification adapter
  credentials-aws/        AWS credential broker (OIDC federation) + SigV4 fetch for the Bedrock AI backend
  credentials-coreweave/  CoreWeave CAIOS credential broker (OIDC federation)
  secrets-aws/            AWS Secrets Manager adapter
  secrets-kubernetes/     Kubernetes Secrets adapter for integration fields
  source-control-git/     vendor-free Git transport, pack, and publication helpers
  source-control-github/  GitHub App reader and publisher (github.com + GHES)
  source-control-gitlab/  GitLab reader and merge-request publisher (gitlab.com + self-managed)
  source-control-azure-devops/ Azure DevOps Services reader and pull-request publisher
  auth-oidc/              generic OIDC adapter
  auth-proxy-header/      trusted proxy header / Google IAP adapter
  auth-cloudflare-access/ Cloudflare Access adapter
  auth-dev/               dev-bypass authenticator (local only)
  ts-config/              shared tsconfig bases (+ vendored ts-reset)
  web/                    React SPA (frontend assets)
  notebook-bridge/        iframe transport, notebook navigation, and browser runtime persistence
  client/                 TypeScript API client generated from the OpenAPI doc
apps/
  server/                 Node entrypoint for Docker / Kubernetes (@marimo-hub/server)
examples/
  cloudflare-worker/      Cloudflare Workers entrypoint (R2 + Containers + Access)
  docker-compose/         Docker Compose deployment of @marimo-hub/server
  library-composition/    library-mode example: import packages and wire adapters
  external-adapter/       runtime-loaded storage and compute manifest examples
```

The **Cloudflare Workers** entrypoint is `examples/cloudflare-worker/`. It composes R2, Cloudflare Containers, and Cloudflare Access.
The **Node** entrypoint is `apps/server/` (`@marimo-hub/server`). Docker and Kubernetes use it with OIDC or proxy-header authentication.

A dependency only ever points "inward": adapters depend on `core`'s interfaces;
entrypoints depend on `core`, `api`, and whichever adapters they load. `core` and
`api` depend on no adapter. This is what lets a single change of entrypoint
re-target the whole platform.

Adapters import individual core modules, for example
`@marimo-hub/core/ports/bucket` and `@marimo-hub/core/errors`, rather than the
root or ports barrel. Tests use focused `core/testing/*` exports. Vite Task
tracks files read by each command; broad re-exports cause adapter tasks to read
unrelated services and lose cache hits when those services change. Core keeps
its existing barrel exports for composition consumers. Service-backed adapter
integration tests still depend on the services they exercise.

Git-synced notebooks use the `git` source type. In push mode, an external
workflow pushes content to `/api/sync/git/v1` with a notebook-scoped sync token.
In pull mode and for **Sync now**, the hub fetches from GitHub, GitLab, or Azure
DevOps Services with server credentials, subject to repository project policies. See [§3.1](#31-notebook-storage) and the
[sync guide](../docs/syncing.md).

---

## 8. End-to-End Example: Opening and Running a Notebook

Tracing one user action through every component:

```
1. SPA           GET /api/v1/projects/{pid}/notebooks/{nid}
2. API · AuthN   verify OIDC/Access token → AuthUser
3. API · AuthZ   read project.json from Storage → check caller's role
4. Service       NotebookService reads meta.json + source.json from Storage
                 (local → workspace bytes; git → the last workspace pushed to the store)
5. SPA           POST …/{nid}/sessions      (user clicks "Run")
6. Service ∥     cold boot or warm probe ∥ SessionService publishes the session record
   Compute       → admission: user cap scan ∥ preview commit ∥ editor claim
                 (cold boot waits for admission when a per-user cap applies)
                 rejected on Node: respond at once → destroy sandbox in background work
7. Compute       SandboxProvisioner → mount bucket / copy files → reserve URL
                 → start marimo → wait for port → confirm URL
8. API           returns sandbox URL; SPA embeds the live kernel
9. Compute       proxy(request) forwards subsequent kernel traffic to the sandbox
10. Teardown     DELETE …/{sid} → mark terminating → 202 → save files
                 → destroy sandbox → mark terminated → release claims
                 wait=true awaits completion and returns 200
```

Every numbered hop crosses a port. Replace any single adapter — S3 for R2, Modal
for Cloudflare Containers, Okta for Access — and the sequence is identical.

---

## Related Documents

- [`bucket_spec.md`](./bucket_spec.md) — the Notebook Storage schema: catalog,
  snapshots, versioning, sessions, events, and the conditional-write protocol.
- [`operations.md`](./operations.md) — the operator runbook: backup/DR,
  corruption recovery, the maintenance cron, rolling-upgrade compatibility,
  retention, and observability.
- [`migrations.md`](./migrations.md) — schema migration & rolling-deploy
  compatibility strategy.
- [`integrations.md`](./integrations.md) — integration kind contracts, schema
  evolution, rendering, probes, and tests.
- [`auth.md`](./auth.md) — authentication backends, setup, redirect URIs, and a
  Google OIDC example.
- [`technologies.md`](./technologies.md) — concrete library and runtime choices.
