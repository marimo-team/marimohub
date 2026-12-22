---
description: Connect uv to an Artifactory PyPI repository with its repository key and a token or username and password.
---

# Install Python packages from JFrog Artifactory

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **JFrog Artifactory**.

Enter the Artifactory base URL, such as `https://company.jfrog.io/artifactory`, and the PyPI repository key.
Custom installation paths are supported.
Choose **Token** for a JWT token or **Basic** for a username and password.
The preset supplies the empty username for [JWT authentication](https://docs.astral.sh/uv/guides/integration/jfrog/).

Check [index priority and private package pins](../integrations.md#package-registries) before installing packages.

## Configuration reference

<!--@include: ../partials/integrations/jfrog_artifactory.md-->
