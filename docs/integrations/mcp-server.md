---
description: Allow a remote Model Context Protocol endpoint, configure authentication and select the tools available in chat.
---

# Connect an MCP server to project chat

Add the exact HTTPS URL of the Streamable HTTP endpoint to `MARIMOHUB_CHAT_MCP_ENDPOINTS`.
Create an **MCP server** integration at organization or project scope. Project managers
can also use **+ → MCP servers → Add server** in chat. Set `bearer_token` if required.
List each permitted tool in `allowed_tools`. An empty or omitted list exposes no tools.
Chat never installs local commands or plugins.

An integration named `wandb` maps the server's `list_artifacts` tool to `mcp__wandb__list_artifacts`.

```json
{
	"url": "https://wandb.example.com/mcp",
	"allowed_tools": [{ "name": "list_artifacts" }]
}
```

After applying [conversation exclusions](../ai.md#mcp-servers-in-chat), chat discovers
up to 16 enabled servers per turn and accepts up to 64 tool names per server.
The 128-tool limit includes Hub tools, the attachment loader and any available
skill tools. The skill loader also reads bundle references. Proposing an update
uses a separate tool.
Chat reports how many tools it omitted. It skips a server with a warning if tool
names collide or the combined external tool definitions exceed 48,000 UTF-16
code units of serialized JSON.

Enable **Send user identity** to include a 60-second RS256 token in
`X-MarimoHub-User-Assertion` on approved calls. Discovery uses only the shared credential.
On the server, verify the signature against the hub's `/.well-known/jwks.json`.
Check the configured WIF issuer, token lifetime, and exact endpoint URL as audience.
Use `user_id` and `project_id` to authorize the call.

## Configuration reference

<!--@include: ../partials/integrations/mcp_server.md-->
