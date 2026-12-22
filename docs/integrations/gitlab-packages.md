---
description: Connect uv to a GitLab project or group registry, choose a token and control whether GitLab forwards requests to PyPI.
---

# Install Python packages from GitLab

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **GitLab Package Registry**.

Enter the instance URL, select **Project** or **Group**, and enter its numeric ID.
The URL defaults to `https://gitlab.com`. Self-hosted instances can include a base path.

Use a deploy token username and a token with `read_package_registry` permission.
Alternatively, use a personal access token with `api` scope and its token name as the username.
See [GitLab PyPI authentication](https://docs.gitlab.com/user/packages/pypi_repository/#authenticate-with-the-gitlab-package-registry).

To prevent GitLab from forwarding missing package requests to PyPI, disable **Forward PyPI package requests** in the group settings.
The hub's **Default index** option does not disable forwarding by the registry.

Check [index priority and private package pins](../integrations.md#package-registries) before installing packages.

## Configuration reference

<!--@include: ../partials/integrations/gitlab_packages.md-->
