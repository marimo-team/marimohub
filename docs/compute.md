---
description: Select a built-in or external sandbox backend for marimohub notebook kernels.
---

# Compute

The compute backend creates on-demand sandboxes for notebook kernels.
You can also enable [browser compute](./browser-runtime.md) to let editors
run Python on their own devices without changing the sandbox backend.

See [Editor sessions](./editor-sessions.md) to choose shared or exclusive access
to persistent editor sandboxes.

See [Session surfaces](./surfaces.md) to attach VS Code or OpenCode to the
existing edit sandbox.

Selector: `MARIMOHUB_COMPUTE_BACKEND`. Full variables:
[Configuration -> Compute](./configuration.md#compute).

## Choose a backend

| Backend    | Selector     | Use for                                     |
| ---------- | ------------ | ------------------------------------------- |
| CoreWeave  | `coreweave`  | Production on CoreWeave Sandboxes           |
| W&B        | `wandb`      | CoreWeave Sandboxes via your W&B account    |
| Modal      | `modal`      | Production serverless sandboxes             |
| E2B        | `e2b`        | Managed code sandboxes                      |
| Fargate    | `fargate`    | Private on-demand tasks in your AWS account |
| Kubernetes | `kubernetes` | Pods in your own cluster                    |
| boxd       | `boxd`       | One isolated machine per session            |
| Docker     | `docker`     | Single-host container per kernel            |
| Podman     | `podman`     | Rootless or remote container per kernel     |
| Local      | `local`      | Local development with `uv run marimo edit` |
| Cloudflare | `cloudflare` | Workers entrypoint with Containers binding  |
| None       | `none`       | Disable server-side notebook kernels        |
| External   | `library`    | Operator-provided Node adapter              |

## Shared settings

Set `MARIMOHUB_COMPUTE_ASSET_URL` to reuse frontend assets across sessions.
See [Shared marimo assets](./marimo-assets.md) for the values, staging, and checks.

Most production backends need a sandbox image and a public hostname for kernel
traffic:

```bash
MARIMOHUB_COMPUTE_IMAGE=ghcr.io/orgname/marimo-sandbox:latest
MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME=sandboxes.example.net
```

`MARIMOHUB_COMPUTE_IMAGE` is the per-kernel container you bring. It also accepts
a comma-separated list of images — the first is the default, and the rest are
selectable per notebook (for `e2b`, `MARIMOHUB_COMPUTE_E2B_TEMPLATE` takes a
list of template ids the same way, and for `boxd`, `MARIMOHUB_COMPUTE_BOXD_SNAPSHOT`
takes a list of snapshot names). See [Sandbox image](./sandbox-image.md) for
the contract, a pre-warmed example, and how multiple images behave.

The Fargate task definition sets the image. The backend rejects
`MARIMOHUB_COMPUTE_IMAGE` and supports proxy exposure only.

The hub reaps idle sessions after `MARIMOHUB_SESSION_IDLE_TIMEOUT_SECONDS`.
`MARIMOHUB_SESSION_APP_IDLE_TIMEOUT_SECONDS` can override this value for **Run as
app** sessions. The hub saves persistent edit sessions before it stops their
sandboxes. Modal uses 1.5 times the effective timeout as a provider fallback.

`MARIMOHUB_SANDBOX_EXPOSURE` controls how kernels reach the browser:

- `subdomain` (default): kernels are served from an isolated kernel domain.
- `proxy`: kernel traffic is forwarded through the app origin.

See [Security -> Kernel exposure](./security.md#kernel-exposure) for the trust
model.

OpenCode supports only `subdomain` exposure. Configuration fails when OpenCode
and `proxy` mode are both enabled.

## Compute profiles

Operators can define named CPU, memory, and GPU profiles in an ordered list:

```bash
MARIMOHUB_COMPUTE_PROFILES="small:cpu=1;mem=2Gi,gpu-large:cpu=8;mem=32Gi;gpu=A100"
# Optional: let editors choose a profile per notebook.
MARIMOHUB_COMPUTE_PROFILE_OVERRIDE="editors"
```

- The first profile is the editing default. Define a separate ordered app list
  when apps need different resources:

  ```bash
  MARIMOHUB_COMPUTE_PROFILES="editing:cpu=2;mem=4Gi"
  MARIMOHUB_COMPUTE_APP_PROFILES="app:cpu=1;mem=2Gi"
  ```

  The first app profile is the app default, even when notebook overrides are
  disabled. If the app list is unset or empty, apps share the editing list and
  use the editing default. With that shared list and
  `MARIMOHUB_COMPUTE_PROFILE_OVERRIDE=editors`, apps instead inherit the notebook's `compute_profile` unless
  `app_compute_profile` is set. With overrides disabled, both stored notebook
  selections are ignored.
  Names are scoped to each list, so the same name can specify different resources.
  Kubernetes profiles set both requests and limits; include their full requests
  in capacity and namespace quota planning.

- Use `<type>[:<count>]` for GPU values. Examples include `A100`, `T4:2`, and
  `A100-80GB:4`. The maximum count is 8. CoreWeave and Modal apply GPU requests at sandbox creation.
  On CoreWeave, `ANY:2` requests two GPUs of any available type.
- Profile names are stable identifiers. Renaming is remove-and-add; CPU, memory,
  and GPU values under an existing name can be changed freely.
- Changes apply on the next session start. Running kernels keep their current
  resources. The session details show both the running and selected profile
  until the restart.
- With `MARIMOHUB_COMPUTE_PROFILE_OVERRIDE=editors`, editors can choose separate
  editing and app profiles in **Change Compute**. The notebook create and update
  APIs keep `compute_profile` for editing and add `app_compute_profile` for apps.
  A removed choice falls back to the first profile in the corresponding list.
  Setting a field to `null` clears its override; omitting it in an update preserves
  its current value. With a separate app list, an unset app override uses the app
  default regardless of the editing selection.
  A viewer's ephemeral edit kernel always uses the editing default. Shared apps
  use the notebook's app selection regardless of who starts them.
  Sending `default` clears an override. For `app_compute_profile` with a shared
  list, clearing means the app inherits the editing selection.
  Set app profiles through the notebook API or **Change Compute**; MCP
  `create_notebook` and notebook import set only the editing profile.
- Notebook previews retain their preview-specific profile policy, and scheduled
  jobs continue to use the legacy notebook profile and deployment default.
- A failed non-default personal edit session can be retried once on Default
  without changing the notebook's stored choice. Shared apps always use the
  notebook's selected profile.
- A filesystem snapshot restores with the resources it was captured on. The
  session details identify snapshot-backed compute until a fresh sandbox is
  started.
- Docker, Podman, Kubernetes, Modal, CoreWeave, and W&B apply profiles. Fargate
  applies CPU and memory profiles and rejects GPU values before launch. E2B,
  boxd, Cloudflare, local, and none ignore profiles and hide the feature from the UI.
- An external library adapter applies CPU and memory profiles when it declares
  `capabilities.computeProfiles`, and GPU profiles when it declares
  `capabilities.gpuProfiles`. Otherwise it ignores profiles. See
  [external adapter libraries](https://github.com/marimo-team/marimohub/blob/main/development_docs/ports.md#external-adapter-libraries).

Docker and Podman enforce each container's limits but have no admission control.
Ensure the host can accommodate the expected concurrency; N concurrent
sandboxes at the largest profile can exceed the host's capacity.

## Configure it

### CoreWeave

<!--@include: ./setup/compute/coreweave.md-->

### W&B

<!--@include: ./setup/compute/wandb.md-->

### Modal

<!--@include: ./setup/compute/modal.md-->

### E2B

<!--@include: ./setup/compute/e2b.md-->

### AWS ECS Fargate

<!--@include: ./setup/compute/fargate.md-->

### Kubernetes

<!--@include: ./setup/compute/kubernetes.md-->

### boxd

<!--@include: ./setup/compute/boxd.md-->

### Docker

<!--@include: ./setup/compute/docker.md-->

### Podman

<!--@include: ./setup/compute/podman.md-->

### Local (dev)

<!--@include: ./setup/compute/local.md-->

### None

<!--@include: ./setup/compute/none.md-->

### External library

<!--@include: ./setup/compute/library.md-->

## Routing over a shared network

Docker and Podman publish sandbox ports on host loopback by default. If the hub
also runs in a container, it can instead reach kernels and secondary editors by
container name without publishing host ports.

::: warning Review shared network access first
Sandboxes may reach each other's kernels or bypass the hub's authentication
proxy. Apply the [shared network safeguards](/security#shared-container-networks)
before acknowledging this risk.
:::

Configure [proxy exposure](/security#proxy-forwarded-through-the-app) and attach
the hub to a [Docker bridge](https://docs.docker.com/engine/network/drivers/bridge/),
an [attachable Swarm overlay](https://docs.docker.com/engine/network/drivers/overlay/),
or a [Podman bridge with DNS enabled](https://docs.podman.io/en/latest/markdown/podman-network-create.1.html).
Swarm still runs standalone containers on the selected daemon.

Use the network's actual name, including any Compose prefix. For Podman, replace
`DOCKER` with `PODMAN` in the variable names.

```bash
MARIMOHUB_COMPUTE_DOCKER_NETWORK=marimohub-sandboxes
MARIMOHUB_COMPUTE_DOCKER_ROUTING=network
MARIMOHUB_COMPUTE_DOCKER_ACK_SHARED_NETWORK=true
MARIMOHUB_SANDBOX_AUTH=on
```

Setting `*_NETWORK` alone keeps `published` routing. Network routing ignores
`*_HOST` and `*_BIND_HOST`. Stop existing sessions before switching modes because
running containers retain their original port bindings.

## Validate it

After deploy:

1. Create or open a notebook.
2. Start a kernel session.
3. Confirm the notebook connects in the browser.
4. Stop the session.
5. Confirm the session disappears from active sessions after the configured
   timeout or cleanup pass.

## Production cautions

- Use an isolated sandbox hostname for `subdomain` mode.
- Set resource limits and idle timeouts before inviting real users.
- Use `none` only when users should browse notebooks without running kernels.
- Keep the sandbox image patched. It is part of the runtime security boundary.

## Troubleshooting

See [Troubleshooting -> Kernels won't start](./troubleshooting.md#kernels-wont-start)
and [Sandbox image](./sandbox-image.md).

## Warm sandbox pools

CoreWeave and Kubernetes support opt-in [warm sandbox pools](./warm-pools.md). Pools keep configured profile and image pairs ready for faster editor and app startup.

### Warm pool transport preconnection

With warm pools enabled, every Node server process prepares CoreWeave Direct
credentials and mTLS channels before session startup. This includes the
maintenance replica. Each process uses its own SDK client and cache.

Maintenance creates pool members, runs periodic health checks, and retires idle
members. API replicas claim, probe, and hand off members during session startup.
They also retire failed claims. Preconnection does not change pool ownership.
It does not run commands, write files, or replace the startup health check.

The loop polls every five seconds. Disabled pools, Gateway-only connections, and
unsupported adapters skip the loop. Set `MARIMOHUB_COMPUTE_WARM_POOL_PRECONNECT=false`
to disable preconnection.

Each pass selects members round-robin across profiles, with a global limit of
eight members. With more than eight eligible profiles, the loop rotates the
starting profile every 30 seconds. Only ready, unexpired members with saved
provider references are eligible. At most two member attempts run at the same
time, each with a five-second budget. Each completed attempt starts a 30-second
cooldown, including failures.

Preparation failures do not block API health. Shutdown cancels queued work and
waits for active attempts to settle.

A version-pinned patch adds `client.preconnect()` to SDK 1.1.0. If the method is
missing, the adapter logs one warning and skips preconnection. The method prepares
five permission scopes: exec, command streams, logs, file writes, and file reads.
Background preparation shares its five-second budget across all scopes, also in
`auto` mode. Foreground connection attempts in `auto` mode keep their one-second
budget.

Background preparation uses the same bounded caches as foreground requests. It
renews credentials within 60 seconds of expiry and keeps foreground fallback
cooldowns. A background renewal publishes a new credential only after its channel
is ready. A failed background renewal keeps the current credential and channel.

Speculative entries have a limit of 40 channels and cannot displace idle
foreground entries. A foreground request promotes a speculative entry to
foreground priority. In `auto` mode, `client.preconnect()` returns `false` for
capacity skips, Gateway mode, or unavailable Direct connections. In `direct` mode,
connection failures still reject.

Shared credential issuance keeps its five-second RPC limit. Cancellation stops the
background waiter. It does not cancel issuance that a foreground request can share.
Remove the patch when an upstream release provides equivalent behavior.

The `warm_pool_preconnect` log reports preparation counts. Per-member failure logs
include the error name. The `warm_pool.preconnect_ms` histogram records the
duration of each completed member attempt, including attempts that reuse SDK
caches. Members skipped during the 30-second cooldown produce no duration sample.
These measurements do not show which transport a later request uses.
