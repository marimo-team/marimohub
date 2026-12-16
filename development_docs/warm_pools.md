# Warm pools

Warm pools keep booted, unassigned sandboxes ready for editor and app sessions. Capacity is deployment-wide, per compute profile and image, and opt-in.
Notebook files, credentials, and kernels load after assignment.

## Ownership and lifecycle

`WarmPoolStore` alone writes `_system/warm-pools/{backend}.json` through bucket CAS.
`WarmPoolService` manages `creating`, `ready`, `claimed`, and `retiring` members.

1. Maintenance persists creation reservations before provider calls. Creating and ready members count toward the target.
2. A sandbox becomes ready after `ready()` and a bounded command probe succeed.
   Between the probe and readiness, fill pre-installs the notebook bridge with `--install-only`.
   A failed pre-install keeps the member, and the kernel launcher retries installation.
   See [Installation and sandbox images](../packages/notebook-bridge/README.md#installation-and-sandbox-images).
3. Reservation records the destination and changes the operation token. Reconnect and a bounded probe overlap session publication and admission.
4. Handoff rereads the session to reject a concurrent stop, failure, or sandbox replacement. Its CAS checks the claim token and deadline while URL preparation runs. Workspace writes and credential injection wait for handoff.
5. Session teardown owns assigned sandboxes. Failed cleanup retains ownership for retry.
   A cap or editor-admission rejection can return an untouched claim before workspace writes start.
   The session CAS must relinquish ownership before the pool makes that sandbox available again.
   A concurrent stop or expired claim prevents this return.
   Maintenance leaves a relinquished, unassigned claim to its releaser until the claim expires. Then it destroys the sandbox.

Provisioning reuses the successful claim probe and still waits for the kernel port.
If the probe fails or the claim expires, the route retires the claim before assigning a fresh sandbox ID and repeating URL preparation.
The pool retains the original ID until cleanup succeeds.

Maintenance runs every five seconds under its own lease. Capacity gauges update each sweep; each service instance logs capacity at most once per minute.
The maintenance owner rotates refill slots across eligible profile and image pairs.
The shared record limits outstanding creation reservations to two across sweeps.
Maintenance checks up to four assigned sessions concurrently and removes reclaimed claims in one conditional write.
Failed reads preserve ownership for the next sweep.
A healthy idle sweep reads the pool once and performs no writes. Health checks run every five minutes.
Health-check retirement follows the rules in [Readiness budgets](../docs/warm-pools.md#readiness-budgets).
Adapters use `NotFoundError` for missing, terminal or foreign sandboxes. Paused and booting sandboxes remain retryable.
Other reconnect and command transport errors, including timeouts, count as transient, and [`health_failures`](./bucket_spec.md#warm-pool-records) counts them.
The retry delay is in memory, so the stored count bounds retries across maintenance processes.
Each assignment still requires a fresh probe.
Healthy idle members rotate after at most six hours, sooner for limited provider lifetimes. Health checks do not extend this limit.
The idle policy preserves existing pool keys. Maintenance extends legacy 30-minute idle deadlines from the original creation time, subject to provider limits.
Only compatible, retained `ready` members receive the extension. Claimed members keep their deadlines.
Disabling pooling drains unassigned members. Unreadable ownership blocks orphan deletion.

## Provider boundary

`SandboxProvider.warmPool` declares the lifetime limit and additional creation inputs. `connectExisting()` must never create a replacement.
Configuration fingerprints include the image, profile, provider inputs, and deployment configuration.
CoreWeave and Kubernetes are the initial built-ins. Shared lifecycle code has no backend allowlist. See the [provider contract](./ports.md#warm-pool-support).

Jobs, diagnostics, home mounts, and snapshot restores bypass pooling. Empty or unhealthy pools fall back to cold creation.
For [app pools](./app_pools.md), `bindWarmSandbox()` changes the unstarted reservation under its existing operation token.

## Reconnect references

`SandboxInstance.reconnectReference` is an optional, credential-free provider locator.
Core treats it as an opaque string of 1–4096 UTF-16 code units.
After readiness and a successful command probe, `WarmPoolService` stores it on the `ready` member through CAS.
Health checks backfill it for members without one.
References come only from the stored member, never from a session request.
They are server-owned mappings, not authorization tokens.

Claims and health checks pass the stored reference to `connectExisting(id, { reconnectReference })`.
That call resolves exactly the referenced sandbox or fails. It never discovers or creates a sandbox.
A failed claim retires the member. Health checks follow the [retirement rules](../docs/warm-pools.md#readiness-budgets). Maintenance replenishes the pool.
Members without a reference use the adapter's discovery path.

Reference handling:

- The reference does not change the configuration fingerprint.
- A reference that resolves to a missing, mismatched, or terminated sandbox throws `NotFoundError`, and the member retires on that check.
- An unsupported or malformed reference kind is a configuration error, not proof that the sandbox is gone. Each affected member follows the transient-failure rule and retires after two consecutive failed health checks. The result is one wave of cold starts within two health-check intervals, with no leaked sandboxes.
- Adapters must accept stored reference kinds to avoid unnecessary pool replacement.

After a successful probe, the service drains adapter diagnostics to exclude them from provisioning telemetry.
`warm_pool.claim_ms` measures reservation time.
The CoreWeave reference format is in its [adapter README](../packages/compute-coreweave/README.md#reconnect-references).

## Code

- [Store](../packages/core/src/services/runtime/WarmPoolStore.ts) and [service](../packages/core/src/services/runtime/WarmPoolService.ts): durable ownership and lifecycle. Tests are colocated.
- [Configuration](../packages/config/src/warmPool.ts): eligibility, lifetime allowance, and fingerprints.
- [Session routes](../packages/api/src/routes/sessions.ts): allocation and handoff. [Server maintenance](../apps/server/src/cron.ts): replenishment.

[Operator configuration](../docs/warm-pools.md)
