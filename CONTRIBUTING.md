# Contributing

Thanks for helping improve marimohub. This repository is still early, so small,
well-scoped changes with clear verification are the easiest to review.

## Before you start

- Read [README.md](./README.md) for the project shape.
- Read [development_docs/architecture.md](./development_docs/architecture.md) for
  the ports-and-adapters boundary.
- Report suspected vulnerabilities through [SECURITY.md](./SECURITY.md), not a
  public issue.

## Set up

Requirements:

- Node >= 24.11
- pnpm 10.34.5
- `uv` and Python if you run local notebook kernels

```bash
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` runs the local memory, local compute, and dev auth stack with the
full data browser and DuckDB-Wasm previews enabled. With Docker installed,
`pnpm dev:services` also starts a local MinIO (S3) and Iceberg REST catalog that
`pnpm dev` picks up as seeded integrations. See
[docs/testing-locally.md](./docs/testing-locally.md) for the full local path.

## Verify changes

Run focused tests while editing. Before opening a pull request, run `pnpm verify`.

For docs-only changes, also run:

```bash
pnpm --filter @marimo-hub/docs test
pnpm --filter @marimo-hub/docs build
```

Generated docs must stay generated. If you change configuration registry data,
regenerate the configuration reference:

```bash
pnpm --filter @marimo-hub/config docs:generate
```

### Warm starts for local worktrees

On the same Mac, local worktrees share pnpm’s package store and keep separate Vite Task
caches. To seed a new worktree, run this at the root of a trusted worktree after
`pnpm verify` passes and its task runner is idle.

```sh
seed="$(git rev-parse --path-format=absolute --git-common-dir)/vite-task-cache.tar"
tmp="$(mktemp "$seed.XXXXXX")" && tar -cf "$tmp" -C node_modules/.vite task-cache && mv -f "$tmp" "$seed"
```

Restore the snapshot at the new worktree root after `pnpm install --frozen-lockfile`.
In Conductor, append this step to the repository’s local setup script.

```sh
seed="$(git rev-parse --path-format=absolute --git-common-dir)/vite-task-cache.tar"
if [ -f "$seed" ] && [ ! -e node_modules/.vite/task-cache ]; then
  mkdir -p node_modules/.vite && tar -xf "$seed" -C node_modules/.vite
fi
```

Typechecks can hit across worktrees. For packages that use `vp pack` or `vp test`, Vite Task
can report `args changed` because it records the tool’s absolute path in each checkout.
Run `pnpm exec vp run --last-details` immediately after the task to see the miss reason.

## Architecture guardrails

- `packages/core` owns domain models, services, and port interfaces. It must not
  import vendor SDKs.
- `packages/api` wires services to Hono/OpenAPI routes. It must not import
  concrete storage, compute, or auth adapters.
- Adapter packages implement core ports.
- `packages/config` is the package that imports concrete adapters and selects
  them from `MARIMOHUB_*` configuration.
- `_system/catalog.json` is the only object mutated in place, and writes must go
  through `CatalogService.mutateSnapshot`.

## Documentation changes

Docs are operator-first: help someone evaluate, configure, deploy, operate, or
troubleshoot marimohub. Use [docs/contributing/docs-style.md](./docs/contributing/docs-style.md)
for page types, tone, generated-doc rules, and examples.

Keep docs concise. Link to generated reference material instead of copying long
tables by hand.

## Contributor License Agreement

First-time contributors are asked to sign the
[marimo CLA](https://marimo.io/cla) — a bot will prompt you on your first pull
request.

## Pull requests

- Keep changes focused.
- Include tests or explain why tests do not apply.
- Update docs when behavior, configuration, or operator workflow changes.
- Note any skipped verification commands and why.
- Before you finish, remove comments or prose that only restate what the code or
  heading already says.

## Releases

Run `pnpm release patch` to request a release PR.
See [Releasing](./development_docs/releasing.md) for package-specific steps and the internal maintainer runbook.
