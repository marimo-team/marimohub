---
description: Configure shared HTML head elements for notebook pages and exports and check how they interact with notebook settings.
---

# Add HTML head content to marimo notebooks

Create an **HTML head** integration and import a UTF-8 `.html` or `.htm` file, or paste an HTML fragment (maximum 64 KiB).
Fragments apply to new marimo apps and HTML exports. They do not affect editor or Hub pages.

```html
<meta name="author" content="Analytics team" />
```

The hub combines fragments in integration-name order and overrides the notebook's `html_head_file` for that launch, without editing notebook source.
Scripts run in the viewer's browser. All fragment contents are visible to viewers; do not include secrets.
Use absolute URLs for scripts, fonts, and images.

When no HTML head integration applies, new launches use the notebook's own head setting.
See [Changes and removal](../integrations.md#changes-and-removal) for restart and cleanup behavior.

## Configuration reference

<!--@include: ../partials/integrations/html_head.md-->
