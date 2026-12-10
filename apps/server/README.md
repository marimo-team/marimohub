# @marimo-hub/server

The Node entrypoint: composes config, API, and web into a single server for Docker and Kubernetes deployments.

Part of [marimohub](../../README.md). See [docs/getting-started.md](../../docs/getting-started.md) for configuration.

Node hosts can import `startServerLifecycle` from `@marimo-hub/server/lifecycle`.
Pass its `createDeps(backgroundWork)` queue to Hub services and enable
`runMaintenance` on the maintenance replica. Call `drain(closeHost)` at shutdown.
`closeHost` must stop accepting requests and wait for pending provisioning.
Hub drains deferred writes before closing storage.
