# Warm sandbox pools

CoreWeave, Kubernetes, and external adapters that support warm pools can keep idle sandboxes ready for editor and app sessions. Each sandbox passes a command check before assignment. Notebook files, credentials, dependencies, and kernels load afterward.

## Configuration

Warm pools are off by default. Set the same variables on API and maintenance replicas. This example keeps one `small` sandbox on `image-a:v1` and three on `image-b:v1`.

```sh
MARIMOHUB_COMPUTE_IMAGE=image-a:v1,image-b:v1
MARIMOHUB_COMPUTE_PROFILES=small:cpu=1
MARIMOHUB_COMPUTE_WARM_POOL_ENABLED=true
MARIMOHUB_COMPUTE_WARM_POOL_SIZES=small:1,small@image-b:v1:3
```

`MARIMOHUB_COMPUTE_WARM_POOL_PROFILES` selects the first profile from each editor and app list by default. Set it to `all` to select both lists in full. Profiles with the same name and resources share capacity. If their resources differ, each gets its own target for that image.

Each selected profile keeps one sandbox on the first offered image by default. Set `MARIMOHUB_COMPUTE_WARM_POOL_SIZE=0` to warm only the pairs listed in `MARIMOHUB_COMPUTE_WARM_POOL_SIZES`. Use `@image:count` for the unnamed profile when no editor profiles are configured. The final colon separates the count, so image references can include registry ports, tags, and digests.

When warming is enabled, startup rejects duplicate pairs, unselected profiles, unlisted images, and counts outside the nonnegative safe integer range.

Idle sandboxes consume compute. Enable maintenance on one replica (`MARIMOHUB_RUN_MAINTENANCE=true`) to replenish claimed sandboxes and drain excess idle capacity.

With Helm, set the variables under `config` and keep `maintenance.enabled: true`. See the [configuration reference](./configuration.md#compute) for all warm-pool settings and [Compute](./compute.md#warm-pool-transport-preconnection) for CoreWeave preconnection.

## Assignment and cleanup

After session reuse and capacity checks, editor and app launches (including MCP) can claim a sandbox with matching profile, resources, and image.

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

The command probe starts only after reconnect succeeds.

| Check         | Reconnect | Run `true` | Total budget |
| ------------- | --------- | ---------- | ------------ |
| Session claim | 2 s       | 2 s        | 4 s          |
| Maintenance   | 5 s       | 2 s        | 7 s          |

On a failed claim, the Hub records the member as retiring and waits up to 250 ms for provider cleanup before starting a cold replacement.
Maintenance retries unfinished cleanup against the original sandbox ID.
Admission, storage, cold boot and kernel port readiness take additional time. Creation has its own configured deadline.

Maintenance immediately retires a missing or terminal sandbox, or one where `true` exits unsuccessfully.
For other failures, including timeouts and paused or booting sandboxes, maintenance retries after five minutes.
A second consecutive failure retires the member. The pool persists the count across replicas.
Late results cannot revive a retired claim or retire a member claimed during a health check.

For readiness failures, `warm_pool_claim_failed` logs include `sandbox_id`, `elapsed_ms`, and `readiness_reason`.
The reasons are `reconnect_timeout`, `reconnect_failed`, `command_timeout`, `command_transport_failed`, and `command_failed`.
For provider failures, the log keeps allowlisted error fields from the original cause, such as `name`, `code`, and `status`.
It excludes provider messages, request bodies, and command output.
