---
description: Clone and run the full marimohub development stack locally, then verify its API and web app.
---

# Testing locally

Run the Hub with Node >= 24.11 and pnpm 10.34.5. Install `uv` and Python
only if you want local kernels. For a containerized Hub, see the
[Docker Compose example](https://github.com/marimo-team/marimohub/tree/main/examples/docker-compose/local-compute).

## Run the dev stack

Run these commands from the repository root.

```bash
pnpm install --frozen-lockfile
pnpm dev
```

Open `http://localhost:5175` and select **My Project**.
Vite proxies `/api` to the server at `127.0.0.1:3000`. Both watch for changes.

- **New Notebook → From template** offers a regional dashboard, a SQLite sales
  report, and a JSON Lines event explorer. Each includes its sample data.
- **Edit in browser** runs Python in the [hosted editor](#test-browser-compute-locally).
- In **Chat**, try “Explore this project” or “Create a notebook”. Scripted
  replies use real Hub tools and approvals without an API key. Type `/` to
  select a skill. The script follows the first selected skill by name.
- **Integrations** includes the `local-development` environment, custom report
  typography, and an editable `analytics-playbook` with two project skills.

## Local data services

For live previews and queries in **Data**, start Docker and run
`pnpm dev:services` before starting or restarting `pnpm dev`. The Hub adds
each connection that passes its startup check.

| Connection        | Service               | Try it                                                                                     |
| ----------------- | --------------------- | ------------------------------------------------------------------------------------------ |
| `sales-warehouse` | PostgreSQL on 15432   | Query `SELECT * FROM monthly_sales ORDER BY month` or ask Chat to “Compare monthly sales”. |
| `sample-files`    | MinIO on 19000        | Browse `samples/` for CSV, JSON Lines, and Parquet files.                                  |
| `product-events`  | Iceberg REST on 18181 | Open `demo.events` or ask Chat to “Inspect events”.                                        |

The local stack enables plaintext PostgreSQL connections. The
MinIO console at `http://localhost:19001` uses `minioadmin` for both fields.
Stop the containers with `pnpm dev:services:down`. MinIO data survives in a
named volume.

## Local settings

`pnpm dev` signs every request in as the super admin `user@localhost`.
Keep the default loopback binding unless you intend to expose that access
to other clients through `DEV_HOST`.

Set overrides in `apps/server/.env` or on the command line. Pass port overrides
on the command line so Vite and the API agree.

| Setting                      | Effect                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| `DEV_PORT_BASE=4100`         | Run the API on 4100 and Vite on 4101. Explicit `PORT` and `WEB_PORT` take precedence.                |
| `MARIMOHUB_DEV_PERSIST=true` | Keep state in `.context/dev-storage` across restarts. The default in-memory store resets on restart. |
| `MARIMOHUB_DEV_SERVICES=off` | Skip local data service checks.                                                                      |
| `MARIMOHUB_AI_BACKEND`       | Use a configured AI backend, or set `none` to disable scripted chat.                                 |
| `MARIMOHUB_SKILLS_DIR`       | Replace the three built-in skills from `scripts/dev-services/skills`.                                |

Persistent storage uses an encryption key in `.context/dev-secrets-kek` unless
you supply `MARIMOHUB_SECRETS_KEK` or `MARIMOHUB_SECRETS_KEK_FILE`. Keep the
same key to read stored secrets. To clear local state, stop the Hub and run
`pnpm dev:reset`.

## Validate the local run

```bash
curl --fail --silent http://localhost:3000/api/health
```

Expect `{"status":"ok"}`. Open the welcome notebook and run it in the browser
or start a local kernel.

## Test browser compute locally

By default, [browser compute](./browser-runtime.md) loads the hosted editor
from `https://{id}.wasm.marimo.app/` with a fresh origin per launch.
Set `MARIMOHUB_BROWSER_RUNTIME_URL=` to disable it. To test your own
editor build, run these commands with `uv` installed.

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

Use a marimo release that emits `analysis` events. To include export fallback,
set `MARIMO_LEGACY_INTEGRATION_PYTHON` to an interpreter without the host protocol.

```bash
uv venv --python 3.12 .context/tmp/host-0261
uv pip install --python .context/tmp/host-0261/bin/python marimo==0.26.1
export MARIMO_HOST_INTEGRATION_PYTHON="$PWD/.context/tmp/host-0261/bin/python"
pnpm --filter @marimo-hub/core test run src/services/jobs/liveRunner.integration.test.ts
```

The suite runs a synthetic notebook without a viewer, stores its private
`__marimo__/.job_events.ndjson` and `__marimo__/.job_snapshot.ndjson` files,
then removes the workdir. The offline reader compares execution order, failures
and surviving outputs with the final snapshot. Keep both files out of logs
and shared fixtures. See [capture limits and retention](https://github.com/marimo-team/marimohub/blob/main/development_docs/bucket_spec.md#private-live-run-captures).

To measure recording overhead, run the benchmark separately on an idle machine.
It alternates recording on and off for ten pairs after one warmup pair.
It prints runner wall times in seconds and file sizes in bytes.

```bash
MARIMO_CAPTURE_BENCH=1 pnpm --filter @marimo-hub/core exec vp test run \
  src/services/jobs/liveRunner.integration.test.ts -t 'measures live recording'
```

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
