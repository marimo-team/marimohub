<!-- GENERATED from internal/schemas/integrations.yml — do not edit; run `pnpm schemas:generate`. -->

<span style="display:inline-block;width:12px;height:12px;border-radius:9999px;background:#475569;vertical-align:-1px"></span> `mcp_server` · other · config schema v1

::: details MCP server configuration reference

Fields marked 🔒 use an encrypted value or an external reference. API responses never contain the resolved value.

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `url` | string | Yes |  | Streamable HTTP endpoint |
| `allowed_tools` | object[] |  |  | Exact tool names available in project chat. An empty list exposes no tools. |
| `allowed_tools[].name` | string | Yes |  |  |
| `bearer_token` 🔒 | string |  |  | Shared server credential |
| `send_user_identity` | boolean |  |  | Send a signed user and project assertion with approved tool calls |

:::
