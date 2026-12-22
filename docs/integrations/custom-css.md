---
description: Apply a shared stylesheet to marimo pages and HTML exports and check when saved styling changes take effect.
---

# Style marimo notebooks with custom CSS

Create a **Custom CSS** integration and import a UTF-8 `.css` file or paste CSS (maximum 64 KiB).
Styles apply to new marimo editors, apps, and HTML exports. They do not affect Hub pages or Studio views.

```css
:root {
	--marimo-heading-font: Georgia, serif;
}
```

The hub sets `display.custom_css` in its generated `marimo.toml`, with stylesheets ordered by integration name.
Normal CSS cascade rules apply. Use absolute URLs for fonts and images because marimo inlines the stylesheets.

Marimo's configuration precedence still applies: a workspace `.marimo.toml` can replace the generated user configuration.
Project and notebook settings can override display settings. See [Changes and removal](../integrations.md#changes-and-removal) for restart and cleanup behavior.

## Configuration reference

<!--@include: ../partials/integrations/custom_css.md-->
