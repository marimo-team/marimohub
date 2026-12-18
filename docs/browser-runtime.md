---
description: Enable browser compute for marimo notebooks, verify that edits reach the hub, and recover unsaved Python source.
---

# Browser compute

**Edit in browser** runs Python on your device with Pyodide. The hub
stores notebook versions without starting a server session. Browser compute is
off by default. You can enable it alongside any [compute backend](./compute.md).

Use it for notebooks that fit in a single Python file. The source limit is
2 MB (2,000,000 UTF-8 bytes). Dependencies must support Pyodide, and the
browser needs network access to download runtime assets and packages.

Use a server sandbox for workspace files, shell setup, integration credentials,
GPUs, or [scheduled jobs](./jobs.md). Browser compute uses its bundled Python
and marimo versions. A notebook with a pinned version or a custom container
image cannot open in the browser editor.

## Enable browser compute

To try it on one machine, follow [Test browser compute locally](./testing-locally.md#test-browser-compute-locally).
For a deployment, choose a domain separate from the hub and its login cookies.
Anyone who can change the hosted JavaScript can read the source opened in the
editor. Use a host you trust, even when the files are public.

### Build the editor

Install Node.js, pnpm, and `uv`. From a clean checkout of the same release as
your hub, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm wasm:build
```

Publish only the contents of `dist/browser-runtime/`, preserving the directory
structure. You can use [Cloudflare Workers Static Assets](#host-on-cloudflare)
or [your existing CoreWeave cluster](./deploying/cks.md#browser-compute).
Neither option needs a sandbox per browser editor.

### Host on Cloudflare

Use a dedicated Cloudflare DNS zone such as `example.net` for the editor.
The hub can run anywhere. This example routes **every subdomain** in the zone
to the editor, so use a zone reserved for this purpose.

In Cloudflare DNS, create a [proxied wildcard record](https://developers.cloudflare.com/dns/manage-dns-records/reference/wildcard-dns-records/).
Use type `AAAA`, name `*`, and address `100::`. This [placeholder address](https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/)
works because the Worker serves the files directly.

Save this as `wrangler.browser.jsonc` in the repository root. Replace
`example.net` in both fields. Use a [Worker route](https://developers.cloudflare.com/workers/configuration/routing/routes/)
for the wildcard.

```json
{
	"name": "marimohub-browser",
	"compatibility_date": "2026-12-01",
	"workers_dev": false,
	"assets": { "directory": "./dist/browser-runtime" },
	"routes": [{ "pattern": "*.example.net/*", "zone_name": "example.net" }]
}
```

Sign in to Cloudflare with Wrangler and deploy the static files. Check that
an arbitrary hostname serves the bridge over HTTPS.

```sh
pnpm dlx wrangler@4 login
pnpm dlx wrangler@4 deploy --config wrangler.browser.jsonc
curl -fsSI https://check.example.net/browser-runtime.js
```

Cloudflare [serves static assets for free](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)
within its [file limits](https://developers.cloudflare.com/workers/platform/limits/).
[Universal SSL](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/)
covers `*.example.net` in a full DNS setup. For a deeper name such as
`*.wasm.example.net`, change the DNS name to `*.wasm`, the route to
`*.wasm.example.net/*`, and arrange a certificate for that wildcard. The zone
name stays `example.net`. Domain registration and additional certificates
can cost extra.

### Connect the hub

Set the runtime URL on the hub and restart it. For the
[Cloudflare hub Worker](./deploying/cloudflare.md#browser-compute), set it in
the hub Worker's `vars`. For [CoreWeave Sandboxes](./deploying/cks.md#browser-compute),
add it to the hub's Helm values.

```sh
MARIMOHUB_BROWSER_RUNTIME_URL='https://{id}.example.net/'
```

Keep `{id}` as the first hostname label. Each launch gets a fresh origin
and separate browser storage. A fixed public hostname cannot provide this
isolation. If several hubs share one static deployment, you can publish each
release under its own path, such as `https://{id}.example.net/v1/`. Keep the
trailing slash and omit credentials, query parameters, and fragments.

## Verify a save

1. As a project editor, create a notebook in the hub. Open its **Notebook
   actions** menu and choose **Edit in browser**.
2. Edit a cell, select **Save**, and wait for **Saved to Hub**.
3. Select **Save and stop**, then reopen the notebook and check the cell.

The editor autosaves while you work. **Save and stop** and **Back to project**
wait for the hub to confirm the latest edit. Closing the tab can lose changes
that have not reached the hub.

If the action is missing, check your edit access and the hub configuration.
The action is hidden for synced notebooks. If it is disabled, wait for any
notebook move to finish and stop any active server editor.

## Recover unsaved edits

If you see **Not saved**, keep the tab open. Another editor may have saved
first, a server editor may have started, or the hub may have received your
save without confirming it.

1. Choose **Download Python** and verify that `notebook.py` contains your edits.
   The download includes the full source even if it exceeds the save limit.
   If the download fails, try again before leaving the tab.
2. If saving is blocked, select **Back to project** and confirm **Leave without
   saving** only after you have a copy.
3. Reopen the notebook and compare the hub version with the downloaded file
   before applying your changes.

If the editor reloads or becomes unavailable, it can no longer export edits
from the previous tab session.
