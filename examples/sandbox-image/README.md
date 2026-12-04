# Example sandbox image (bring your own container)

The container a marimohub deployment runs **one of per notebook kernel** — point
`MARIMOHUB_COMPUTE_IMAGE` at it and the `docker` / `kubernetes` / `modal` /
`coreweave` backends launch it per session. It's separate from the server image
(`apps/server/Dockerfile`). See [Sandbox image](../../docs/sandbox-image.md) for
the full contract.

This example ships `uv` + git + a writable `/workspace` and **pre-installs** marimo
and popular libraries (polars, narwhals, numpy, pandas, pyarrow, altair, duckdb)
into the project environment, so the base-case kernel starts instantly — no
per-launch install.

This standalone example does not preinstall the notebook bridge. Hub installs it
at launch. The [maintained image](../../images/marimo-sandbox/README.md) preinstalls
the bridge and requires an additional build context.

## Build & push

marimo is **pinned** via the `MARIMO_VERSION` build arg (default in the
Dockerfile). Tag the image with the Python + marimo version so it's traceable and
never upgrades unexpectedly:

```sh
MARIMO_VERSION=$(node scripts/marimo-version.mjs)
docker build --build-arg MARIMO_VERSION="$MARIMO_VERSION" \
  -t ghcr.io/my-org/marimo-sandbox:py3.13-marimo${MARIMO_VERSION} examples/sandbox-image
docker push ghcr.io/my-org/marimo-sandbox:py3.13-marimo${MARIMO_VERSION}
```

Then point the deployment at that exact tag:

```sh
MARIMOHUB_COMPUTE_IMAGE=ghcr.io/my-org/marimo-sandbox:py3.13-marimo${MARIMO_VERSION}
```

To **upgrade marimo**, bump `MARIMO_VERSION`, rebuild, and retag — it's a
deliberate, manual step, never automatic.

## How it works

The provisioner runs in `/workspace`:

```sh
uv sync --inexact --no-install-package marimo --no-compile-bytecode   # add the notebook's deps, keep the pre-installed base
uv run --no-sync marimo edit notebook.py …
```

marimo and the base libraries are installed in `/opt/marimohub/venv`
(`UV_PROJECT_ENVIRONMENT`), so a notebook that only uses them starts with no
install. The notebook's `pyproject.toml` lists only its own extra libraries.

## Customize

- **Pinned libraries** — edit `warm/pyproject.toml` (marimo is added separately via
  `MARIMO_VERSION`).
- **System packages** — add `apt-get install` lines.
- **Python version** — change the base image tag (and the `py3.13` in your image tag).
- **Source builds** — allowed by default. Add `ENV UV_NO_BUILD=true` after dependency
  installation to disable them. See [overrides](../../docs/sandbox-image.md#configure-source-builds).

## Test it

```sh
examples/sandbox-image/acceptance-test.sh   # builds, then runs every contract check
```

## Private registries

- **Kubernetes** — set `MARIMOHUB_COMPUTE_KUBERNETES_IMAGE_PULL_SECRET` to a pull secret.
- **Docker** — the server's Docker daemon must be `docker login`'d to the registry.
- **Modal / CoreWeave** — configure registry credentials in the platform; pass the image ref.
