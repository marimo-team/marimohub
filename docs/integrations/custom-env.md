---
description: Pass plain values, individual secrets and prefixed JSON bundles to notebook sessions using a project or organization integration.
---

# Set environment variables for marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Environment variables**.

Choose how to supply each value to new sessions.

- Use **plain variables** for non-sensitive settings such as `LOG_LEVEL=INFO`.
- Use **secret variables** for individual tokens or passwords. Choose an
  [encrypted value or external reference](../integration-secrets.md).
- Use **JSON secret bundles** to set several variables from a single secret.
  With the prefix `API_`, the JSON key `TOKEN` becomes `API_TOKEN`.

Restart the session after saving. To check a secret without displaying it,
test for its name in a Python cell.

```python
import os

"API_TOKEN" in os.environ
```

## Configuration reference

<!--@include: ../partials/integrations/custom_env.md-->
