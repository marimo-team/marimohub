---
description: Provide a Hugging Face token to Python libraries and keep the model cache outside saved notebook versions.
---

# Access private Hugging Face models and datasets

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Hugging Face**.

Enter a token with access to the repositories your notebook uses.
The Hub sets `HF_TOKEN` and `HF_ENDPOINT` to authenticate `huggingface_hub`,
`transformers`, and `datasets` for gated models and private repositories.
`HF_HOME` points the model cache at `/tmp`, outside the workspace — model
weights are large and must not be captured into a notebook version. **Test**
calls `/api/whoami-v2`.

As with Weights & Biases, the client reads only these standard names, so one
project can have one active Hugging Face integration.

## Configuration reference

<!--@include: ../partials/integrations/huggingface.md-->
