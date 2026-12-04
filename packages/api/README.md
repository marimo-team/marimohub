# @marimo-hub/api

The HTTP API: Hono routes with OpenAPI 3.1 schemas (`@hono/zod-openapi`) over the core services. Responses use the `{ success, data | error }` envelope.

Part of [marimohub](../../README.md). See [docs/api.md](../../docs/api.md) for the API reference.

## Embedded notebook sessions

Call `launchNotebookSession` with the authenticated principal and resolved API dependencies.
The promise resolves after admission and exposure preparation. A reused session can still be
starting. Track the returned `completion` promise immediately to handle provisioning errors,
including after the client disconnects. Treat the optional `kernel_auth_token` as a credential.
A Node host can wait for outstanding completions in its [shutdown callback](../../apps/server/README.md).

A custom sandbox proxy can pass the authorized forward decision, request, and upstream response
to `observeRuntimeSave`. Await it before returning the response so the hub can record save intent.
It recognizes successful POST requests to the native editor save routes, including under a base
path. Artifact capture runs separately. Use `isRuntimeSaveRequest` if the proxy also needs to
identify those requests before it forwards them.
