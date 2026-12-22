---
description: Configure an AWS CodeArtifact repository for uv and choose how marimohub obtains authorization tokens for notebook sessions.
---

# Install Python packages from AWS CodeArtifact

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **AWS CodeArtifact**.

Enter the domain, owning AWS account ID, repository, and region.
No AWS CLI, startup script, or keyring is required.

Choose an authentication method:

| Method                        | Requirements                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Project AWS workload identity | Project [workload identity](../workload-identity-federation.md) enabled with an AWS broker. Inherited organization integrations use each project's identity. |
| AWS credentials               | Access key ID, secret access key, and optional session token. AWS keys stay on the hub.                                                                      |

Token acquisition requires the Node deployment's AWS credential adapter.
**Test connection** checks token acquisition and repository access. For workload identity, test from a project with AWS cloud access enabled.

Tokens last 12 hours. See [Performance](../integrations.md#performance) for cache reuse.
After expiry, restart the session before installing packages.
Temporary AWS credentials must remain valid for new token requests.

The AWS identity needs `codeartifact:GetAuthorizationToken`, `sts:GetServiceBearerToken`, and `codeartifact:ReadFromRepository`.
A token carries all CodeArtifact permissions of its principal, including publish. Use a read-only role or user.
Cross-account access also requires domain and repository resource policies.
See [AWS token authentication](https://docs.aws.amazon.com/codeartifact/latest/ug/tokens-authentication.html).

An [organization-wide](../integrations.md#organization-wide-integrations) CodeArtifact integration that uses workload identity
fails session and job startup in each project without AWS workload identity.
The hub does not fall back to public PyPI. To opt a project out, create a disabled project integration with the same name.

Check [index priority and private package pins](../integrations.md#package-registries) before installing packages.

## Configuration reference

<!--@include: ../partials/integrations/aws_codeartifact.md-->
