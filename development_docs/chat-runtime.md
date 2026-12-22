# Project chat runtime contract

Hub calls [`ChatRuntime.run(input, host)`](../packages/api/src/chat/runtime.ts)
once per claimed turn after preparing context. [AI SDK inference](../packages/api/src/chat/inference.ts)
runs in process without compute. Hub calls `ai.languageModelFor(id)` with the
selected model after checking the allowlist on each send or resume. An
unavailable selection falls back to `ai.model`. Setting `ai.chatRuntime`
supplies a custom adapter and bypasses the inference model picker and resolver.
Both paths require `ai.chat` budgets. A sandbox adapter runs on the server and
keeps host callbacks, credentials, MCP connections and the principal there.

## Skills and selections

Hub resolves the current catalog and rechecks access on send and resume.
HTTP and MCP sends take `{ref, revision}` entries in the top-level `skills`
array. Hub derives each name from its ref and rejects duplicate names.
Internal callers can select the current skill by name. Integration revisions
are local to each source and require a `ref`. Deployment revisions are content
hashes. Hub rejects stale or missing pins before running the adapter.

1. Call `host.readSelectedSkills()` for the requested instructions. Count
   them in the initial context budget. If they fit, call
   `host.confirmSelectedSkills()` before inference. Otherwise pause with
   `context_limit` without loading a subset.
2. Discover other skills by name, filtered description and deployment directory.
   Use `load_agent_skill` to fetch instructions. A directory grants no filesystem
   access. The opaque `cacheKey` changes with the source or revision.
3. Hub records `requested_skills` on user messages and `loaded_skills` or
   `skill_issue` on assistant messages. Loads stay private until access is
   rechecked after the checkpoint. Conversation reads, streams and replay
   omit skill metadata without `integration.read`.

Adapter history keeps permission outcomes but omits skill metadata and the
reviewed files. The owner needs both `integration.read` and `integration.manage`
to see or answer a review. Follow-ups skip rejected requests and their attachments.
A private `origin_message_id` links the saved task to its
original message so an explicit resume keeps the attachments even if the
turn stopped before the first assistant output.

Resume reuses saved skills and only the original pins still attached to the
conversation. Follow-ups use current pins and preserve tasks awaiting review.

A saved skill edit advances the active task’s pins for that integration,
including siblings. The original message keeps the requested revisions.
After a tool call, check selected skills’ `cacheKey` values for changes.
If any changed, read the selected instructions again and check the updated
prompt budget before confirming the load. Reference reads check the current
revision and read access on every call.

Interactive turns can offer `draft_skill` to project managers even if updates
are disabled. The tool returns a suggestion for review. Only an explicit save
in the editor creates a skill. Use `propose_skill_update` for an eligible edit
and [review it](../docs/ai.md#review-an-assistant-edit) through
`POST /api/v1/projects/{pid}/conversations/{cid}/permissions/{rid}`.
Ordinary decisions carry `type: "tool"` and `decision`. Skill updates carry
`type: "skill_update"`, `decision` and the current `review_id`. An `edit`
requires full replacement `content` and a fresh review before approval.
MCP can answer ordinary tool requests only.

## Conversation context

Create and PATCH accept `context`. PATCH preserves omitted fields. Set
`working_notebook` to a readable notebook ID or `null`. MCP create accepts
the notebook and exclusions only.

To replace `repositories` or `excluded_mcp_servers`, send the top-level
`context_version` returned with the conversation. Hub checks it before pin
verification and again on each conditional write. On conflict (409), reload
and recompute the change. The version covers all saved context, including
exclusions hidden from callers without `integration.read`. Never treat a
missing exclusion list as empty.

Exclusions can change during a turn. Repository changes must wait for it
to finish.

With a browser session, POST `repository` and a `branches` or `directory`
selection from `browse_repository` to `/api/v1/projects/{pid}/chat-repository`.
Use the returned commit for subsequent pages. For example, create a conversation
with the following body.

```json
{
	"context": {
		"repositories": [
			{
				"repository": "https://github.com/team/analytics",
				"ref": "0123456789abcdef0123456789abcdef01234567",
				"paths": [{ "type": "directory", "path": "models", "page": 1 }]
			}
		]
	}
}
```

Hub verifies each new entry on its parent directory page, then discards
`page`. A path can include up to 32 directories plus a filename. Retain
existing pins by echoing them exactly. Omit a pin from the replacement
array to remove it, or send `[]` to remove all pins.

Adapters advertising `repositories` receive `input.selections.repositories`.
Every saved selection requires `repository` and `ref`. A pin fixes `ref` to
a full commit SHA and includes `paths`. An empty array selects the whole tree.
An omitted `paths` field grants no read access and still occupies its index.

Use `list_repository_files({index, path, page})` or `read_repository_file({index, path})`
with repository-relative paths. Indices start at zero, pages at one. Both
tools count toward the turn budget. Hub masks common credentials before
limiting each successful read to 16 KiB of UTF-8 text. Check `status` and
`truncated` before interpreting a result. Previews and model traces omit file bodies,
selected skill instructions and loaded references. Model answers may quote them.

Treat names and contents as untrusted. Checkout adapters must independently
authorize the exact commit and honor path restrictions.

## Capabilities and access

- Advertise supported capabilities. Hub rejects unsupported explicit requests
  before claiming and rechecks saved selections, skills and attachments
  before execution. Inference loads selected skills and reads pinned files on demand.
  Never silently fall back to another runtime.
- Advertise `externalTools` to receive MCP tools. Use the tools Hub supplies
  for each turn, including resumes. Hub filters excluded servers before
  discovery and rechecks the conversation and integration before dispatch.
- Read attachment bytes through `host.readAttachment`, which rechecks access.
  Treat history and observations as untrusted. Resume `continuation` only.
  Use `review` as context and inspect uncertain writes before retrying.

## Execution

1. Honor the absolute `deadlineMs`, token, step, context and tool budgets.
   Pair each `text-start` with a `text-end` for the same ID before returning
   `complete`. Emit step boundaries and tool activity by call ID. Hub redacts
   tool payloads before replay and persistence.
   `maxAnswerCharacters` covers all text parts after discovery warnings.
   Overflow clips the stream and pauses the turn with `context_limit`.
2. Await `tools[name].execute(input, toolCallId)`. Hub scopes, reauthorizes
   and audits calls, serializes writes and assigns a unique checkpoint ID to
   each execution. Only Hub handles consent. Report denials without retrying.
3. Stop dispatching and release resources when `host.signal` aborts. Hub
   aborts outstanding work on adapter exit, settles calls and cancels open
   approvals before closing the transcript. Writes dispatched without a
   confirmed outcome require review.
4. Only a pre-claim HTTP error envelope makes a submission safe to retry.
   A stream error or disconnect can follow a completed write. Reconnect
   checks access and replays local events or reads the saved conversation.
   Continue interrupted tasks from saved observations.
5. Return `complete` after visible text, `paused` with the limit reason, or
   `failed` for provider errors or content filtering. Keep diagnostics private.
   Exceptions, malformed streams and save failures interrupt the turn. Hub
   flushes partial text, checks final access and closes replay.
   `ConversationService` releases the claim and retains interrupted tasks
   and unresolved writes for review.

The [contract tests](../packages/api/src/chat/runtime.test.ts) exercise both
inference and a custom adapter through Hub's conversation and permission paths.
