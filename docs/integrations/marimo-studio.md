---
description: Choose compatible runtime packages, configure where Studio saves views and share saved views with notebook readers.
---

# Enable marimo Studio for notebook editors

Enable **marimo Studio (experimental)** and start a new session to edit reports, apps, and presentations beside your notebook.
The default package, `marimo-studio[deno]==0.4.2`, requires **marimo 0.25.2**.
Build the [sandbox image](../sandbox-image.md#build-the-maintained-image) with `--build-arg MARIMO_VERSION=0.25.2` or choose a [compatible Studio version](https://marimo-team.github.io/marimo-studio/reference/compatibility).
A mismatch prevents startup.

::: warning Studio view files are shared
Local editors automatically [save Studio views](../persistence.md#studio-views) with notebook versions. Readers can access every saved file in the view folder, including hidden files. Use a dedicated directory for a custom `view_root`.
See [how to serve Studio views](../apps.md#use-marimo-studio).
:::

<figure class="doc-screenshot">
  <a href="/screenshots/marimo-studio.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot: marimo Studio notebook and interactive HTML view (new tab)">
    <img src="/screenshots/marimo-studio.png" alt="marimo Studio with notebook code beside an HTML view showing a slider and its squared value" width="1280" height="720" loading="lazy" decoding="async" />
  </a>
  <figcaption>Studio displays an interactive view beside the notebook that powers it.</figcaption>
</figure>

Studio uses a [local workspace copy](https://marimo-team.github.io/marimo-studio/reference/compatibility#workspace-storage).
The editor runs with `--watch`. Save before editing the same cell elsewhere because reloading can replace unsaved changes.

Studio packages take precedence in the kernel and its child processes. Independent terminals use the base environment.
Disabling the integration leaves saved view files and notebook metadata intact.
Studio remains available if the notebook or image supplies it separately.

## Configuration reference

<!--@include: ../partials/integrations/marimo_studio.md-->
