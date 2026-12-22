---
description: Set up a REST catalog for PyIceberg, choose the authentication method and configure personal OAuth sign-in for notebook users.
---

# Connect an Apache Iceberg REST catalog

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **Iceberg REST Catalog**.

Enter the base URI of the REST catalog, such as Polaris, Unity Catalog,
Gravitino or Glue. If the service hosts several warehouses, enter the
warehouse name or path.

Choose the method the catalog accepts. Options include bearer tokens,
Basic authentication, OAuth client credentials or device sign-in, AWS SigV4,
Google Application Default Credentials or service accounts, Microsoft Entra
and unauthenticated access. Configure TLS, access delegation and file storage
for your deployment.

## Personal sign-in for Iceberg REST and Spark Connect

With `auth.method: oauth2_device_code`, the notebook uses the account the editor
approves at the data provider. The catalog or Spark gateway must enforce that
account's permissions.

Set `MARIMOHUB_PERSONAL_OAUTH_PROFILES` to choose who approves the provider and destination.

| Value                  | Who chooses                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- |
| Unset, blank or `[]`   | Personal sign-in is disabled.                                                                              |
| `*`                    | Project managers choose the provider, OAuth client, scopes and catalog or gateway that receives the token. |
| JSON array of profiles | The operator pins these choices and the allowed verification sites.                                        |

Use `*` only if you trust project managers to make these choices for editors.
A manager can pair a genuine identity provider with a destination they control.
Approving the code at that provider then lets the destination receive the editor's token.
The terminal shows the full HTTPS verification URL, which can use a different host from the device endpoint.

Both modes require a public client that supports the device authorization grant.
The helper rejects `offline_access` and caches access tokens for at most one hour.
For pinned profiles, this example approves a catalog at `https://catalog.example.com/api`.

```json
[
	{
		"clientId": "notebook-client",
		"deviceEndpoint": "https://id.example.com/oauth/device",
		"tokenEndpoint": "https://id.example.com/oauth/token",
		"resourceOrigin": "https://catalog.example.com",
		"verificationOrigins": ["https://id.example.com"],
		"scope": "catalog"
	}
]
```

For a pinned profile, match `auth.client_id`, `auth.device_authorization_endpoint`,
`auth.token_endpoint`, and any `scope`, `resource` or `audience` to the profile exactly.
For Spark, set `resourceOrigin` to the gateway's HTTPS origin, including its port.
If Spark reads Iceberg tables, configure the cluster to pass the user's identity to the catalog.

Personal Iceberg connections request `vended_credentials` and reject remote S3 signing.
If the catalog omits storage credentials, PyIceberg can use the editor's credentials.
For table-scoped access, configure the catalog to supply table-scoped credentials and keep broader storage credentials out of the editor.

Personal sign-in requires a Hub user session and a persistent or temporary
editor with `MARIMOHUB_EDITOR_SANDBOX_SHARING=exclusive`.

| Exposure                              | Required configuration                                                                                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Proxy (Node)                          | Route editor traffic through the trusted Hub proxy. Native kernel authentication is optional.                                                                                                                |
| Subdomain (Node or Cloudflare Worker) | Serve the kernel over HTTPS. If native kernel authentication is off or VS Code or OpenCode is enabled (even on demand), restrict ingress to the owner and set `MARIMOHUB_PERSONAL_OAUTH_OWNER_INGRESS=true`. |

Shared editors, viewers, apps, previews, jobs, API tokens and service accounts
cannot use personal sign-in. Hub browsing, previews and Run SQL cannot use the
notebook's grant. An API token cannot attach to an existing personal OAuth editor, even for the same user. Restart the editor after changing the integration or profile.

1. Install `pyiceberg` or `pyspark[connect]` in the notebook environment. Run
   the line for your integration below, using its name in your project.
2. Run the command from the cell in the same editor's terminal. Keep the
   terminal open while you visit the displayed site and approve the code.
3. Rerun the cell within 90 seconds of approval. Sign in again after token
   expiry or a kernel restart.

```python
from marimohub.personal_oauth import connect

catalog = connect("iceberg_rest", "analytics")
spark = connect("pyspark", "compute")
```

Notebook code can use the grant, and other project members can see saved
outputs. The provider controls token revocation after Hub logout or editor shutdown.

[Load the catalog with PyIceberg](../integrations.md#iceberg-catalogs) using the integration name.

## Configuration reference

<!--@include: ../partials/integrations/iceberg_rest.md-->
