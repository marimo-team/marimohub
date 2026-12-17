---
description: Understand kernel isolation, authentication, authorization, request safety, and storage integrity.
---

# Security model

marimohub runs **untrusted code** (notebook kernels) on behalf of authenticated
users. This page collects the guarantees it makes and the things you, the
operator, must get right.

## Kernel exposure

`MARIMOHUB_SANDBOX_EXPOSURE` chooses how kernels reach the browser, independent
of the compute backend. The modes trade origin isolation against authentication.

### `subdomain` (default): isolated kernel domain

Kernels run arbitrary Python in an `<iframe sandbox="allow-scripts allow-same-origin …">`.
Browsers connect **directly** to kernels. Sibling hostnames such as `hub.example.com` and `sandboxes.example.com` are supported.
The server rejects identical or parent/child app and sandbox hostnames.
It uses `MARIMOHUB_APP_BASE_URL`, with the OIDC redirect URI as a fallback when the app URL is unset or blank.
Surrounding whitespace is ignored. A nonblank invalid value blocks startup instead of using the fallback.
Both URLs must have the same origin when both are present.
A configured kernel host without a valid app origin prevents startup for every authentication backend.
The Cloudflare Worker example also compares against the request hostname.

Sibling subdomains share cookie scope. Separate registrable domains provide stronger isolation from cookies set by notebooks.

```bash
# app:      https://hub.example.com
# kernels:  https://sandboxes.example.com
MARIMOHUB_APP_BASE_URL=https://hub.example.com
MARIMOHUB_SANDBOX_EXPOSURE=subdomain   # default
MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME=sandboxes.example.com
```

The hub does not authenticate direct kernel traffic. Protect the kernel endpoint
at the ingress. [Native kernel authentication](#native-kernel-authentication)
is optional and off by default. Treat kernel URLs as sensitive.

The session API exposes `sandbox_url` only to authorized editors, ephemeral
session owners, app users, and shared-app viewers allowed by the [viewer mode](/apps#who-can-do-what).

### `proxy`: forwarded through the app

Use proxy mode only if you trust every notebook author. Kernels share the app's
origin, so notebook JavaScript can act as anyone who opens the notebook (XSS).
This includes [app users](/apps) and viewers with `MARIMOHUB_VIEWER_MODE` set to
`applications` or `ephemeral-sandbox`.

The Node server requires `MARIMOHUB_AUTH_SESSION_SECRET` and an explicit acknowledgement
of this risk. It ignores `MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME`. Cloudflare Workers use
`subdomain`.

```bash
MARIMOHUB_SANDBOX_EXPOSURE=proxy
MARIMOHUB_SANDBOX_PROXY_ACK_UNTRUSTED=true
MARIMOHUB_APP_BASE_URL=https://hub.example.com  # optional public URL for browser links
```

At `https://hub.example.com/proxy/<token>/…`, the token carries the signed project
and session IDs. The proxy checks the signature, sign-in and suspension on every
request. Each process caches successful editor admissions for up to five seconds.
After a stop or role revocation, an admitted editor may still make requests or
open WebSockets during that window.

Open WebSockets close at the earliest known expiry of the session authorization,
credential, entitlements or subject security context. The server does not recheck
permissions while the socket is open.

Kubernetes proxy mode uses each kernel's internal Service URL. It does not query,
create, or delete Ingresses. Before you change from subdomain exposure, complete
the required [session drain](/deploying/kubernetes#changing-from-subdomain-to-proxy).
A session Ingress from an earlier release otherwise stays public and becomes
orphaned.

HTTP and WebSocket proxies remove hub credentials before they forward requests to kernels or secondary editor surfaces.
The filter includes cookies, Authorization, Cloudflare Access headers, the IAP assertion, and configured `MARIMOHUB_AUTH_PROXY_HEADER` names.
Library deployments must supply custom identity headers through `sandbox.credentialHeaders`.
With jobs enabled, the proxy adds an encrypted
[app-jobs credential](https://github.com/marimo-team/marimohub/blob/main/development_docs/app-jobs.md)
to app sessions. It authenticates only `/api/app-jobs/v1` and does not expose the visitor's identity.

## Shared container networks

[Shared network routing](/compute#routing-over-a-shared-network) requires
a separate acknowledgement from proxy exposure. Acknowledging the risk does
not configure firewall rules or verify isolation.

Containers on the same network can typically reach each other's listening ports,
even when no ports are published. A notebook can contact another user's kernel
or editor without passing through the hub's session checks. This risk also
applies to shared networks with published routing.

If the hub trusts unsigned `proxy-header` identity headers, a sandbox that can
reach its HTTP listener directly can impersonate a user by supplying those
headers. Stripping headers at the reverse proxy only protects requests that
pass through it.

- Use a dedicated network. Restrict traffic so the hub can initiate connections
  to sandboxes, while sandboxes cannot initiate connections to each other or
  to the hub's trusted HTTP listener. Verify these rules from a sandbox.
- If you cannot block direct access to the hub, use an authentication backend
  that verifies credentials, such as OIDC, instead of unsigned proxy headers.
- Enable [native kernel authentication](#native-kernel-authentication) with
  `MARIMOHUB_SANDBOX_AUTH=on`. It protects marimo kernels only. Secure secondary
  editors separately.

## Native kernel authentication

`MARIMOHUB_SANDBOX_AUTH` controls native marimo authentication for new editor and
app sessions:

| Value           | Behavior                                                                                                          |
| --------------- | ----------------------------------------------------------------------------------------------------------------- |
| `off` (default) | Starts marimo with `--no-token` for cross-site iframe compatibility. Protect direct kernel access at the ingress. |
| `on`            | Creates an independent 256-bit token per session and starts marimo with `--token --token-password-file`.          |

Hub login and proxy authorization do not change. Existing sessions retain their
authentication mode. Stop and start them to apply a changed setting. Scheduled
jobs do not use native authentication.

With `on`, the provisioner stores the token in a reserved file outside the
workspace. The launch command contains the file path, not the token. Quiet mode
suppresses token-bearing startup URLs, and log capture redacts `access_token`.

In `subdomain` mode, marimo exchanges the URL's token for a session cookie. In
`proxy` mode, the hub supplies the token after authorization for HTTP requests
and WebSocket upgrades. It does not forward the token to secondary editor surfaces.
Native authentication does not replace TLS, origin isolation, or hub authorization.

Browser restrictions can block the session cookie inside a cross-site iframe.
After 15 seconds, the UI offers Retry and Open in new window. Retry reloads only
the frame. A separate window makes the kernel a first-party page. The prompt is
dismissible and can also appear for healthy frames because browsers hide
cross-origin load failures.

### Partitioned kernel cookies

Partitioned cookies apply to `subdomain` sessions with `MARIMOHUB_SANDBOX_AUTH=on`.
Proxy mode, tokenless sessions, and jobs do not use them.

The kernel domain is usually a different site from the Hub. The browser then
treats the kernel session cookie in the iframe as a third-party cookie. Many
browsers block third-party cookies. With Cookies Having Independent Partitioned
State (CHIPS), the browser keeps a separate copy of the cookie for each top-level
site. The browser then sends the cookie in the iframe.

The Hub turns on partitioned cookies exactly when the kernel URL uses HTTPS. No
setting changes this rule. With an HTTP kernel URL, marimo sets its usual session
cookie. Browsers do not store `Secure` cookies over HTTP.

The Hub sets `MARIMO_SERVER_SESSION_COOKIE_PARTITIONED` in the marimo launch
command. This requires marimo 0.26.0 or later, which includes
[CHIPS support](https://github.com/marimo-team/marimo/pull/11785).
Earlier marimo versions ignore the
variable. After you update the image, restart existing sessions.

With an HTTPS kernel URL, marimo sets `HttpOnly; SameSite=None; Secure; Partitioned`.
To authenticate in a separate kernel tab, open the URL with its access token. TLS proxies must preserve
the public kernel `Host`, including the port. Before marimo starts, the Hub reserves
the public URL and passes its exact origin through `--allow-origins`. Proxy sessions
use the Hub origin instead. Tunnel readiness checks run after the kernel starts.

Browsers without CHIPS support can treat the cookie as an ordinary cross-site
cookie. Marimo's Origin check still applies. Blocking all cookies prevents cookie
authentication. The new-window recovery action remains available.

## Secondary editor surfaces

VS Code and OpenCode run in the edit sandbox. Their terminals and agents can run
shell commands and read the notebook credentials. Only users who can attach to
the edit session can use these surfaces. App sessions and viewer-owned ephemeral
sessions cannot use them.

VS Code proxy exposure checks each HTTP request and WebSocket upgrade. Like the
kernel proxy, it reuses a successful editor admission for up to 5 seconds.
OpenCode supports only subdomain exposure because its client requires root
paths. Each subdomain URL is an access capability. Do not publish these URLs.

OpenCode stores `/connect` credentials and state in its temporary surface
directory. Managed AI stores an expiring session token there, not the upstream
API key. Project configuration and bring-your-own-key providers can override it.

## Authentication fails closed

- `MARIMOHUB_AUTH_BACKEND` has **no default** — an unset backend refuses to
  start rather than silently falling back to the `dev` bypass.
- OIDC requires `MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS`. Set explicit domains or
  `*` to allow all. This prevents accidental access for every IdP account.
- OIDC requires email verification by default. Each present `email_verified`
  claim must be boolean `true` or the exact string `"true"`. `trusted-issuer`
  permits missing claims only. UserInfo must have the same `sub` as the ID token.
- Group policy accepts at most 200 claim IDs. Sessions carry mapped entitlements
  and optional selected groups, validated on every request. Overflow denies login
  and external-token authentication.
  The signed cookie is not encrypted, and `/me` exposes selected groups; the
  identity directory stores none. Groups never supply security labels or subject
  compartments. Group sessions and kernels expire with the credential; active
  connections cannot extend that deadline. See [group limits and selection](/auth#group-membership).
- Login-policy modules run with **server privileges**. Use pinned, reviewed code
  on every replica. Load errors stop startup; timeouts, exceptions, and invalid
  results deny login. The host accepts only allow/deny decisions, built-in
  entitlements, and optional selected groups. It keeps raw claims out of storage,
  logs, and client errors; selected groups enter the signed cookie. Review module
  code to prevent it from logging or storing claims. Policy sessions expire after the configured lifetime (one hour by default). Entitlements never bypass project-role checks.
- The OIDC issuer, callback, authorization endpoint, and logout endpoint must
  use HTTPS and cannot contain credentials. Stored user IDs are issuer-local
  `sub` values, so an issuer change requires an identity migration.
- The session cookie is signed with `MARIMOHUB_AUTH_SESSION_SECRET` (HS256, ≥32
  bytes). Generate it with `openssl rand -base64 32` and treat it as a secret.

Cloudflare Access requires a valid team name and a nonblank application audience.
Tokens must use RS256 and match both the audience and team issuer.

See [Auth](/auth) for provider setup.

## Authorization (roles)

Every resource decision — project guards, session gates, kernel proxies, and
list filtering — flows through one authorization service over a bounded action
vocabulary, so an allow or deny cannot differ between surfaces. Routes outside
the standard API guard carry their own scoped capability instead: the sandbox
proxies check the token, sign-in, and suspension on every request and reuse a
successful editor admission for up to 5 seconds per process (app and preview
admissions are never reused; the WebSocket path force-closes at the
authorization deadline), the managed
AI proxy and git sync accept only their own short-lived minted tokens, and the
CLI token exchange is bound by PKCE and rate budgets.

Deployments can add **security labels** to projects and notebooks. A label has a
classification and required compartments. Notebook labels add restrictions to
the project label.

Access requires both the project role and a matching subject context. A trusted
provider resolves this context at request time, never from raw login claims.
A request with a missing, expired, or invalid context fails closed. The API
returns 404. Super admins do not bypass labels.

Lists filter labels before pagination. Sessions and kernel proxies are bounded
by the earlier of the entitlement expiry and the subject-context expiry
(`authorization_expires_at`); the credential's own lifetime is not consulted.
Each subject-context resolution and constraint evaluation has a fixed 5-second
deadline; a timeout denies like any other failure and emits an operator event.
Label changes require super-admin standing and record the old and new labels in
the audit log.

Known limits:

- Git-sync tokens have no user principal. Do not enable git sync for labeled
  notebooks.
- Deployment-wide sandbox storage credentials can cross project boundaries.
  Use scoped credentials (WIF) or non-persistent workspaces.

Project creation is open by default, except for users with only app-user access.
App-only users need super-admin status or the `project-creator` entitlement.
`MARIMOHUB_PROJECT_CREATION=restricted` or `MARIMOHUB_AUTH_OIDC_PROJECT_CREATION_GROUPS`
requires these grants for everyone.
Project reads require an effective `viewer` role, obtained through ownership,
explicit user, email, or IdP group membership, or default access.
Explicit memberships take precedence over defaults.
A project default, when set, replaces deployment and OIDC defaults in both directions.
`none` removes all default access, and a role such as `editor` applies even when `MARIMOHUB_DEFAULT_ROLE=none`.
Project responses report `inherit` when no project default is set.
Each change sends the [`project.default_access_changed` alert](./project-alerts.md#alert-catalog).
See [default access](./auth.md#default-access-for-non-members) for rollout and rollback steps.
See [membership rules](./auth.md#members-users-email-invites-and-idp-groups) for multiple grants and group credentials.
Project listings and directory membership checks use the authoritative project record.
Notebook writes require project `editor` or higher. Editing or deleting a project
and reading its audit log (`GET /projects/{pid}/events`) require `manager` or higher.
The log shows notebook events only while the reader can see the notebook.
Read and audit clearance must cover the current notebook labels and, for label changes,
both the old and new labels. The project feed omits label changes with incomplete label history. See
[Auth → Authorization](/auth#authorization-roles).

Kernel access follows the same gates. App users and editors or higher roles can use
[notebook apps](/apps). Viewers also get app access under
`MARIMOHUB_VIEWER_MODE=applications` or `ephemeral-sandbox`.
Apps run notebook code with the project's integration secrets and federated credentials.
The app-user role hides source, but cannot hide data that an app displays or offers for download.
See [Notebook apps → Who can do what](/apps#who-can-do-what).

Persistent editor access also depends on the
[editor sandbox-sharing policy](/editor-sessions).
Use `exclusive` when a sandbox contains user-specific files or settings. Use
`shared` only when every project editor is trusted with the sandbox's process,
files, environment, secrets, and credentials.

### Applying labels

Use the same resource-security configuration on every API, proxy, and maintenance replica.

Super admins set and clear labels through four endpoints, from a browser
session only (personal access tokens are refused):

- `PUT` / `DELETE /api/v1/projects/{pid}/security-labels`
- `PUT` / `DELETE /api/v1/projects/{pid}/notebooks/{nid}/security-labels`

Prerequisites: the caller holds super-admin standing (`MARIMOHUB_SUPER_ADMINS`
or the `super-admin` entitlement), and the deployment sets
`MARIMOHUB_AUTHZ_CLASSIFICATION_ORDER`. Without an evaluator a `PUT` is rejected
as a validation error, because labels nobody can satisfy would lock the resource
for everyone.

Every mutation needs super-admin standing and, on an already-labeled resource,
a subject context that satisfies its current labels: an admin outside a
compartment cannot relax a label to gain visibility. Adding labels, or raising
them to a compartment superset with the same classification, is a **raise**;
anything else — clearing labels, changing the classification, dropping a
compartment — is a **lower**, a separately audited action. A notebook override
is evaluated in addition to the project labels, so it can only add
restrictions. The responses carry an `ETag`; send it back as `If-Match` to
reject a concurrent change with `412`.

Notebook duplication preserves the source notebook's security labels in the initial metadata and catalog entry.
The copy requires the same resource clearance as the original.

## Identity lookup

`GET /api/v1/users` resolves known IDs to display profiles, including email and profile picture.
Authenticated users can resolve display identities without project membership, preserving author, member, and session-owner displays on internal deployments.
Directory search still requires directory authority or project involvement.
Credential grants apply to both endpoints: restricted PATs and service accounts cannot resolve arbitrary identities, and selected-project tokens cannot access the deployment directory.
Authenticated callers can always resolve their own profile.

## Sandbox artifact reads

Capture accepts only regular files and rejects symlinks in every path component.
Source artifacts have a fixed 25 MiB limit. [Workspace limits](./editor-sessions.md#workspace-limits) apply to actual bytes read, both per file and in total.
Streaming capture checks file identity, size and timestamps before committing.

Reads stop on overflow or timeout. Buffered reads allow 10 seconds per command, remote range reads 30 seconds per command, and binary streams 10 minutes per file.
A failed read preserves the last stored copy.

Compute adapters must enforce these bounds in `SandboxInstance.readFileBounded`.
Without it, sessions can run, but Hub logs a warning once per sandbox and skips artifact reads, workspace uploads and cleanup. Stored files remain intact. New sandbox changes are lost when the session ends.

## Integration trust

Project managers control project integrations. Super admins control organization integrations.
These features require explicit integration configuration:

- [Startup scripts](./integrations.md#startup-script) run with the sandbox user's permissions and injected credentials.
  Script text is ordinary configuration. Store secrets in an Environment variables integration.
- [Agent context](./surfaces.md#shared-instructions-and-skills) supplies instructions, skills, and settings that can enable commands, hooks, plugins, and MCP servers in the sandbox.
- [HTML head](./integrations.md#html-head) fragments can execute scripts in app viewers' browsers.
  Viewers can read the fragments. Do not include secrets.
- [Object uploads](./data-browser.md) require `allow_write: true`, write-capable integration credentials, and both `integration.use` and `integration.write` authorization.
  `allow_write` defaults to `false`. Ambient server credentials cannot write.

Disabling an integration affects future launches or requests. External writes and script side effects remain.
Existing sessions and HTML exports can retain previous integration content.
See [Changes and removal](./integrations.md#changes-and-removal) for cleanup behavior.

## Request safety

- **CSRF:** state-changing requests are same-origin by default; add trusted
  cross-origins with `MARIMOHUB_ALLOWED_ORIGINS`.
- **Cost / DoS:** `MARIMOHUB_MAX_SESSIONS_PER_USER` (default 10) caps concurrent
  kernels per user; `0` disables the cap.
- **Token-authenticated routes:** `/api/ai/v1` ([managed AI](ai.md)),
  `/api/sync/git/v1` (git sync), and `/api/wif/v1/credentials`
  ([federated credentials endpoint](workload-identity-federation.md#refreshable-credentials))
  skip the cookie and CSRF chain and authenticate by bearer token alone.
  Notebook sandboxes call the managed AI and federated credentials routes on the
  app origin.
- **Job credentials.** A sandbox uses an attempt-scoped bearer token at
  `/api/job-execution/v1` for [run updates](jobs.md#run-metadata). A sandboxed frame
  uses an encrypted, user- and run-scoped bearer token for the [live event stream](jobs.md#follow-a-run-while-it-executes)
  at `/api/run-follow/v1`. That endpoint allows any origin. Its health probe and CORS preflight are public.
- **Security headers** (anti-clickjacking, nosniff, HSTS, referrer policy) wrap
  the SPA/static responses.
- **SPA Content Security Policy:** the Node server sends a report-only policy.
  Connections are limited to the app origin. Proxy-mode frames also use only the app origin.
  Direct sandbox exposure permits HTTP(S) frames because providers assign their origins at runtime.
  This frame allowance is intentional and does not protect against iframe exfiltration.
  The policy also permits local scripts (with `'wasm-unsafe-eval'` for WebAssembly), inline styles, HTTPS and data/blob images, and local and blob workers.
  Fonts are bundled with the app, so `font-src` allows only the app origin.
  Browsers report violations in the developer console. The policy does not block resources yet.
  Before enforcement, review violations from the deployment's integrations and narrow the permitted origins.
  Kernel proxy and HTML snapshot policies remain separate.

## Storage integrity

The catalog pointer is updated with an atomic compare-and-swap (conditional
write). marimohub verifies the store honors conditional writes **at boot** and
refuses to run on one that doesn't, so concurrent edits can't corrupt state.
See [Storage](/storage#requirement-atomic-conditional-writes).

## Secrets handling

Keep secret `MARIMOHUB_*` values (storage keys, OIDC client secret, session
secret, compute tokens) out of source. Use a Kubernetes Secret / your secrets
manager and inject via `envFrom` — see [Operations](/operations#secrets) and
[Deploying with Helm](/deploying/helm). The published image and Helm chart run
**non-root with a read-only root filesystem and all capabilities dropped** by
default.

Kubernetes, Docker, Podman, and CoreWeave send session environment values through
stdin to private files outside the workspace. Exec arguments contain no
injected values. Files use mode `0600` in directories with mode `0700` and remain
until sandbox destruction. Notebook code can read its own credentials.

With `MARIMOHUB_WIF_CREDENTIALS_DELIVERY=endpoint`, the sandbox gets a bearer
token that fetches cloud credentials from the hub for the life of the session, up
to seven days. The token has no network binding: anyone who copies it can fetch
credentials from outside the sandbox while the session is live. Each request
re-checks the session, owner, and project, so a revocation blocks the next
request. Credentials already issued stay valid until they expire, up to about
one hour. See
[Workload Identity Federation](workload-identity-federation.md#refreshable-credentials).

Environment preparation adds one remote command per new set of values, including
process overrides. Commands reuse the file while values stay unchanged.
Workspace file transfers are unchanged.

Cloudflare endpoint bucket mounts use the SDK credential proxy to keep mount
credentials outside the container filesystem.

With `MARIMOHUB_PERSIST_WORKSPACE=workspace`, session teardown persists hidden
files such as `.env` and `.git/` to the bucket. Any project member with read
access can read them through the workspace files API. Every later session
restores them into the sandbox. Keep credentials in
[integration secrets](integration-secrets.md), not in workspace files.

## Shared deployment credentials

[AWS](integration-secrets.md#aws-project-policies) and
[source-control](syncing.md#repository-project-policies) project policies are optional. Unset
or blank policies keep existing access with a startup warning. The hub enforces
configured rules before it uses shared credentials.

Set a repository policy for every configured source-control provider: GitHub,
GitLab, and Azure DevOps Services. Without one, every project can use the shared
GitHub App installation, GitLab token, or Azure DevOps identity for any repository
that credential can reach.

Ambient object browsing excludes the configured hub bucket or Azure container,
even with server ambient access enabled. The exclusion matches names within each
provider, across endpoints and accounts. Explicit integration credentials remain
available.

Use a separate data bucket for ambient browsing. Restrict hub storage credentials
to hub storage.

## Previews

A [notebook preview](notebook-previews.md) runs the code at the chosen branch or
commit with the parent notebook's integrations and secrets.
Configuring the [GitHub App](configuration.md#github-app) enables previews.

- Only managers and admins can create or delete previews.
- Viewers and app users who can open the notebook can open its previews, within
  their usual runtime modes.
- A branch preview republishes on every push. After a manager creates it, anyone
  who can push to that branch can run code with the notebook's credentials.
- A pinned commit preview runs one SHA. marimohub checks only that the
  notebook's repository resolves the SHA, so review the commit before you pin it.
- With pull request tracking, preparation fails if the PR's head branch is not in
  the notebook's repository. Fork PRs are not supported.
- With [PR automation](notebook-previews.md#automatic-pr-previews), same-repository
  PRs run with the notebook's credentials. The Action skips a run with an empty
  `hub-token`. The generated workflow also skips Dependabot PRs.
- Any repository writer can edit the workflow in a PR and read `MARIMOHUB_TOKEN`.
  Limit the [API token](api-tokens.md) to `preview.manage` on the previewed
  projects. Store it as a protected secret, for example in a GitHub environment
  with required reviewers.

Protect previewed branches with GitHub branch protection or rulesets, so that only
trusted people can push to them. Restrict the App's repositories with
[repository project policies](syncing.md#repository-project-policies).

## Personal GitHub publishing

**Use isolated notebook origins for untrusted code.** Same-origin proxy notebooks can invoke authenticated hub actions as the viewer, including personal GitHub publication.
Server-only tokens, [app routing](configuration.md), and iframe controls do not isolate code on a shared origin.

Personal publishing requires hub authorization, repository policy approval, and GitHub user/App access.
Account connections grant no hub roles or API token scopes.
Only browser sessions can manage connections. API tokens, service accounts, MCP credentials, and job credentials cannot manage them.

OAuth binds one-use state and S256 PKCE to the hub user, browser, App, origin, and callback URI.
It uses an expiring HttpOnly cookie.
Each user can make 30 callback attempts per 15 minutes, separate from the MCP `/authorize` limit.
Excess attempts redirect to the account page with `connection=failed`.
Access and refresh tokens use path-bound encryption in hub storage.
Encryption protects a bucket-only leak. Server or KEK compromise can expose credentials.
Provider errors omit token bodies and transport causes from application logs.

**Exclude OAuth callback query strings from reverse-proxy logs.** The hub omits callback URLs from HTTP tracing.

**A verified signature proves provenance, not human review.** Agents and notebooks can cause authorized commits without the connected person's review.
The guarantee covers new personal publication commits, not repository history or merge results.
[Local Git identity](syncing.md#local-git-identity) uses editable profile metadata that can become public.

Disconnect blocks new credential use before remote revocation. It cannot recall requests already sent to GitHub.
If revocation is uncertain, revoke the App authorization in GitHub account settings.
App mode does not revoke personal credentials. Its shared installation authority is independent of each user's GitHub permissions.
Limit installation repositories and hub repository policies. See [Operations](operations.md#personal-github-credentials) before configuration changes or backup restore.

### GitHub tokens in editors

With `MARIMOHUB_SOURCE_CONTROL_GITHUB_USER_TOKEN_DELIVERY=endpoint`, any code in an exclusive, persistent editor can request the owner's GitHub token.
GitHub limits access to repositories and permissions shared by the owner and the installed App. Hub repository policies apply only to hub operations.
Refresh tokens stay in the hub.

The hub sets the endpoint URL and credential at launch. The owner can connect GitHub later.
The session lasts at most seven days, subject to earlier authorization deadlines.

Use the endpoint with the GitHub CLI from Bash (requires curl and jq).

```bash
(
  set -eo pipefail
  token=$(curl -fsS -H "Authorization: Bearer $MARIMOHUB_GITHUB_TOKEN_CREDENTIAL" \
    "$MARIMOHUB_GITHUB_TOKEN_URL" | jq -er '.data.token')
  GH_TOKEN="$token" gh api --hostname github.com user
)
```

Each GET checks session access. Clients can reuse `data.token` in memory until just before `data.expires_at` (UTC).
Ending the session blocks new requests. GitHub can still accept a previously issued token until expiry or revocation.

| Response | Action                                                                                             |
| -------- | -------------------------------------------------------------------------------------------------- |
| 401      | Start a new editor session to get a fresh hub credential.                                          |
| 403      | Check session access. If the message asks you to reconnect GitHub, open your hub account settings. |
| 503      | Wait for the interval in `Retry-After`, then retry.                                                |
