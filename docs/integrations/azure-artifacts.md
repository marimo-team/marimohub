---
description: Configure an organization or project feed in Azure DevOps and give uv read access with a personal access token.
---

# Install Python packages from Azure Artifacts

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Azure Artifacts**.

Enter the Azure DevOps organization, feed, and optional project. For an organization-scoped feed, omit the project.
Use a personal access token with Packaging read permission and access to the feed.
The preset supplies the [Basic authentication username](https://docs.astral.sh/uv/guides/integration/azure/).

Check [index priority and private package pins](../integrations.md#package-registries) before installing packages.

## Configuration reference

<!--@include: ../partials/integrations/azure_artifacts.md-->
