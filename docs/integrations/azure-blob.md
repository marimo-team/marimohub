---
description: Configure an Azure storage account and container, browse blobs and share credentials with adlfs or DefaultAzureCredential.
---

# Connect Azure Blob Storage to marimo notebooks

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Azure Blob Storage**.

Enter the storage account name and, optionally, a container. Choose ambient
credentials, an account key, a SAS token, a connection string or a service principal.

The sandbox gets `MARIMOHUB_AZURE_<NAME>_ACCOUNT_NAME/_ACCOUNT_URL/_CONTAINER`
plus the credential for the chosen method, and a descriptor at
`$MARIMOHUB_INTEGRATIONS_DIR/azure/<name>.json`. With `ambient_env` on it sets
the `AZURE_STORAGE_*` names `adlfs` reads, and a service principal's
`AZURE_TENANT_ID`/`AZURE_CLIENT_ID`/`AZURE_CLIENT_SECRET` for
`DefaultAzureCredential`.

[Browse objects](../integrations.md#object-store-browsing) or [enable uploads](../data-browser.md) for this connection.

## Configuration reference

<!--@include: ../partials/integrations/azure_blob.md-->
