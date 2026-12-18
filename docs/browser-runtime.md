---
description: Run Python in the browser, sync workspace files, and recover unsaved edits.
---

# Browser compute

**Edit in browser** runs Python on your device with Pyodide. The hub stores
your files and notebook versions without starting a server sandbox. Browser
compute is off by default and works alongside any [compute backend](./compute.md).

You need edit access to a local Python notebook, Pyodide-compatible packages,
and network access to download the runtime and packages. Use a server sandbox
for Git-synced notebooks, pinned Python or marimo versions, custom images,
shell setup, integration credentials, GPUs, or [scheduled jobs](./jobs.md).

## What gets saved

Before the first cell runs, the editor loads the workspace into memory at
`/marimo`. Use relative paths for imports, data, and output files.

- **Versioned** — Save and autosave publish the editor's cells and
  `pyproject.toml`. Writing to the notebook file from Python won't replace
  the editor's cells.
- **Synced** — File additions, changes, renames, and deletions sync to the
  hub, including binary files and empty folders. Restoring a notebook version
  won't roll back these files.
- **Temporary** — Kernel variables and installed packages last only for the
  session. The editor skips Git metadata, generated caches, and files outside
  the workspace. Symbolic links block saves.

The source limit is 2 MB (2,000,000 UTF-8 bytes). Workspaces support up to
1,000 files, 25 MiB per file, and 100 MiB total. Lower hub limits still apply.
On case-insensitive storage, use a distinct intermediate name and save before
changing only the capitalization of a filename.

## Enable browser compute

For local development, follow [Test browser compute locally](./testing-locally.md#test-browser-compute-locally).
For production, use a trusted domain isolated from the hub's login cookies.
Anyone who controls the hosted JavaScript can read and change workspace files.

### Build the editor

Install Node.js, pnpm, and `uv`. From a clean checkout matching the hub release, run

```sh
pnpm install --frozen-lockfile
pnpm wasm:build
```

Publish the contents of `dist/browser-runtime/` with the directory structure
intact. Use [Cloudflare](#host-on-cloudflare) or an
[existing CoreWeave cluster](./deploying/cks.md#browser-compute).

### Host on Cloudflare

Use a dedicated DNS zone. This configuration routes **every subdomain** of
`example.net` to the editor. The hub can run elsewhere.

1. Create a [proxied wildcard record](https://developers.cloudflare.com/dns/manage-dns-records/reference/wildcard-dns-records/)
   with type `AAAA`, name `*`, and [placeholder address `100::`](https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/).
2. Save the following [Worker route](https://developers.cloudflare.com/workers/configuration/routing/routes/)
   in `wrangler.browser.jsonc` at the repository root. Replace `example.net`
   in both fields.

```json
{
	"name": "marimohub-browser",
	"compatibility_date": "2026-12-01",
	"workers_dev": false,
	"assets": { "directory": "./dist/browser-runtime" },
	"routes": [{ "pattern": "*.example.net/*", "zone_name": "example.net" }]
}
```

Deploy and verify that an arbitrary subdomain serves the bridge over HTTPS.

```sh
pnpm dlx wrangler@4 login
pnpm dlx wrangler@4 deploy --config wrangler.browser.jsonc
curl -fsSI https://check.example.net/browser-runtime.js
```

Cloudflare [serves static assets for free](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)
within its [file limits](https://developers.cloudflare.com/workers/platform/limits/).
[Universal SSL](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/)
covers `*.example.net` in a full DNS setup. For `*.wasm.example.net`, use
DNS name `*.wasm`, route `*.wasm.example.net/*`, and a certificate for that
wildcard. Keep `zone_name` set to `example.net`. Domains and additional
certificates can cost extra.

### Connect the hub

Set the runtime URL and restart the hub. For a [Cloudflare hub Worker](./deploying/cloudflare.md#browser-compute),
use the Worker's `vars`. For [CoreWeave Sandboxes](./deploying/cks.md#browser-compute),
use the hub's Helm values.

```sh
MARIMOHUB_BROWSER_RUNTIME_URL='https://{id}.example.net/'
```

Keep `{id}` as the first hostname label so each launch gets an isolated origin
and browser storage. A fixed public hostname cannot provide that isolation.
You can host multiple releases under separate paths such as
`https://{id}.example.net/v1/`. Keep the trailing slash and omit credentials,
query parameters, and fragments.

## Verify a save

1. Open **Notebook actions → Edit in browser**. If disabled, wait for any
   notebook move to finish and stop any active server editor.
2. Run a cell that writes a file, then select **Save** and wait for **Saved to Hub**.

   ```python
   from pathlib import Path
   Path("result.txt").write_text("done")
   ```

3. Select **Save and stop**. Check `result.txt` in the hub workspace and
   reopen the notebook to verify the cell.

Wait for cells to finish before leaving. **Save and stop** and **Back to project**
wait for the hub to confirm the save. Closing the tab can lose pending edits.

## Recover unsaved edits

If you see **Not saved**, **keep the tab open**. Reloading it discards the
local copy.

1. Choose **Download workspace** and check `workspace.zip`. It includes the
   edited notebook and regular files, skipping symlinks. Individual files can
   exceed 25 MiB if the workspace stays within the file count and total size
   limits. If the ZIP fails, **Download Python** saves just the notebook.
2. Once you have a copy, choose **Back to project → Leave without saving**.
3. Reopen the notebook and compare the hub files with your download. Another
   editor may have saved first, or only some of your writes may have reached the hub.
