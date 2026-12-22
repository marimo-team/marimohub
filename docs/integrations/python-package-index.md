---
description: Connect uv to a Python package index with a simple repository URL and separate credentials for notebook sessions and jobs.
---

# Install Python packages from a private index

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Python package index**.

Enter the full HTTPS simple-index URL, such as `https://packages.example.com/repository/python/simple/`.
The URL must not contain credentials, a query, or a fragment.
Choose **None** for public access or **Basic** for a username and secret password or token.
For tokens, use the username that your registry requires.

Check [index priority and private package pins](../integrations.md#package-registries) before installing packages.

## Configuration reference

<!--@include: ../partials/integrations/python_package_index.md-->
