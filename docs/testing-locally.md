---
description: Clone and run the full marimohub development stack locally, then verify its API and web app.
---

# Testing locally

Run marimohub on your machine with no external services. This is the fastest way
to evaluate the app and test changes before wiring real storage, compute, and
auth providers.

For container-based evaluation, use the [Docker Compose
example](https://github.com/marimo-team/marimohub/tree/main/examples/docker-compose/local-compute).
It uses persistent filesystem storage, kernels inside the hub container, and dev
authentication. The development stack below defaults to memory storage.

## Prerequisites

- Node >= 24.11
- pnpm 10.34.5
- `uv` and Python, required only when you start local kernels

Check the installed versions:

```bash
node --version
pnpm --version
uv --version
python3 --version
```

## Run the dev stack

Clone the repository if you do not already have a checkout, then run from its
root:

```bash
git clone https://github.com/marimo-team/marimohub.git
cd marimohub
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` watches the TypeScript server and runs it with the Vite web server in
parallel. It skips the production server build. The development entrypoint sets:

```bash
MARIMOHUB_STORAGE_BACKEND=memory
MARIMOHUB_ALLOW_EPHEMERAL_STORAGE=true
MARIMOHUB_PERSIST_WORKSPACE=workspace
MARIMOHUB_COMPUTE_BACKEND=local
MARIMOHUB_AUTH_BACKEND=dev
MARIMOHUB_SUPER_ADMINS=user@localhost
MARIMOHUB_INTEGRATIONS=on
MARIMOHUB_INTEGRATIONS_PROBE=private
MARIMOHUB_DATA_BROWSER=full
MARIMOHUB_DATA_PREVIEW_IMAGE=ghcr.io/marimo-team/marimo-sandbox:latest
```

Local development generates an encryption key for inline secrets. With
`MARIMOHUB_DEV_PERSIST=true`, it saves the key in `.context/dev-secrets-kek`.
To supply your own key, set either `MARIMOHUB_SECRETS_KEK` or `MARIMOHUB_SECRETS_KEK_FILE`.
Keep the same key across restarts to decrypt stored secrets.

Startup is ready when the `server` process is listening on port `3000` and the
`web` process prints a Vite local URL on port `5175`. The server owns the API;
the web dev server proxies `/api` requests to it.

The development API binds to `127.0.0.1` because development authentication
grants every request a fixed super-admin identity. Set `DEV_HOST` only when you
intend to expose that identity to other clients; a non-loopback value prints a
warning. For example, `DEV_HOST=0.0.0.0 pnpm dev` accepts connections on every
interface.

`PORT` overrides the API port and `WEB_PORT` overrides the Vite port. For
parallel worktrees, set `DEV_PORT_BASE`; the API uses that port and the web app
uses the next port. Explicit `PORT` and `WEB_PORT` values take precedence:

```bash
DEV_PORT_BASE=4100 pnpm dev
```

## What the local backends mean

| Part    | Local backend           | Production swap                                                         |
| ------- | ----------------------- | ----------------------------------------------------------------------- |
| Storage | `memory`, volatile      | CAIOS, S3, GCS, Azure, or R2 -> [Storage](./storage.md)                 |
| Compute | `local`, host process   | CoreWeave, Modal, Kubernetes, Docker, Podman -> [Compute](./compute.md) |
| Auth    | `dev`, fixed local user | OIDC, trusted SSO proxy, or Cloudflare Access -> [Auth](./auth.md)      |

By default, state is held in memory and disappears on restart. The stack starts
kernels on your machine, signs every request in as a fixed super admin, enables
integrations and the full data browser (metadata, file previews, and DuckDB-Wasm
SQL), and seeds a welcome notebook plus an org-wide `local-development`
environment. Browsing real data requires a live service; start one with
`pnpm dev:services` below. None of this changes deployed defaults.

To keep projects and notebooks across restarts, opt into filesystem storage:

```bash
MARIMOHUB_DEV_PERSIST=true pnpm dev
```

This stores local state in `.context/dev-storage`, which is ignored by Git. Stop
the dev stack before clearing it:

```bash
pnpm dev:reset
```

## Local data services

Data features need something to browse. With Docker installed, start a local
S3-compatible object store and an Iceberg REST catalog:

```bash
pnpm dev:services
```

This runs `scripts/dev-services/compose.yaml`:

- MinIO on `http://localhost:19000`, with a web console on
  `http://localhost:19001` (log in with `minioadmin` / `minioadmin`).
- An Apache Iceberg REST catalog on `http://localhost:18181`, storing table data
  in the MinIO `warehouse` bucket.

Seed containers create a `dev-data` bucket with sample files and an empty
`demo.events` Iceberg table. When these endpoints respond at startup, `pnpm dev`
seeds two org integrations: `local-minio` (S3) and `local-iceberg`
(Iceberg REST). Start the services before the dev stack, or restart `pnpm dev`
after they are up. Set `MARIMOHUB_DEV_SERVICES=off` to skip the probe.

Stop the services with `pnpm dev:services:down`. Object data survives restarts
in a named Docker volume; remove it with
`docker compose -f scripts/dev-services/compose.yaml down -v`.

## Run the server manually

The root `pnpm dev` script loads `apps/server/.env` when that file exists. Copy
the example when you want persistent local overrides:

```bash
cp apps/server/.env.example apps/server/.env
```

The development entrypoint overrides storage, compute, auth, access, and feature
values. The file can set other values such as `MARIMOHUB_DEV_PERSIST=true`.
Set port overrides on the root command so the server and web proxy receive the
same values.

## Validate the local run

In another terminal, check the unauthenticated health endpoint:

```bash
curl --fail --silent http://localhost:3000/api/health
```

The expected response is `{"status":"ok"}`. Then:

1. Open `http://localhost:5175`.
2. Open the seeded welcome notebook, or create a project and notebook.
3. Start a kernel. If `uv` and Python are unavailable, stop after step 2.
4. Stop and restart `pnpm dev`.

Projects disappear after restart when you use the default memory storage. That
is expected. Set `MARIMOHUB_DEV_PERSIST=true` for durable local state. Use a
production storage configuration in a deployed environment.

## Test browser compute locally

To try [browser compute](./browser-runtime.md) without wildcard DNS or TLS,
install `uv` and run the following from the repository root after installing
the workspace dependencies.

```bash
pnpm wasm:build
pnpm wasm:serve
```

Leave the static server running. In another terminal, start or restart the
development stack with the runtime URL set.

```bash
MARIMOHUB_BROWSER_RUNTIME_URL=http://127.0.0.1:8771/ pnpm dev
```

Open the hub at `http://localhost:5175` and [verify a save](./browser-runtime.md#verify-a-save).
Use different hostnames for the hub and the runtime because cookies can span
ports on the same host. A fixed loopback runtime works only with a loopback hub.
If you set `WASM_PORT` for the static server, update the runtime URL to match.

## MCP kernel integration tests

These tests use a real marimo server to check headless startup, failure recovery,
and state preservation after browser attachment.

From the repository root:

```bash
uv venv .context/marimo-test
uv pip install --python .context/marimo-test/bin/python "marimo==$(node scripts/marimo-version.mjs)"
MARIMO_INTEGRATION_PYTHON="$PWD/.context/marimo-test/bin/python" \
  pnpm --filter @marimo-hub/core test src/services/runtime/kernelBootstrap.integration.test.ts
```

For another runtime, replace the marimo version. Without `MARIMO_INTEGRATION_PYTHON`,
the normal test suite skips these tests.

The same interpreter runs the editor page capture tests for
[instant notebook preview](https://github.com/marimo-team/marimohub/blob/main/development_docs/instant-notebook-preview.md):

```bash
MARIMO_INTEGRATION_PYTHON="$PWD/.context/marimo-test/bin/python" \
  pnpm --filter @marimo-hub/core test src/services/runtime/editorPage.integration.test.ts
```

## Live job run integration tests

These tests run and follow notebooks with the live job runner. They need a marimo
release that serves the host protocol:

```bash
MARIMO_HOST_INTEGRATION_PYTHON="/path/to/python-with-host-protocol-marimo" \
  pnpm --filter @marimo-hub/core test src/services/jobs/liveRunner.integration.test.ts
```

For the export fallback, point `MARIMO_LEGACY_INTEGRATION_PYTHON` at an interpreter
with a pre-host-protocol marimo release. The default test run skips this suite.

## Thumbnail and app security tests

The thumbnail tests use Chromium to render saved HTML and check that HTTP, WebSocket, and WebRTC requests cannot reach external listeners.
Use the Python environment from the kernel integration tests:

```bash
uv pip install --python .context/marimo-test/bin/python 'playwright==1.58.0'
.context/marimo-test/bin/python -m playwright install --with-deps chromium
MARIMOHUB_THUMBNAIL_TEST_PYTHON="$PWD/.context/marimo-test/bin/python" \
  pnpm --filter @marimo-hub/core test src/services/runtime/thumbnailProgram.live.test.ts
```

Without `MARIMOHUB_THUMBNAIL_TEST_PYTHON`, the normal test suite skips these tests.
CI runs both kernel and thumbnail integration tests with pinned dependencies.

Run `uv run scripts/test-app-source.py` to check that app clients cannot retrieve notebook source.
See [App source protection](./apps.md#verification) for the covered surfaces.

## Next

When you are ready to deploy, go to [Getting started](./getting-started.md) to
choose production backends and generate configuration.
