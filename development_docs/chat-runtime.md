# Project chat runtime contract

Hub calls [`ChatRuntime.run(input, host)`](../packages/api/src/chat/runtime.ts)
once per claimed turn after preparing context. [AI SDK inference](../packages/api/src/chat/inference.ts)
runs in process without compute. Set `ai.chatRuntime` to supply another adapter.
Both paths require `ai.chat` budgets. A sandbox adapter runs on the server and
keeps host callbacks, credentials, MCP connections and the principal there.

## Skills and selections

On send and resume, Hub loads inherited instructions with `loadChatAgentContext`
and combines integration and deployment skills with `resolveChatSkills`.
The adapter receives rules, instructions, project context and skill metadata.
Use `load_agent_skill` for bodies. A deployment directory grants no filesystem access.

- Internal callers select skills by name in `selections.skills`. A name alone
  follows the current catalog. A catalog `ref` fixes the source. To pin an
  integration revision, supply both `ref` and `revision` because versions are
  local to each integration. Deployment revisions are content hashes.
  Hub rejects missing skills, incomplete pins and changed sources or revisions
  before the adapter runs.
- Use the opaque `cacheKey` to identify a skill across turns. It changes with
  the catalog reference or revision. Always load through Hub to check access.
  Hub keeps integration identifiers and configuration out of adapter metadata.
  Inference prompts include only names, filtered descriptions and deployment
  directories.
- `selections.repositories` contains repository and ref pairs. Hub stores both
  selection lists privately with the task. Resume reuses each omitted list,
  including over HTTP and MCP. Supplying a list replaces it. A follow-up uses
  its own selections and leaves a task awaiting review unchanged.

## Capabilities and access

- Advertise supported capabilities. Hub rejects unsupported explicit requests
  before claiming and rechecks saved selections, skills and attachments
  before execution. Inference prompts for selected skills and rejects repository
  checkout. A checkout adapter must authorize and pin the revision through Hub.
  Never silently fall back to another runtime.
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
4. Streaming client disconnects leave the turn running. Reconnect checks
   access and replays local events or reads the saved conversation on another
   replica. Neither path reruns the turn.
5. Return `complete` after visible text, `paused` with the limit reason, or
   `failed` for provider errors or content filtering. Keep diagnostics private.
   Exceptions, malformed streams and save failures interrupt the turn. Hub
   flushes partial text, checks final access and closes replay.
   `ConversationService` releases the claim and retains interrupted tasks
   and unresolved writes for review.

The [contract tests](../packages/api/src/chat/runtime.test.ts) exercise both
inference and a custom adapter through Hub's conversation and permission paths.
