---
description: Configure managed AI for notebook assistants and project chat with skills, GitHub files, and MCP tools.
---

# Managed AI

Give every notebook a working AI assistant without asking users for their own
API key. When managed AI is on, marimohub points marimo's assistant at a provider
**you** configure and pays for. Chat, autocomplete, and "generate with AI" work
when someone opens a notebook.

It's optional and off by default. Turn it on by setting one upstream provider;
provider credentials stay on the server and are never exposed to notebook code.

## Configuration

Select Bedrock or an API-key-backed OpenAI-compatible upstream. When configured,
managed AI is injected into **every** session deployment-wide.

### Amazon Bedrock

<!--@include: ./setup/ai/bedrock.md-->

### OpenAI-compatible provider

<!--@include: ./setup/ai/openai-compatible.md-->

The full set of variables:

| Variable                         | Required | Description                                                                                                                                                                          |
| -------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MARIMOHUB_AI_BACKEND`           | —        | `none` (default), `bedrock`, or `openai-compatible`.                                                                                                                                 |
| `MARIMOHUB_AI_AWS_REGION`        | Bedrock  | AWS region for Bedrock. Falls back to `AWS_REGION` or `AWS_DEFAULT_REGION`.                                                                                                          |
| `MARIMOHUB_AI_UPSTREAM_BASE_URL` | API key  | Upstream OpenAI-compatible base URL, e.g. `https://api.openai.com/v1`. The proxy POSTs to `<base>/chat/completions`.                                                                 |
| `MARIMOHUB_AI_UPSTREAM_API_KEY`  | API key  | The real upstream key. Held server-side; never injected into a sandbox.                                                                                                              |
| `MARIMOHUB_AI_MODEL`             | yes      | Default model ID for project chat and notebooks, e.g. `gpt-4o-mini`.                                                                                                                 |
| `MARIMOHUB_AI_ALLOWED_MODELS`    | no       | Comma-separated model IDs for project chat and notebooks. Without an allowlist, chat offers the default. Notebooks allow any OpenAI-compatible model or only the default on Bedrock. |
| `MARIMOHUB_AI_UPSTREAM_PROJECT`  | no       | Optional `OpenAI-Project` header forwarded upstream (e.g. W&B Inference `entity/project` attribution).                                                                               |
| `MARIMOHUB_AI_MAX_TOKENS`        | no       | Output token budget for project chat, SQL generation, and the notebook assistant.                                                                                                    |
| `MARIMOHUB_AI_RULES`             | no       | `[ai] rules` — custom assistant instructions.                                                                                                                                        |
| `MARIMOHUB_AI_TOKEN_TTL_SECONDS` | no       | AI session-token lifetime in seconds (default: `3600`). Shorter lifetimes reduce the revocation window.                                                                              |

Managed AI also requires `MARIMOHUB_AUTH_SESSION_SECRET` — the per-session tokens
are signed with it (the same secret that signs login cookies).

### Model selection

Set `MARIMOHUB_AI_ALLOWED_MODELS` to offer alternatives. Both pickers show
`MARIMOHUB_AI_MODEL` first, then the listed IDs in order, without duplicates.
On Bedrock, you can mix Claude (Converse) with models served by the
OpenAI-compatible endpoint.

Restart notebook edit sessions to pick up changes. Hub prefixes the IDs with
`marimohub/` only in the sandbox, where it sets both `ai.models.custom_models`
and `ai.models.displayed_models` in `marimo.toml`.

## Providers

For API-key-backed providers, any OpenAI-compatible endpoint works. Set
`MARIMOHUB_AI_UPSTREAM_BASE_URL` to the provider's base and
`MARIMOHUB_AI_MODEL` to one of its model ids:

| Provider              | Base URL                            | Notes                                               |
| --------------------- | ----------------------------------- | --------------------------------------------------- |
| OpenAI                | `https://api.openai.com/v1`         | `gpt-4o-mini`, `gpt-4o`, …                          |
| OpenRouter            | `https://openrouter.ai/api/v1`      | One key, hundreds of models across vendors.         |
| W&B Inference         | `https://api.inference.wandb.ai/v1` | Set `MARIMOHUB_AI_UPSTREAM_PROJECT=entity/project`. |
| Anthropic (compat.)   | `https://api.anthropic.com/v1`      | Anthropic's OpenAI-compatible endpoint.             |
| LiteLLM / self-hosted | `https://<your-litellm-host>/v1`    | Front many providers behind one gateway.            |

## How it works

1. **Inject.** At session start, marimohub sets `XDG_CONFIG_HOME` and writes a
   `marimo.toml` into that sandbox-local config directory, outside the notebook's
   files. The config registers a custom AI provider pointed at marimohub's own
   proxy using a short-lived, session-scoped token as the `api_key`.
2. **Proxy.** marimohub hosts an OpenAI-compatible endpoint at `/api/ai/v1`. It
   verifies the session token, authenticates the upstream request server-side, and
   streams the response back.

Notebook kernels run untrusted code, so provider credentials are never written into
a sandbox — only a minted, expiring, session-scoped token. This mirrors how
[Workload Identity Federation](/workload-identity-federation) avoids long-lived storage
keys.

::: warning Token revocation is not immediate
The proxy checks token signatures, expiration, and user suspension on each request.
It rejects suspended users and fails closed if it cannot check suspension status.
Stopping a session or removing project access does not invalidate its token.

The default lifetime is one hour. Set `MARIMOHUB_AI_TOKEN_TTL_SECONDS` to a lower
value to reduce the revocation window. AI access ends when the token expires, even
if the notebook session remains active.
:::

## Project chat

Configure a [provider](#configuration) and choose [models](#model-selection) that
support tool calling. Leave `MARIMOHUB_AI_CHAT` set to `on` (the default).
Open **Chat** in the project sidebar. Only the person who starts a conversation
can read or change it. Service accounts cannot use chat.

Use **+ (Add context)** beside the message box to combine instructions, source files, and tools.

- Choose [Skills](#chat-skills) to apply reusable instructions to your next message.
- Choose [GitHub repository](#github-repositories-in-chat) to pin read-only files at a specific commit.
- Open [MCP servers](#mcp-servers-in-chat) to choose which servers Chat can use in this conversation.

New conversations use the deployment default. The composer shows a picker only
when alternatives are configured. Sending or resuming saves the selection for
that conversation alone. Hub checks the model on every turn and falls back to
the default if the requested or saved ID is no longer allowed.

Attach up to four files per message (1.5 MiB each) by clicking the paperclip, dragging or pasting.
Click a thumbnail to enlarge it. Each turn sends the model up to four PNG, JPEG or WebP images,
starting with the current message and working backward.

Preview CSV and JSON in chat. With your approval, chat can copy CSV, JSON, Parquet, or Excel
files to a temporary path in a running notebook edit session. Deleting the conversation removes
the chat copies.

[Set up a missing connection](./integrations.md#set-up-a-missing-connection) in a
separate tab. When Chat offers setup, it pauses queued messages. Choose **Send**
beside each message you want to send, or write a new one.

Chat can launch a new notebook and run its pending cells if you approve the required tools.
Ask chat to leave it unrun to keep the notebook closed.

**Preview** shows live output before you save. Switch to **Edit** to inspect errors or change code
in the same session. The pane opens in Preview on first use and remembers your choice in this browser.
If switching fails, choose **Show full editor**.

Chat rechecks your account and project permissions before contacting the model, running
[MCP tools](./mcp.md) and saving the answer. Most reads need no approval.
[Data previews](./mcp.md#discover-data) ask first because they can start compute and send
data to the model provider.

Standard consent cards show up to 20,000 characters of code or source. Chat rejects
longer inputs. [Skill updates](#chat-skills) have a separate full-file review.
**Always allow** saves approval for one tool in this project, including `execute_code`
and `execute_shell`. Irreversible actions, `create_branch_notebook`, and `run_query`
ask every time.

Replies can keep running after a disconnect. Reload to reconnect or see saved
progress. For an interrupted reply, **Continue task** uses saved results,
attachments and skill selections. If a write may have completed, check the
affected resource before choosing **Review and continue**. Stop requests
and permission decisions work across server instances.

If Python execution fails, the model receives up to the last 3,000 characters of
redacted stderr, including any traceback there. The transcript shows a short error summary.

The model can call tools to refresh results. Tool previews omit code and large outputs
and mask credentials and URLs. Open a tool call to see which notebooks and jobs it touched.
Saved tasks retain limited results with credentials masked so the model can resume.

| Variable                                       | Default | Description                                                         |
| ---------------------------------------------- | ------- | ------------------------------------------------------------------- |
| `MARIMOHUB_AI_CHAT`                            | `on`    | `off` disables project chat; the notebook assistant proxy stays on. |
| `MARIMOHUB_AI_CHAT_TASK_TIMEOUT_SECONDS`       | `300`   | Wall-clock budget for one reply, including tool calls (30–900).     |
| `MARIMOHUB_AI_CHAT_PERMISSION_TIMEOUT_SECONDS` | `300`   | How long a consent card waits before the call is skipped (30–900).  |

The Workers example has no chat model and hides the Chat page.

Set `MARIMOHUB_AI_MAX_TOKENS` to an output budget all selected models support
(default 8,192 per chat call, maximum 65,536). For direct OpenAI requests, the
AI SDK selects the token-limit field for the model. Other OpenAI-compatible
endpoints receive `max_tokens`.

### GitHub repositories in chat

Choose **+ (Add context) → GitHub repository**. [Connect GitHub](./syncing.md#configuration-and-account-connection),
enter `owner/repository` or a GitHub URL, then select a branch or enter a full
commit SHA. Choose up to eight files or folders, or **Pin entire repository**.
Chat can read files up to 32 folders deep.

<figure class="doc-screenshot doc-screenshot--narrow">
  <a href="/screenshots/chat-github-path.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot: Pin a GitHub file in Chat (new tab)">
    <img src="/screenshots/chat-github-path.png" alt="GitHub repository picker with monthly_revenue_by_region.sql selected at commit c40d82a" width="510" height="445" loading="lazy" decoding="async" />
  </a>
  <figcaption>Choose individual paths to limit which files Chat can read. Leaving all paths unchecked selects the entire repository.</figcaption>
</figure>

Each private chat keeps up to four pins across reloads. The commit shown on
a chip stays fixed when the branch moves. Remove the chip to stop using it,
then select the branch again to follow a newer commit. Resumed tasks use only
their original pins that are still attached. Queued messages use the pins on
the conversation when they send. If GitHub access expires, reconnect or
remove the unavailable pin before retrying.

**Private source can reach the configured model.** Hub rechecks access on each
read and keeps GitHub credentials on the server. It masks common secrets and
omits indented credential blocks. Exclude sensitive files because these checks
can miss private data. Removing a pin leaves earlier answers and quoted code intact.

Chat treats source as untrusted. It can list folders and read up to 16 KiB of
UTF-8 text per file, flagging truncated results. It skips symlinks, submodules,
binary files and files over 256 KiB. Pins grant no permission to run commands,
edit files, push or publish.

### MCP servers in chat

Choose **+ (Add context) → MCP servers** to search by server or tool name.
Open a server to see its tools. If the list is empty, check the
[endpoint and allowed tool names](./integrations/mcp-server.md).

<figure class="doc-screenshot doc-screenshot--narrow">
  <a href="/screenshots/chat-mcp-tools.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot: MCP server tools in Chat (new tab)">
    <img src="/screenshots/chat-mcp-tools.png" alt="The experiments server lists three tools and offers Exclude from this chat" width="510" height="622" loading="lazy" decoding="async" />
  </a>
  <figcaption>Exclude a server for one conversation without changing the shared integration.</figcaption>
</figure>

**Exclude from this chat** skips the server during discovery and blocks calls,
including on resumed tasks. Exclusions stay with this conversation even if a
manager disables and re-enables the server. Select **Include in this chat** to
restore discovery. Chat skips unavailable servers and shows a warning.

Managers can use **Add server** to create a project [integration](./integrations/mcp-server.md)
or **Edit server** to change a shared project or organization integration.
Both actions preserve the draft.

Including a server grants no approvals. Consent cards show the server, destination,
tool and arguments with credentials masked. Read-only tools share approval per
server. Unannotated tools need per-tool approval and destructive tools ask every
time. Editing the integration requires fresh consent. Manage approvals under
**Permissions** or with `project_conversations`.

Chat reserves space for Hub tools, including skill and repository reads, before
adding MCP tools to the 128-tool catalog. The picker flags omitted tools.
All tools share a limit of 24 calls per turn.

Use `GET /api/v1/projects/{pid}/chat-mcp-servers?cid={cid}` to list enabled
servers and allowed tools. Omit `cid` for a new chat. Reading or changing
exclusions requires `integration.read`. Without it, Hub omits
`context.excluded_mcp_servers` from conversation responses.

Set `context.excluded_mcp_servers` on create or replace the list with
`PATCH /api/v1/projects/{pid}/conversations/{cid}`. For PATCH, copy
`context_version` from the conversation you edited.

```json
{
	"context_version": "<value from the conversation>",
	"context": { "excluded_mcp_servers": ["intg-0000000000000001"] }
}
```

Keep IDs absent from the catalog to preserve exclusions for disabled or
shadowed servers. Remove an ID to include that server again. Send `[]` to
clear all exclusions. The same replacement rules apply to `context.repositories`.
On a version conflict (409), reload and reapply your change to the latest list.

Omitted context fields stay unchanged. Set `context.working_notebook` to a
notebook ID to open it beside the chat or `null` to close it.

### Chat skills

A skill is a set of instructions in a `SKILL.md` file. For example, a monthly
review skill can tell Chat how to group revenue and which variances to flag.

Choose **+ (Add context) → Skills**. Search across integrations or browse by
source. Open a result and select **Use skill**.
Or type `/`, use the arrow keys and press Enter. Escape keeps the text.
Select up to 16 skills per message. Click a chip to remove it.

#### Save a workflow as a skill

Project managers can choose **Save as skill** on an answer or ask Chat to
draft a skill. Choose **Review draft** to open a suggestion or **Decline** to
set it aside for later. Saving adds one skill and preserves existing skills,
bundled files and shared settings. It does not require opting in to assistant edits.

1. Check similar skills and choose an active project **Agent context** integration
   or create one. Use a unique skill name. A matching name never replaces a skill.
2. Review the name, description and Markdown. Chat filters attachment and
   pinned file names, but it can miss private details or omit useful steps.
   Replace sensitive details with general instructions. Detected credential
   assignments block saving.
3. Confirm your review and choose **Save skills** to share with everyone in the
   project. Chat checks manager access again. **Cancel** leaves the project unchanged.
4. Choose **Use** to add the saved skill to your next message without sending it.

<figure class="doc-screenshot doc-screenshot--narrow">
  <a href="/screenshots/chat-save-skill.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot: Review a skill draft before sharing it (new tab)">
    <img src="/screenshots/chat-save-skill.png" alt="Save as skill dialog showing similar skills and editable instructions for comparing regional revenue with forecasts" width="670" height="734" loading="lazy" decoding="async" />
  </a>
  <figcaption>Keep reusable steps such as the 5% threshold. Remove private details before saving the skill to the project.</figcaption>
</figure>

#### Manage skills

Managers can also choose **New skill**, [**Import skills**](./integrations/agent-context.md#import-skills)
or **Manage skills** in the picker. To edit a project skill, open it and select
**Edit**. Changes apply to the next chat turn and new sandboxes.

Saving changes the revision of every skill in the integration. Chat refreshes
unchanged selections from the version you opened. Changes to supporting files
count as edits. Remove or reselect flagged skills before sending.

#### Selected and loaded skills

**Requested** shows your selections. **Loaded** includes skills the assistant
discovered on its own. **Recently used** lists up to three loaded skills.

Queued messages keep their files and skill revisions. If a skill changes or
disappears, remove or reselect it before sending again. If the instructions
exceed the context limit, select fewer skills. Chat keeps rejected requests in
the transcript and excludes them from unrelated follow-ups.

If Chat can’t create the conversation or rejects a selection, it restores the
message to an empty composer. If you’ve started another draft, clear it and
choose **Restore draft** to recover the text, files and skills without sending.
Check the conversation before resending if delivery is uncertain. For other
confirmed rejections before a turn starts, **Retry message** resends the
submission without replacing your newer draft.

#### Skill access and discovery

Each turn combines [project and org skills](./surfaces.md#shared-instructions-and-skills)
with [deployment skills](#ship-deployment-skills-with-your-images). The model sees
names and optional YAML descriptions. It can load the full `SKILL.md` with
`load_agent_skill` even when you cannot read it directly. **Keep secrets out of
skill files.** Deployment rules and tool permissions still apply. Claude Code and
OpenCode settings apply only to sandbox agents.

`GET /api/v1/projects/{pid}/chat-skills` lists sources, revisions, runtime
requirements and access flags. It omits instructions and sandbox paths.
Missing, potentially sensitive and restricted descriptions return `null`.
Duplicate names block both the catalog and chat turns until you rename or
disable a conflicting source.

For conversation `/messages` or `/stream` requests, pass each skill’s
`ref` and `revision` from the catalog in the top-level `skills` array.
Hub resolves the name and records it with the pin in the transcript.
Explicit selection and skill metadata in transcripts and streams require
`integration.read`. Automatic discovery works without this grant.

When `access.can_read` is true, use the returned `ref` with
`GET /api/v1/projects/{pid}/chat-skills/{ref}` to read the current instructions.
The server rechecks your permissions and clearance after loading integrations.
Project members can read project skills, project managers can also read inherited
skills, and super admins can read deployment skills. Token grants can further
restrict access. Manual edits require `integration.manage` and do not grant
the assistant permission to edit skills.

List reference paths in `SKILL.md`. The model can request one text file with
`load_agent_skill` by passing the skill name and a `path` such as
`references/metrics.md`. The hub checks your read access and the turn’s
revision on every request.

The catalog’s `runtime_warnings` flag assets that require a sandbox and
imported scripts that cannot run. A `script_execution` requirement grants
no permission.

#### Review an assistant edit

As a project manager, [enable updates](./integrations/agent-context.md#chat-updates) for the
integration that owns the skill. Then ask Chat for a specific change, such as
“Update the revenue-reports skill to use fiscal quarters and label the currency.”
Org and deployment skills are read-only in Chat.

Check the source, reason, and full `SKILL.md` diff (up to 64 KiB per file).
The change affects everyone in the project. Choose **Reject**, **Edit**, or
**Approve update**. After editing, select **Review changes** to see the new diff.
Approval applies once to the exact text shown. Editing keeps the original deadline.

<figure class="doc-screenshot">
  <a href="/screenshots/chat-skill-review.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot: Review a proposed skill update (new tab)">
    <img src="/screenshots/chat-skill-review.png" alt="Proposed change to revenue-reports replacing monthly grouping with fiscal quarters and adding currency labels" width="759" height="392" loading="lazy" decoding="async" />
  </a>
  <figcaption>Check which integration and version the proposal changes before you reject, edit, or approve it.</figcaption>
</figure>

The skill catalog marks eligible skills with `access.chat_writable`. Only
the conversation owner with both `integration.read` and `integration.manage`
can view or answer a review. With fewer grants, transcripts and streams
show the permission status but omit the diff and proposal reason.

Answer requests at `POST /api/v1/projects/{pid}/conversations/{cid}/permissions/{rid}`.

- For tools, send `{"type":"tool","decision":"allow"}`. Use `deny` to refuse
  or `always` to remember consent when offered.
- For skill updates, send `{"type":"skill_update","decision":"approve","review_id":"…"}`.
  Use `reject` to decline. For `edit`, include the full replacement `content`,
  then review the new diff and approve it with its new `review_id`.

Chat rechecks access, opt-in, and the integration revision before saving. If the
skill changes or disappears, request a fresh proposal. Stopping before publication
cancels the change. Once publication starts, Stop can only prevent further work.

Chat shows the saved version and refreshes the catalog. The model can load the
updated skill in the same turn. Both files stay in the private conversation.

### Ship deployment skills with your images

Ship the same skill tree at the same absolute path in the hub and sandbox images.
Set `MARIMOHUB_SKILLS_DIR` to that path on the Node hub. At startup it indexes
each `SKILL.md` for all project chats. The 16-skill limit applies per integration.

For `anomaly-detection/seasonal-spikes/SKILL.md`, the model receives the name
`seasonal-spikes` and its sandbox directory. Use 1–64 lowercase letters, digits
or hyphens for the name. Each manifest can be up to 64 KiB. Keep scripts and
references in the skill folder.

From the repository root, set `SKILL_TREE` to your skills folder and export
`HUB_IMAGE` and `SANDBOX_IMAGE` with your base image references.

```sh
for target in hub sandbox; do
  docker build -f examples/deployment-skills/Dockerfile \
    --build-arg HUB_IMAGE --build-arg SANDBOX_IMAGE \
    --target "$target" -t "my-$target:skills" "$SKILL_TREE"
done
```

Deploy both images. In a live edit session, `execute_shell` can run bundled
scripts. For scripts that use relative paths, `cd` to the skill directory first.

## Proxy contract

The proxy exposes the OpenAI endpoints marimo needs. Each requires a bearer
session token. The hub authenticates upstream requests.

- `POST /api/ai/v1/chat/completions` — forwards to the upstream, using Converse
  for Bedrock Claude and SSE for `stream: true`. The hub resolves `model` against
  the configured allowlist.
- `POST /api/ai/v1/responses` — forwards requests to the upstream Responses API.
  The provider and model must support Responses. There is no Converse translation.
- `GET /api/ai/v1/models` — lists allowed models, or the default if no allowlist is set.

The Bedrock Claude bridge supports:

- Text in `system`, `developer`, `user`, and `assistant` messages. System and
  developer messages combine into system instructions.
- `stream`, `temperature`, `top_p`, and `stop`.
- Token limits, in precedence order: `max_completion_tokens`, `max_tokens`, then
  `MARIMOHUB_AI_MAX_TOKENS`. The configuration supplies a default, not a hard cap.

The bridge ignores other fields, tool messages, tool calls, and non-text content.
Tool-dependent clients, including OpenCode agents, need a provider with tool support.

Request bodies have a 10 MB limit, including embedded files. Larger requests receive
HTTP `413` before reaching the provider.

Other OpenAI endpoints, including embeddings and images, are not exposed.

## What the user can override

The injected config sits at the user-config tier, so a user who explicitly sets
`[tool.marimo.ai]` in their own `pyproject.toml` still overrides it — a deliberate
bring-your-own-key escape hatch. With managed AI **off** (`MARIMOHUB_AI_BACKEND=none`),
the assistant only works for users who supply their own key in marimo's settings.

[OpenCode](./surfaces.md#opencode-ai-providers) uses the same proxy through a
temporary `marimohub` provider. Project `opencode.json` files and `/connect`
providers can override it. The token expires at the configured TTL. Restart
OpenCode to get a new token.
