# Warm sandbox pools

Warm pools reduce provider startup time for CoreWeave and Kubernetes editor and app sessions. They are disabled by default.

These are the initial built-in backends. External compute adapters can opt into the same provider contract.

A warm sandbox runs its configured image and passes a command check. Notebook files, credentials, dependencies, and kernels load after assignment. Warm pools do not eliminate notebook setup time.

## Configuration

Set the same warm-pool configuration on API and maintenance replicas. This example keeps one `small` sandbox with `image-a:v1` and three with `image-b:v1`. An editor or app can claim either when its requested profile, resources, and image match.

```sh
MARIMOHUB_COMPUTE_IMAGE=image-a:v1,image-b:v1
MARIMOHUB_COMPUTE_PROFILES=small:cpu=1
MARIMOHUB_COMPUTE_WARM_POOL_ENABLED=true
MARIMOHUB_COMPUTE_WARM_POOL_SIZES=small:1,small@image-b:v1:3
```

`MARIMOHUB_COMPUTE_WARM_POOL_PROFILES=default` selects the first editing and app profiles. Use `all` to select both lists in full. Matching names and resources share a pool. If resources differ, each variant gets the target for that name and image.

Each selected profile warms the first offered image at `MARIMOHUB_COMPUTE_WARM_POOL_SIZE` (default `1`). In `MARIMOHUB_COMPUTE_WARM_POOL_SIZES`, use `profile:count` to override that target or `profile@image:count` to set a target for a specific offered image. Other images start cold unless listed. With no editing profiles, use `@image:count` for the unnamed profile. Set the global size to zero to warm only explicitly targeted pairs.

The final colon separates the count from the image, so registry ports, tags, and digests are supported. When warming is enabled, duplicate profile/image pairs, unselected profiles, unlisted images, and invalid counts fail startup. Counts must be nonnegative integers.

Idle sandboxes consume compute. One maintenance replica (`MARIMOHUB_RUN_MAINTENANCE=true`) replenishes idle capacity as sessions claim it and drains excess capacity when targets shrink. Assigned sessions continue running.

With Helm, set the variables under `config` and keep `maintenance.enabled: true`. See the [configuration reference](./configuration.md#compute) for all warm-pool settings and [Compute](./compute.md#warm-pool-transport-preconnection) for CoreWeave preconnection.

## Assignment and cleanup

Editor and app sessions, including MCP launches, can claim warm sandboxes. Existing session reuse and capacity limits apply first.

Jobs, diagnostics, personal-home mounts, and snapshot restores use cold creation. An empty, unhealthy, or unavailable pool also uses cold creation.

Each claim has one owner. If cap or editor admission rejects a session before workspace writes, an untouched claim can return to the pool after the starting session relinquishes teardown ownership by CAS. Concurrent stop, assignment, or expiry prevents the return. Assigned sandboxes never return; session teardown destroys them.

Maintenance starts immediately and checks every five seconds. It creates at most two sandboxes concurrently and retries failed creation with increasing delays, capped at five minutes.

Healthy idle sandboxes remain available for up to six hours to reduce replacement churn. Health checks do not extend this limit.
Sandboxes retire earlier if their remaining provider lifetime cannot cover the session, startup, and teardown allowances.

CoreWeave requires a finite startup timeout. Its provider lifetime must exceed the session lifetime plus startup, ten minutes for teardown, and five minutes for creation.

Changing creation configuration replaces incompatible idle sandboxes. Use immutable image tags or digests; changing an image behind the same tag does not change the configuration fingerprint.

To disable pooling, set `MARIMOHUB_COMPUTE_WARM_POOL_ENABLED=false` on all replicas. Keep maintenance running until it drains unused sandboxes. Assigned sessions continue normally.

Disabled pools check for cleanup every five minutes, including after the pool becomes empty. This catches late creation results from draining replicas.

Before changing compute backends, namespaces, clusters, or provider accounts, disable pooling and drain the old pool. Cleanup needs its original configuration and credentials.

## Operations

Metrics include `warm_pool.ready`, `warm_pool.creating`, `warm_pool.hit`, `warm_pool.miss`, `warm_pool.bypass`, and `warm_pool.claim_ms`.

Creation, health, and cleanup failures produce structured `warm_pool_*` logs. Existing session startup logs include `warm_pool_hit` and phase timings.

The pool stores ownership under `_system/warm-pools/{backend}.json`. Preserve these records during upgrades. Corrupt ownership records block orphan deletion until the records are repaired.

With backend credentials exported, run the opt-in live smoke test separately for each backend:

```sh
MARIMOHUB_WARM_POOL_LIVE_TEST=true pnpm --filter @marimo-hub/config test warmPool.live --run
```

The test creates billable sandboxes, reconnects through another provider instance, checks replenishment, and destroys its sandboxes. It reports cold preparation and warm claim times.

### Readiness budgets

Warm claims and maintenance health checks run two deadlines in sequence:

1. Reconnect to the existing sandbox: five seconds.
2. Run `true` to check command execution: two seconds. This deadline starts after the reconnect succeeds.

A readiness check therefore takes at most seven seconds.
Initial sandbox creation uses the configured creation deadline, not the reconnect deadline.
A failed claim retires the member and falls back to a cold launch, so an unhealthy member delays session start by up to seven seconds.
A health check retires the member at once when the provider reports the sandbox missing or in a terminal state. A paused or still-booting sandbox counts as a transient failure.
A check also retires the member at once when `true` exits with a failure.
After any other reconnect or command failure, including a timeout, the check keeps the member and tries again five minutes later.
A second consecutive failure retires it. The pool record stores the count, so a new maintenance process continues it.
A late result cannot revive a retired claim. A stale health check cannot retire a member that a session claimed in the meantime.

For readiness failures, `warm_pool_claim_failed` logs include `sandbox_id`, `elapsed_ms`, and `readiness_reason`.
The reasons are `reconnect_timeout`, `reconnect_failed`, `command_timeout`, `command_transport_failed`, and `command_failed`.
For provider failures, the log keeps allowlisted error fields from the original cause, such as `name`, `code`, and `status`.
It excludes provider messages, request bodies, and command output.
