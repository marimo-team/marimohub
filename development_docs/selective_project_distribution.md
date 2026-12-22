# MO-9163 · Selective distribution of organization data connections

**Proposed decision.** Keep existing all-project defaults unchanged. Prefer project-owned
connections for subsets. Introduce an explicit project allowlist only when one org owner must
rotate a connection centrally. This proposal creates no grants and excludes other integration
kinds, including Chat servers and skills.

| Distribution        | Use when                                          | Trade-off                                                                                       |
| ------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Project copy        | Projects own changes and retirement independently | Copies outlive the source. Rotation and revocation are separate.                                |
| All-project default | Every current and future project should inherit   | One rotation affects everyone. Overrides let projects opt out but cannot restrict distribution. |
| Org allowlist       | A subset needs one rotation owner                 | One configuration and version history. Every read and workload must enforce eligibility.        |

[Copy](../packages/api/src/routes/integrations.ts) requires management of both projects and a
project source ID. The [store](../packages/core/src/services/integrations/ProjectIntegrationsStore.ts)
enables the copy, re-encrypts inline secrets and preserves external references. Copies can still
share an upstream secret.

## Grant lifecycle

- Require `org-integration.manage` to review or conditionally change an org connection's audience.
  Reject stale revisions. Audit actor, time, revision and old and new audience privately. Restoring
  configuration must never restore grants. Confirm broadening to all projects separately.
- Selective connections start empty. Deny on missing or invalid selective policy. Never interpret
  an unreadable grant as an all-project default. Bind grants to the connection ID, project ID and
  immutable project creation identifier. Renames preserve grants. Deletion ends them. Require a
  new grant after restore, recreation or replacement, even with a reused ID.
- Filter the org tier before merging names. Show eligible disabled and shadowed summaries.
  Only enabled, unshadowed entries are usable. A same-name project entry of any kind wins even
  when disabled. Removing or renaming it can expose an eligible default. Review org renames for
  the same effect. Revoking an org grant leaves local connections intact.

## Access matrix for review

Apply the proposed audience check alongside current [roles](../packages/core/src/authz.ts),
[action minimums](../packages/core/src/services/authorization/actions.ts),
[lifecycle and label checks](../packages/core/src/services/authorization/AuthorizationService.ts)
and [credential scopes](../packages/core/src/tokenGrants.ts). Require the correct action and
project on scoped credentials. Integration actions can work without `project.read`.
Project-scoped tokens cannot exercise deployment actions.

| Principal or operation                                              | Eligible project                                                                                                                                                                               | Excluded or revoked                                                        |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| No project access                                                   | Deny                                                                                                                                                                                           | Deny                                                                       |
| App-user                                                            | Shared apps and eligible consumer jobs only. No direct discovery or browsing.                                                                                                                  | No injection into either workload                                          |
| Viewer+, `integration.read`                                         | List and inventory summaries. No inherited data configuration, history or secrets.                                                                                                             | Omit rows, associations and counts                                         |
| Editor+, `integration.use`                                          | Integration search, capabilities, catalog and object reads, preview and download where supported                                                                                               | No hits, cache results or provider calls                                   |
| Manager or project admin                                            | `integration.manage` covers project management of connections, project probes and SQL. Manage-only tokens can check SQL capability. Upload requires `integration.write` and `integration.use`. | No org access through project operations. Local management continues.      |
| Super admin or authorized service account, `org-integration.manage` | Org routes manage, restore and probe org settings. Project admin alone is insufficient.                                                                                                        | Org authority remains independent. Project routes still check eligibility. |
| Sessions, `session.start`                                           | Editor+ can launch. Viewer modes depend on policy. App-users can start apps only. Shared apps can receive credentials. Ephemeral viewer and isolated editors skip integration rendering.       | Omit from new renders and block stale attachment and reuse                 |
| Manual jobs                                                         | `notebook.write` permits editor execution. Consumers need source access, `job.trigger` and job opt-in.                                                                                         | No injection on dispatch or retry. Stop affected runs.                     |
| Moved schedules (proposed)                                          | Pause until a destination manager approves project-owned execution, even if the author lacks destination access. Recheck grants on every run.                                                  | No injection on schedule or retry. Stop affected runs.                     |

Review indirect exposure separately. Session and job admission do not require direct
`integration.use`. Code authors can copy injected values. Consumers with source access can
read their own run HTML. Logs require editor access.

## Enforcement and evidence

Paths are relative to [core](../packages/core/src/) and [api](../packages/api/src/).
Tests exercise current behavior. Selective grants require the additional checks below.

1. **List and inventory.** Apply one eligibility rule to `list`, `withBrowseScope` and
   `activeIntegrations` in core `services/integrations/ProjectIntegrationsStore.ts`, including
   reconciliation's org-name check. Filter per project after shared reads, before pagination
   and aggregation in `IntegrationInventoryService.ts`. See `ProjectIntegrationsStore.test.ts`
   and API `routes/integrationInventory.test.ts`.
2. **Search.** Exclude ungranted entries from core `search/IntegrationSource.ts` discovery.
   Refresh affected indexes and validate fingerprints at ranking and return before exposing
   hits. API `integrations/discovery.ts` rechecks live table searches even after timeouts.
   See `search/IntegrationSource.test.ts` and `integrations/discovery.test.ts`.
3. **Browse and probes.** Check IDs before credential exchange, cache access, preview, SQL,
   downloads and upload continuation in API `routes/integrationBrowse.ts` and
   `integrations/browse.ts`. Include completed receipts, which can skip connection resolution.
   In `routes/integrations.test.ts`, a stored Postgres probe through a project returns 404 for
   an org ID before decryption or provider calls. For object storage drafts, `objectTestContext`
   in `routes/integrations.ts` can exchange federated credentials before the store rejects that ID.
   See `integrations/objectBrowseContext.ts` and `routes/integrations.browse.test.ts`.
4. **Chat and MCP.** API `chat/tools.ts` asks for consent before `mcp/integrations.ts` resolves
   a name. An override can redirect an approved query even if both connections are authorized.
   Resolve before prompting and bind consent to the project, connection ID and revision.
   Reject changes or request fresh consent. Recheck eligibility for names and direct IDs
   before dispatch and release. See `chat/tools.test.ts` and `mcp/dataTools.test.ts`.
5. **Launch.** API `routes/sessions.ts` and `sandboxEnv.ts` use core `resolveForSession`.
   Check grants before rendering and handoff, including reuse that skips rendering.
   See core `services/runtime/sessionAuthz.ts`, `services/jobs/access.ts`, API `jobs/operations.ts`,
   `routes/jobs.test.ts`, `routes/sessions.integrations.test.ts` and `sandboxEnv.test.ts`.

## Boundary cases

**Project recreation.** [ProjectService](../packages/core/src/services/content/ProjectService.ts)
accepts host-selected IDs. [Inventory tests](../packages/api/src/routes/integrationInventory.test.ts)
show that a new same-name project inherits the default without the old override. A token scoped to
the old ID gets 404. After purge and ID reuse, the same scope matches again once membership is
granted. The [federated subject](../packages/core/src/services/identity/federation.ts) is the
project ID. [Shared credentials](../packages/api/src/sandboxEnv.ts) are cached by project ID
and workload kind within a federation configuration. Before ID reuse, retire or rebind the
upstream identity and invalidate cached credentials. Hub connection revocation cannot withdraw
independent cloud IAM permissions.

**Notebook moves.** [Move authorization](../packages/api/src/routes/notebookMoves.ts) requires
`project.read` and `notebook.manage` in both projects with notebook labels applied.
[Replay tests](../packages/api/src/routes/notebookMoves.test.ts) cover lost destination access.
Transfer no grants. Reject work during the [move fence](./notebook_moves.md). Use the source on
cancellation and the destination after publication for sessions, apps, previews and jobs.
[JobsService](../packages/core/src/services/jobs/JobsService.ts) preserves schedules and authors.
[JobScheduler](../packages/core/src/services/jobs/JobScheduler.ts) checks resource lifecycle
without checking author membership. `sandboxEnv.ts` attributes scheduled runs to that author
while resolving destination credentials. Move approval alone must not restart the schedule.
Review newly exposed defaults and retained material. The [launch test](../packages/api/src/routes/sessions.integrations.test.ts)
shows a source override giving way to the destination's inherited Postgres connection while a CSV
survives. [Move tests](../packages/core/src/services/content/NotebookMoveService.test.ts) cover
retained run HTML and logs, active workload rejection, snapshot cleanup and search refresh.

**In-flight requests.** [MCP table search](../packages/api/src/mcp/dataTools.test.ts) discards
hits if an override appears during a provider read. The stale ID fails without another provider
call. A fresh name lookup selects the local connection. A namespace read exposed a second risk
during testing. A late page reached the caller and resurfaced after override removal, even though
reads were denied while shadowed. Require [catalog reads](../packages/api/src/integrations/browse.ts)
to recheck each caller before release and discard late cache fills across any eligibility change,
including removal and re-addition with an unchanged org version.

## Credentials and revocation

Prefer project workload identity. Keep decryption in org scope and resolve federation for the
target project and operation. Fail closed if unavailable. Never substitute server identity,
another project or personal credentials. An org probe cannot prove project federation works.
Share credentials only when owners accept common privileges, limited attribution and rotation
for everyone after disclosure.
Use separate credentials for independent upstream revocation.

On revocation, deny new access at the authoritative read. Preserve ordinary action denials and
idempotent deletes. For otherwise authorized lookups, treat excluded names and IDs as missing
(404 or equivalent tool error). Never disclose the audience or redirect stale IDs. Reauthorize
before dispatch and release. Cancel streams where possible. Delivered bytes and dispatched
side effects cannot be recalled.

Advance the grant revision on every change. Bind caches, cursors, uploads and workload pins to
project creation, connection ID and version, grant revision, override state and caller identity.
Reauthorize cache hits. Invalidate across replicas and clients on grant, override, credential or
role changes. TTLs and index cleanup cannot enforce revocation.

[Running workloads](../docs/integrations.md#changes-and-removal) can retain credentials.
Block attachment, proxy access, refresh and pool reuse. Drain sessions and apps, stop runs and
revoke or rotate upstream credentials. Access can persist until termination or expiry.
Use session pins only for audit and hide revoked pins in project responses. Keep grants and
secrets out of catalog and search snapshots. Start clean if filesystem snapshot provenance is
stale or uncertain. [Restore tests](../packages/core/src/services/runtime/SandboxProvisioner.test.ts)
cannot guarantee erasure from snapshots, outputs, exports, logs, Chat history or independent copies.

## Rollout gates

- [ ] Security, data owners and runtime maintainers sign off on the matrix by kind, credential
      mode and workload audience. Record rotation owners and exceptions.
- [ ] Exercise every role and scoped token across included and excluded projects. Check IDs,
      names and hidden counts. Require zero upstream calls on initial denial, including no credential
      exchange for object storage drafts with an inherited ID.
- [ ] Change a name binding or revision during Chat consent. Verify no dispatch to the new target.
- [ ] Reuse a project ID and verify the replacement cannot use old credentials or IAM bindings.
- [ ] Race overrides and grant removal/re-addition against warm caches and simultaneous reads
      on multiple replicas. Verify neither pending responses nor later reads expose stale data.
- [ ] Test move, cancellation and replay with a nonmember author. Verify no scheduled execution
      before destination approval. Review destination credentials and retained outputs.
- [ ] Measure drain and credential expiry for jobs, pools, snapshots and active sessions.
      Verify legacy defaults and independent copies remain unchanged.
- [ ] Require all readers to enforce selective records before enabling writes and during rollback.
      Rehearse emergency disable and audit reconciliation. Partial inventory cannot certify coverage.
