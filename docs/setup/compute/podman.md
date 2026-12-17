<!-- Setup snippet — included by docs/compute.md and rendered in the deployment wizard. -->

1. Install the `podman` CLI on the server and configure it for the user running
   marimohub. Local rootless Podman and remote connections are both supported;
   confirm access with `podman info`.
2. Pull or publish a sandbox image containing marimo, uv, and Python.
3. Set the environment:

```bash
MARIMOHUB_COMPUTE_BACKEND=podman
MARIMOHUB_COMPUTE_IMAGE=ghcr.io/orgname/marimo-sandbox:latest
MARIMOHUB_COMPUTE_PODMAN_HOST=localhost         # hostname used in the kernel URL
MARIMOHUB_COMPUTE_PODMAN_BIND_HOST=127.0.0.1    # keep kernel ports on loopback
# MARIMOHUB_COMPUTE_PODMAN_NETWORK=marimohub      # optional network to attach kernels to
```

If hubs share a Podman container store, set a distinct, stable `MARIMOHUB_COMPUTE_PODMAN_OWNER_TAG`
on every hub. An untagged hub discovers and cleans up every hub's sandboxes.
See [Multiple hubs on one host](/deploying/single-instance#multiple-hubs-on-one-host)
for examples and migration steps.

For remote browsers, use [proxy exposure](/security#proxy-forwarded-through-the-app).
Keep the loopback binding when the hub runs on the host. For a containerized hub,
see [routing over a shared network](/compute#routing-over-a-shared-network).

::: danger Direct kernel exposure
[Native kernel authentication](/security#native-kernel-authentication) is off by default.
For direct access on a trusted, isolated network,
set `MARIMOHUB_COMPUTE_PODMAN_BIND_HOST=0.0.0.0` **and** set
`MARIMOHUB_COMPUTE_PODMAN_HOST` to the server hostname browsers can reach.
Never expose those ports to the public internet.
:::

The published marimohub server image does not bundle Podman. If the server runs
inside a container, provide a Podman remote client and mount/configure the
appropriate Podman service socket yourself.

::: warning Single host only
Podman creates one container per kernel but does not add cross-host scheduling.
Use `kubernetes` when kernels need cluster scheduling.
:::
