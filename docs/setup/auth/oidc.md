<!-- Setup snippet — included by docs/auth.md and rendered in the deployment wizard. -->

App-native OpenID Connect is the production backend. marimohub discovers the
provider endpoints from `/.well-known/openid-configuration`. You supply the
issuer, client credentials, and redirect URI.

```bash
MARIMOHUB_AUTH_BACKEND=oidc
MARIMOHUB_AUTH_OIDC_ISSUER=https://accounts.example.com
MARIMOHUB_AUTH_OIDC_CLIENT_ID=…
MARIMOHUB_AUTH_OIDC_CLIENT_SECRET=…
MARIMOHUB_AUTH_OIDC_REDIRECT_URI=https://hub.example.com/api/auth/callback
MARIMOHUB_AUTH_SESSION_SECRET=…            # signs the session cookie (HS256, ≥32 bytes)
MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS=example.com  # REQUIRED allowlist (verified email); `*` allows all
# MARIMOHUB_AUTH_OIDC_AUDIENCE=…           # deprecated and ignored; aud must contain the client ID
# MARIMOHUB_AUTH_OIDC_PROMPT=consent       # optional: override the default (select_account) OAuth prompt
# MARIMOHUB_AUTH_OIDC_SCOPES="openid email profile groups" # add only provider-required scopes
```

The **redirect URI** is always `https://<your-host>/api/auth/callback`. Register
this exact value with your provider. A different value causes a
`redirect_uri_mismatch` error. `ALLOWED_EMAIL_DOMAINS` is **required**. Set one
or more domains, or set `*` to allow all.

The login email comes from UserInfo when it supplies `email`, otherwise from
the ID token. UserInfo must match the validated ID token's `sub`.

By default, the email source must supply `email_verified`. Every present claim
in either source must be boolean `true` or the exact string `"true"` (Cognito
compatibility). `MARIMOHUB_AUTH_OIDC_EMAIL_VERIFICATION=trusted-issuer` permits
missing claims only, including with a domain allowlist.

The signed session JWT has a 3,800-byte limit. If necessary, marimohub omits the
profile picture first and the display name second. Required identity and
authorization claims are never omitted. Login fails if they exceed the limit.

The issuer, callback, discovered authorization, and discovered logout endpoints
must use HTTPS and cannot contain embedded credentials.

### Sign out

If your provider advertises `end_session_endpoint`, register the Hub’s
**post-logout redirect URI** on your OIDC client. Combine the origin of
`MARIMOHUB_AUTH_OIDC_REDIRECT_URI` with the path of `MARIMOHUB_APP_BASE_URL`,
for example `https://hub.example.com/` or `https://hub.example.com/hub`.

Keep the `Sec-Fetch-Site` request header when proxying `/api/auth/logout`
so the Hub can verify that sign-out started on the same origin.

**Sign out** ends the Hub session. If the endpoint is available, the Hub
asks the provider to sign you out and return you to that URI. The provider
may keep you signed in if the ID token is unavailable or too large.
Exclude logout query strings from logs because `id_token_hint` contains the ID token.

### Groups and roles

Group authorization is optional and uses exact provider group IDs. Set a JSON
Pointer to the provider's group string or array. Then set at least one group policy:

```bash
MARIMOHUB_AUTH_OIDC_GROUPS_CLAIM=/groups
MARIMOHUB_AUTH_OIDC_ALLOWED_GROUPS=hub-users
MARIMOHUB_AUTH_OIDC_SUPER_ADMIN_GROUPS=hub-platform-admins
MARIMOHUB_AUTH_OIDC_PROJECT_CREATION_GROUPS=hub-project-creators
MARIMOHUB_AUTH_OIDC_DEFAULT_APP_USER_GROUPS=hub-app-users
MARIMOHUB_AUTH_OIDC_DEFAULT_VIEWER_GROUPS=hub-viewers
MARIMOHUB_AUTH_OIDC_DEFAULT_EDITOR_GROUPS=hub-editors
MARIMOHUB_AUTH_OIDC_DEFAULT_MANAGER_GROUPS=hub-project-managers
```

Nested claims use JSON Pointer syntax, such as `/realm_access/roles`.
Array elements use zero-based indices, such as `/identities/0/groups`.
`ALLOWED_GROUPS` controls login. The other lists map groups to internal
entitlements. The session stores mapped entitlements and only the selected
membership group IDs. Without membership selection, the session stores no group IDs.

If `ALLOWED_GROUPS` is set, it must contain at least one group ID. An empty list
fails at startup. Unset it to disable the login group restriction.

`PROJECT_CREATION_GROUPS` controls who can create projects:

- If unset, [project creation policy](/auth#authorization-roles) applies, including the app-only exception.
- If the value is empty, only super admins can create projects.
- If the value contains group IDs, super admins and matching users can create projects.

If no super admin is configured, an empty value prevents every user from creating projects.
Setting the variable implies `MARIMOHUB_PROJECT_CREATION=restricted`, which also
works without group mapping; combining it with `MARIMOHUB_PROJECT_CREATION=open`
is rejected at startup.

An empty value does not require `GROUPS_CLAIM`. A non-empty value requires the claim and creates a group-derived session entitlement.

Group sessions default to one hour. For a 12-hour session, set both limits:

```bash
MARIMOHUB_AUTH_SESSION_TTL_SECONDS=43200
MARIMOHUB_AUTH_OIDC_GROUP_SESSION_TTL_SECONDS=43200
```

The shorter limit applies. Both accept up to 2592000 seconds (30 days). A user
removed from an IdP group can retain access until the issued session expires.
The new limits apply on the next sign-in. Kernels inherit the session JWT expiry
as a fixed authorization deadline. Active editors cannot extend it. Session
reuse keeps the earliest caller credential deadline. At expiry, the lifecycle
destroys the kernel and the proxy closes WebSockets. This teardown skips the
final capture so that the kernel stops promptly. Periodic snapshots limit
potential data loss.

The groups claim accepts a string or an array of strings in ID tokens, UserInfo,
and external access tokens. `"hub-users"` is equivalent to `["hub-users"]`.
Matching is exact: no splitting, trimming, or case conversion.

Missing, malformed, or oversized group data cannot satisfy the login policy.
marimohub accepts at most 200 group IDs. It does not resolve group-overage
references from the provider. Configure the IdP to emit only the groups that
marimohub needs.
Group-derived roles and project-creation access apply to browser sessions and
enabled [external access tokens](#external-access-tokens). They do not transfer
to personal access tokens.

After you enable project-creation groups, matching users must sign in again. Existing sessions do not contain the new entitlement.

For a strict rollout, first deploy the new version without the variable. Then set the variable after all replicas run the new version.

The user ID is the OIDC `sub` within the configured issuer. The same `sub` from
another issuer can identify a different person. Therefore, an issuer URL change
is an identity migration. Reconcile stored owners and members before the change.

Generate a session secret with `openssl rand -base64 32`.

### Group membership

To retain selected group IDs in the current credential, configure exact IDs, prefixes, or both:

```bash
MARIMOHUB_AUTH_OIDC_GROUPS_CLAIM=/groups
MARIMOHUB_AUTH_OIDC_MEMBERSHIP_GROUPS=hub-team-data,hub-team-ml
MARIMOHUB_AUTH_OIDC_MEMBERSHIP_GROUP_PREFIXES=/marimohub/
```

Selection is case-sensitive: exact IDs match whole values; prefixes match the
start of a value without a path boundary. Either list can select a group.
Configure at most 200 exact IDs and 20 prefixes. The host trims spaces around
each comma-separated entry. Empty lists and empty entries are invalid.

::: warning Use immutable group IDs
Matching is exact-string, and a matching group grants project roles. Configure
the groups claim to emit immutable, IdP-unique IDs, such as Microsoft Entra
object IDs or Okta group IDs, not display names. Never select groups that users
can create or rename.
:::

To select all groups, set `MARIMOHUB_AUTH_OIDC_MEMBERSHIP_GROUPS='*'`.
`*` must be the only entry, and `MARIMOHUB_AUTH_OIDC_MEMBERSHIP_GROUP_PREFIXES`
must be unset. Otherwise, startup fails.
The same ID limits and credential expiry apply. The raw provider claim remains limited to 200 entries, including duplicates.

Only this membership setting treats `*` as a wildcard. Prefixes, admission lists,
and role mappings remain literal; `team-*` is not a glob pattern.

IDs and prefixes must contain 1–128 Unicode characters, with no control
characters, commas, or leading or trailing whitespace. Internal spaces, `@`, and
leading `/` are valid. The host discards selected IDs that fail these rules;
malformed provider claims still fail admission. A missing claim produces no groups.

The host removes duplicate IDs and sorts them by code unit.
The selected set must fit within **32 groups and 1,280 UTF-8 bytes of JSON**.
Overflow fails browser login with `auth_failed` or rejects external-token authentication. The host does not truncate the set.
If authentication exceeds these limits, narrow the group selection.

The cookie is signed, not encrypted, and `GET /api/v1/me` exposes selected groups.
Do not select sensitive group names. The identity directory stores no groups.
Logs contain counts only. `oidc_session_issued` records entitlements, retained
groups, and `unretainable` (selected values that fail the ID rules).
`oidc_membership_groups_exceeded` is an error-level event for overflow on both
browser login and external access tokens. It records the `retained` count.
External tokens also log `oidc_access_token_rejected` with reason
`membership_groups_exceeded`.

Group changes at the IdP take effect when the authenticated groups refresh.
Existing browser sessions can retain groups until the credential expires.
External OIDC access tokens use the same selection rules and retain groups until token expiry.
Personal access tokens, service accounts, background work, and non-OIDC backends have no group source. Their `/me` response contains `groups: []`.

A matching [project group membership](/auth#idp-groups) grants its assigned role.
Groups do not supply security labels or subject compartments.

For Microsoft Entra, select **Groups assigned to the application** to limit the
provider claim. See [Microsoft's group limits and application assignment](https://learn.microsoft.com/en-us/entra/identity/hybrid/connect/how-to-connect-fed-group-claims).
Group overage omits the claim and produces no retained groups. The host does not
resolve overage references through Microsoft Graph.

### Login-policy module

When a group mapping cannot express your access rule — for example, an approved
department AND a minimum level AND a set of required attribute values — load a
trusted login-policy module instead:

```bash
MARIMOHUB_AUTH_OIDC_LOGIN_POLICY_BACKEND=library
MARIMOHUB_AUTH_OIDC_LOGIN_POLICY_LIBRARY=/etc/marimohub/oidc-login-policy.mjs
# MARIMOHUB_AUTH_OIDC_LOGIN_POLICY_TIMEOUT_SECONDS=5        # 1–30; a timeout denies login
# MARIMOHUB_AUTH_OIDC_LOGIN_POLICY_SESSION_TTL_SECONDS=3600 # 300–2592000
```

The built-in adapter still completes all OIDC protocol work: discovery, PKCE,
state and nonce, ID-token verification, UserInfo subject binding, email
verification, and the email-domain allowlist. The module runs after that
validation and before session signing. It receives the validated ID-token and
UserInfo claims as separate read-only objects and returns one bounded result: an
allow or deny decision, plus the built-in entitlements (`super-admin`,
`project-creator`, `default-role:app-user`, `default-role:viewer`,
`default-role:editor`, `default-role:manager`).
`project-creator` permits creation on restricted deployments and for app-only users.
`MARIMOHUB_AUTH_OIDC_LOGIN_POLICY_BACKEND=none` (or unset) disables the module.

A login-policy module cannot be combined with the group configuration above.
It applies only to browser sessions. Personal access tokens receive neither its
entitlements nor its groups.

The module runs in-process with server privileges. Bundle its dependencies into
one `.mjs` file, pin its version, and mount the same artifact on every replica.
Load errors stop server startup. Policy denials show a generic access-policy
message. Errors, timeouts, and malformed results fail login with a generic
sign-in error and a bounded operator log event.

An allow result can include `groups: ['team-data', 'team-ml']`. The host validates
these IDs against the [membership limits](#group-membership), deduplicates them,
and sorts them. Omission produces `groups: []`. The module selects groups itself;
no host selection filter applies. Invalid IDs fail login rather than being discarded.

The host keeps raw claims out of storage and logs. Only selected groups enter
the signed cookie. Review module code to prevent it from logging or storing
claim values.

Invalid group results fail login with one of these bounded problem codes:
`groups_not_an_array`, `invalid_group`, `too_many_groups`, or `groups_on_deny`.
The policy analyzer shows selected groups and supports expected-group assertions.
Its login stage evaluates modules only, not environment-based group mappings.

The optional field keeps login-policy API version `1`, but older hosts reject
`groups` as `unknown_result_field`. Deploy a host version that supports groups
on every replica before a module returns them.

Policy sessions default to one hour. Their lifetime is the shorter of the general
browser-session TTL and the login-policy TTL. Both accept up to 30 days. A module change requires a server
restart and takes effect on the next login.

The module controls login eligibility and deployment roles. It cannot see
projects or notebooks, and entitlements never bypass project-role checks.
See [Security](/security) and the
[example module](https://github.com/marimo-team/marimohub/blob/main/examples/external-adapter/oidc-login-policy.mjs).

### Google

1. In the [Google Cloud Console](https://console.cloud.google.com/apis/credentials),
   open **APIs & Services → Credentials**.
2. **Create Credentials → OAuth client ID**, application type **Web application**.
3. Under **Authorized redirect URIs**, add `https://hub.example.com/api/auth/callback`.
4. Copy the **Client ID** and **Client secret**.

```bash
MARIMOHUB_AUTH_OIDC_ISSUER=https://accounts.google.com
MARIMOHUB_AUTH_OIDC_CLIENT_ID=…apps.googleusercontent.com
MARIMOHUB_AUTH_OIDC_CLIENT_SECRET=…
MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS=example.com   # a single domain is also sent to Google as the `hd` hint
```

The default OAuth `prompt` is `select_account`, which displays the Google
account chooser. Set `MARIMOHUB_AUTH_OIDC_PROMPT=consent` to display the consent
screen again.

See [Google's OpenID Connect docs](https://developers.google.com/identity/openid-connect/openid-connect).

### Microsoft Entra ID

1. In the [Entra admin center](https://entra.microsoft.com) (or Azure Portal),
   go to **App registrations → New registration**.
2. Set a **Web** redirect URI of `https://hub.example.com/api/auth/callback`.
3. From **Overview**, copy the **Application (client) ID** and **Directory
   (tenant) ID**; under **Certificates & secrets**, create a **client secret**.

```bash
# tenant-scoped issuer (use `organizations` or `common` for multi-tenant)
MARIMOHUB_AUTH_OIDC_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0
MARIMOHUB_AUTH_OIDC_CLIENT_ID=<application-client-id>
MARIMOHUB_AUTH_OIDC_CLIENT_SECRET=…
```

See [Microsoft's OIDC docs](https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc).

### Okta

1. In the Okta Admin Console, open **Applications → Create App Integration**.
2. Choose **OIDC - OpenID Connect** and **Web Application**.
3. Add `https://hub.example.com/api/auth/callback` as a **Sign-in redirect URI**.
4. Copy the **Client ID** and **Client secret** from the app's **General** tab.

```bash
MARIMOHUB_AUTH_OIDC_ISSUER=https://<your-org>.okta.com
MARIMOHUB_AUTH_OIDC_CLIENT_ID=…
MARIMOHUB_AUTH_OIDC_CLIENT_SECRET=…
```

If you use an Okta authorization server, the issuer is
`https://<your-org>.okta.com/oauth2/<server-id>`. See
[Okta's OIDC docs](https://developer.okta.com/docs/concepts/oauth-openid/).

### Auth0

1. In the [Auth0 Dashboard](https://manage.auth0.com), open **Applications →
   Create Application** and pick **Regular Web Application**.
2. Under **Settings → Allowed Callback URLs**, add
   `https://hub.example.com/api/auth/callback`.
3. Copy the **Domain**, **Client ID**, and **Client Secret** from **Settings**.

```bash
# note the trailing slash on the issuer
MARIMOHUB_AUTH_OIDC_ISSUER=https://<tenant>.auth0.com/
MARIMOHUB_AUTH_OIDC_CLIENT_ID=…
MARIMOHUB_AUTH_OIDC_CLIENT_SECRET=…
```

See [Auth0's OIDC docs](https://auth0.com/docs/authenticate/protocols/openid-connect-protocol).

### External access tokens

The Hub can accept JWT access tokens from the browser-login OIDC issuer.
This optional feature supports the API and the Node MCP server. Browser login
and existing Hub tokens continue to work.

After you configure OIDC browser login, add these variables:

```dotenv
MARIMOHUB_AUTH_OIDC_ACCESS_TOKENS=on
MARIMOHUB_AUTH_OIDC_ACCESS_TOKEN_AUDIENCE=https://hub.example.com/api
# Optional. Otherwise, the Hub discovers JWKS from the configured OIDC issuer.
# MARIMOHUB_AUTH_OIDC_ACCESS_TOKEN_JWKS_URL=https://accounts.example.com/jwks
# Optional. Lets issuer-specific scopes grant a preset. See "Scope grants".
# MARIMOHUB_AUTH_OIDC_ACCESS_TOKEN_SCOPE_GRANTS=marimohub-prod=edit
```

REST clients use the configured audience. MCP clients use the public MCP URL, including
any base path (e.g. `https://hub.example.com/hub/mcp`). For isolation, issue separate
tokens for each audience. For a shared audience, set the REST audience to the MCP URL.

The issuer and JWKS endpoint must use HTTPS without embedded credentials.
Startup fails for incomplete configuration, non-OIDC backends, or custom OIDC login-policy modules.
The audience, JWKS, and scope-grant variables require `MARIMOHUB_AUTH_OIDC_ACCESS_TOKENS=on`.

#### Issuer requirements

Configure the issuer to issue JWT access tokens for the Hub resource with these claims:

| Claim            | Requirement                                                     |
| ---------------- | --------------------------------------------------------------- |
| `iss`            | Exact configured OIDC issuer                                    |
| `aud`            | Includes the endpoint audience. Excludes the browser client ID. |
| `sub`            | Same subject as browser login                                   |
| `email`          | User email that satisfies the domain allowlist                  |
| `email_verified` | `true` or `"true"`. Omission requires `trusted-issuer`.         |
| `client_id`      | Nonempty ID of the OAuth client that requested the token        |
| `iat`, `exp`     | Integer issuance and expiry times, in Unix seconds              |
| `scope`          | OAuth scopes, including a Hub grant scope (see below)           |

The `scope` claim can be a space-separated string (RFC 9068) or a JSON array of
strings, as IdentityServer and Duende send it. `["marimohub-prod", "openid"]` is
equivalent to `"marimohub-prod openid"`. Each scope must be a nonempty OAuth scope
token: printable ASCII without spaces, `"`, or `\`. The joined claim cannot exceed 8,192
characters. An empty array or a non-string entry rejects the token.

The total token lifetime (`exp - iat`) cannot exceed 3,600 seconds.
If group authorization uses a shorter session lifetime, that limit applies instead.
The Hub rejects future `iat` or `nbf` values and expired tokens.

The token must use an asymmetric signature and a key from the trusted JWKS.
Supported algorithms are RS256/384/512, PS256/384/512, ES256/384/512, and EdDSA.
The Hub accepts an absent `typ`, `JWT`, `at+jwt`, or `application/at+jwt` header.
It rejects opaque tokens, browser ID tokens, and tokens with a `cnf` binding.
The Hub does not support DPoP or mutual-TLS token bindings on this path.

If group policies are configured, include those groups in the access token.
The Hub applies the same email and group admission policies as browser login.
It does not fetch UserInfo or reuse stored group claims for external authentication.
Missing group claims grant no group entitlements and cannot satisfy a group allowlist.

The Hub maps `sub` directly to the existing user ID. The issuer must supply
the same subject across browser login and external clients. The Hub does not
link accounts by email or translate pairwise subjects. Gateways can use client credentials for [MCP tool discovery](/mcp#gateway-tool-discovery).

#### Scope grants

| OAuth scope      | Permitted actions                                                       |
| ---------------- | ----------------------------------------------------------------------- |
| `marimohub:read` | Read projects and integrations                                          |
| `marimohub:run`  | Read, use integrations, and run sessions                                |
| `marimohub:edit` | Run, edit notebooks, save working branches, and publish change requests |
| `marimohub:full` | All actions available to a bearer credential                            |

User tokens require at least one grant scope. Multiple grant scopes combine
their actions. The Hub ignores unrelated scopes and rejects tokens without a
recognized grant scope. Calling MCP tools also requires `mcp:tools`.

If the issuer cannot issue scopes with these names, map its own scopes to a
preset with `MARIMOHUB_AUTH_OIDC_ACCESS_TOKEN_SCOPE_GRANTS`. The value is a
comma-separated list of `scope=preset` pairs, where the preset is `read`, `run`,
`edit`, or `full`:

```dotenv
MARIMOHUB_AUTH_OIDC_ACCESS_TOKEN_SCOPE_GRANTS=marimohub-prod=edit,marimohub-reports=read
```

Mappings are case-sensitive and add the preset's actions to the token's grants.
Startup rejects malformed pairs, unknown presets, invalid scope names, and
duplicate scopes. It also rejects these reserved scopes:

- any scope that starts with `marimohub:`
- `mcp:tools` and `mcp:discover`
- the identity scopes `openid`, `profile`, `email`, and `offline_access`

Use dedicated Hub scopes. A mapping applies to every otherwise-valid token with
that scope, from any OAuth client.

Discovery metadata and MCP challenges advertise only built-in scopes; clients
must request custom scopes explicitly.

These scopes belong in the access token. `MARIMOHUB_AUTH_OIDC_SCOPES` controls
browser login and does not request scopes for external clients.

Grants apply to all projects that the user can already access. They cannot
increase the user's project permissions. External tokens cannot manage Hub
tokens or access session-only administration, even for a super admin.
Per-token project selection is not supported.

To call the API, send the access token as a bearer credential:

```bash
curl https://hub.example.com/api/v1/me \
  -H "Authorization: Bearer $ACCESS_TOKEN"
```

#### Expiry and revocation

The Hub checks token signatures locally with cached signing keys. It retrieves
keys only from the configured or discovered JWKS endpoint. Failed token or key
checks deny authentication, even with a valid browser cookie in the same request.

The Hub does not store, revoke, or refresh external tokens. It does not query
the issuer for revocation status. Issuer-side revocation generally takes effect
at token expiry. Hub user suspension blocks API and MCP access, with a cache
delay of up to 30 seconds across server instances.

For client discovery and gateway behavior, see [MCP external authorization](/mcp#external-authorization).
