---
description: Set up a GCS bucket and service account for object browsing, gcsfs and the Google Cloud Storage Python client.
---

# Connect Google Cloud Storage to marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Google Cloud Storage**.

Select the bucket and the Google Cloud project billed for requests. Use
ambient credentials or supply a service account key.

The sandbox gets `MARIMOHUB_GCS_<NAME>_BUCKET/_PROJECT_ID/_CREDENTIALS_PATH` and
a descriptor at `$MARIMOHUB_INTEGRATIONS_DIR/gcs/<name>.json`. A service-account
key is written to a file; with `ambient_env` on, `GOOGLE_APPLICATION_CREDENTIALS`
and `GOOGLE_CLOUD_PROJECT` point at it, which is what `gcsfs` and
`google-cloud-storage` read.

[Browse objects](../integrations.md#object-store-browsing) or [enable uploads](../data-browser.md) for this connection.

## Configuration reference

<!--@include: ../partials/integrations/gcs.md-->
