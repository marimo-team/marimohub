---
description: Set the W&B project and entity, authenticate wandb runs and keep run files out of the notebook workspace.
---

# Track notebook experiments with Weights & Biases

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Weights & Biases**.

Enter the API key and choose the entity and project that should receive runs.
The Hub sets `WANDB_API_KEY`, `WANDB_BASE_URL`, `WANDB_ENTITY`, `WANDB_PROJECT`, and
`WANDB_MODE`, so `wandb.init()` needs no `wandb.login()` and no key in the
notebook. `WANDB_DIR` points run files at `/tmp`, outside the workspace, so they
are not captured into a notebook version. **Test** authenticates against the
GraphQL API.

Because the client only reads these standard names, one project can have one
active Weights & Biases integration.

## Configuration reference

<!--@include: ../partials/integrations/wandb.md-->
