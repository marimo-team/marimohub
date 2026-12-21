# Project chat runtime contract

Hub calls [`ChatRuntime.run(input, host)`](../packages/api/src/chat/runtime.ts)
once per claimed turn after preparing context. [AI SDK inference](../packages/api/src/chat/inference.ts)
runs in process without compute. Set `ai.chatRuntime` to supply another adapter.
Both paths require `ai.chat` budgets. A sandbox adapter runs on the server and
keeps host callbacks, credentials, MCP connections and the principal there.

## Skills and selections

Hub resolves the current catalog and rechecks access on send and resume.
HTTP and MCP sends require `name`, `ref` and `revision` for each entry in
`selections.skills`. Internal callers can supply a name alone to follow the
catalog. Integration versions are local to their source, so a revision
requires a `ref`. Deployment revisions are content hashes. Hub rejects stale
or missing pins before running the adapter.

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
reviewed files. The private transcript retains the full diff. Follow-ups skip rejected requests and
their attachments. A private `origin_message_id` links the saved task to its
original message so an explicit resume keeps the attachments even if the
turn stopped before the first assistant output.

Hub saves skills and `selections.repositories` (repository and ref pairs) with
the task. Resume reuses each omitted list. Follow-ups use their own selections
and preserve any task awaiting review.

A saved skill edit advances the active task’s pins for that integration,
including siblings. The original message keeps the requested revisions.
After a tool call, check selected skills’ `cacheKey` values for changes.
If any changed, read the selected instructions again and check the updated
prompt budget before confirming the load. Reference reads check the current
revision and read access on every call.

## Capabilities and access

- Advertise supported capabilities. Hub rejects unsupported explicit requests
  before claiming and rechecks saved selections, skills and attachments
  before execution. Inference loads selected skills and rejects repository
  checkout. A checkout adapter must authorize and pin the revision through Hub.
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
