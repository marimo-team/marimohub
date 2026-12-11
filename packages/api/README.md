# @marimo-hub/api

The HTTP API: Hono routes with OpenAPI 3.1 schemas (`@hono/zod-openapi`) over the core services. Responses use the `{ success, data | error }` envelope.

Part of [marimohub](../../README.md). See [docs/api.md](../../docs/api.md) for the API reference.

## Host-selected identities

After authorizing creation, the hub calls the host’s `ApiDeps.creationIds.project(actor)`
or `ApiDeps.creationIds.notebook(request)` hook, if configured. Return `undefined` for
a hub-generated ID. For retries with the same idempotency key, return the same ID.

Never reassign a project ID, even after a hard purge. Credentials scoped to that ID
can still grant access to a new project.

## Embedded notebook sessions

Call `launchNotebookSession` with the authenticated principal and resolved API dependencies.
For a shared principal, pass `initiatorId` to record who requested a new session.
A reused session keeps its original initiator.

The call resolves after admission and exposure preparation. A reused session can still be
starting. Track the returned `completion` promise immediately so you can handle provisioning
errors even after the client disconnects. Treat `kernel_auth_token` as a credential.
A Node host can await pending completions in its [shutdown callback](../../apps/server/README.md).

A custom sandbox proxy can pass the authorized forward decision, request, and upstream response
to `observeRuntimeSave`. Await it before returning the response so the hub can record save intent.
It recognizes successful POST requests to the native editor save routes, including under a base
path. Artifact capture runs separately. Use `isRuntimeSaveRequest` if the proxy also needs to
identify those requests before it forwards them.
