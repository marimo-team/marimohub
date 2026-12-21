# MO-9150 · OpenCode behind project Chat

**No-go for release.** The Chat contract at `ee94db962` can carry activity,
approvals and an answer. The [editor surface](../../../../docs/surfaces.md)
shares mutable files, credentials and network access with the notebook.
Chat needs a dedicated worker with a private control API, OS isolation and
Hub authorization for every shared write.

## Reproduce

Use Apple silicon, Node 26, npm, installed pnpm dependencies, `/usr/bin/git`
and `/usr/bin/sandbox-exec`. From the repository root, fetch the pinned binary
and run the opt-in suite. Only package acquisition needs network access.

```sh
mkdir -p .context/tmp/oc-pinned
(
  cd .context/tmp/oc-pinned &&
  npm pack opencode-darwin-arm64@1.18.17 --ignore-scripts &&
  tar -xzf opencode-darwin-arm64-1.18.17.tgz package/bin/opencode package/package.json
)
PATH="$PWD/.context/tmp/oc-pinned/package/bin:$PATH" MH_SPIKE_EXPECT_VERSION=1.18.17 \
  pnpm --dir packages/api exec vp test run --reporter=verbose --silent=false --config spikes/opencode/vite.config.ts
pnpm --dir packages/api exec tsrs --noEmit -p spikes/opencode
```

For installed 1.14.24, omit the PATH and version assignments. Expect 13 tests,
six activity events in the main turn and two approval decisions. The spike
lives outside `src` and adds no product setting or route.

Use synthetic fixtures only. Each turn gets a fresh home and Git directory
under `.context/tmp`, ephemeral loopback ports and a password-protected server.
The macOS profile limits user-directory reads, writes and network access.
It assumes a trusted host and does not isolate all system files, IPC or processes.

## HTTP proof and limits

The [test](chat.test.ts) uses the web client's `DefaultChatTransport` request
shape against the unchanged [Chat routes](../../src/routes/conversations.ts)
in an in-memory Hub. It sends only `content` to `POST …/stream`. The route
accepts attachments but has no repository field. The [fixture adapter](fixture.ts)
supplies the pinned Git fixture before calling OpenCode. This proves runtime
and HTTP compatibility. Browser rendering, repository selection in the UI and
production runtime wiring remain untested.

The first reader disconnects at an open forecast card without deciding it.
A new `GET …/stream` reader receives the same pending ID and posts both
decisions through `POST …/permissions/{rid}`. It approves the forecast once,
denies notebook creation, and checks both status transitions, six tool events,
the answer and finish. The saved conversation matches and no notebook exists.

OpenCode runs locally. A scripted upstream selects calls and a simulated
external MCP peer answers the forecast. Hub resolves project instructions,
loads the skill, lists the catalog and enforces consent. OpenCode edits
`example.py` pinned by SHA-256. Invalid fixture selections fail before
inference. Private files disappear between turns and failed reads surface
in Chat. Stop rejects late approvals and cancels stalled inference.

## Version and policy

Both Darwin ARM64 releases passed the same checks. The [image](../../../../images/marimo-sandbox/Dockerfile)
pins 1.18.17. Its Linux binary remains unverified. Neither cached sandbox
image contained OpenCode. The [image checks](../../../../images/marimo-sandbox/test-opencode-check.py)
use a stub server. The current [API](https://opencode.ai/docs/build/api) and
[permissions](https://opencode.ai/docs/permissions/) references describe a
different experimental surface. These are the V1 interfaces exercised locally.

**Model tools.** The V1 permission rules govern which tools the model may use.
The test verifies that bash is absent from the model's catalog. Hub checks
each brokered call, including requests made without a consent prompt.

**Control API.** Model permissions do not establish access control for the
server's administrative operations. Keep the password and listener private
to the controller, isolated from users, workers and other tenants. The proof
uses authenticated loopback on a trusted host. It does not demonstrate
production process or network separation. OS restrictions must independently
contain file writes, child processes and egress.

| Interface                                               | Mapping                                                                                                                                                     |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /global/health`, `GET /config`                     | Require the expected version and managed `bash: deny`. A local allow lost to the inline denial. Disabling project config also removed the fixture username. |
| `POST /session`, `POST` and `GET /session/{id}/message` | One session per turn with current context and latest user text. Inspect history and emit the final answer.                                                  |
| `GET /event`                                            | Session-filtered `message.part.updated` events report file operations and errors without file contents.                                                     |
| `permission`                                            | Default deny. Allow private read and edit (also exposes write), deny external directories and bash. The model catalog excludes bash.                        |
| `hub_*`                                                 | Allow broker requests. Hub owns consent and dispatch. Native “ask” has no mapping.                                                                          |
| `POST /session/{id}/abort`                              | Request cancellation before teardown. No guarantee of billing cutoff or rollback.                                                                           |

With project discovery enabled, 1.18.17 returned HTTP 500 in a loose directory
when discovery reached outside the sandbox. Version 1.14.24 loaded the settings.
An empty Git root bounded discovery without relaxing isolation. Chat disables
project config and fails closed if it cannot confirm policy. Two initial pinned
launches exceeded 12 seconds for unknown reasons. Health probes now time out
individually after one second within that window.

## Local cost and release gates

An earlier sample per version measured nine fresh processes and seven Chat
sessions. Session timing starts at adapter entry. Samples overlapped briefly.
RSS excludes children and peak usage. Timings exclude remote provisioning,
repository fetch and inference.

| OpenCode | Spawn to health | Session ready | Main process RSS at health |
| -------- | --------------- | ------------- | -------------------------- |
| 1.14.24  | 890–1164 ms     | 1569–2216 ms  | 277–293 MiB                |
| 1.18.17  | 919–1836 ms     | 1690–2761 ms  | 357–367 MiB                |

1. **Ownership and isolation.** Lease each worker to project, user, conversation
   and turn generation. Restrict egress, plugins, child processes and config
   discovery outside OpenCode. Stage immutable commits and publish reviewed
   diffs through Hub with fresh permission and revision checks.
2. **Credentials and budgets.** The [managed proxy](../../src/routes/ai.ts)
   swaps a signed 60-second fixture token for the upstream key and rejects
   expiry with 401. Replace the dummy notebook claim with chat claims and
   revoke tokens on stop. The main turn made seven requests at 8,192 maximum
   output tokens each. Step and deadline checks passed. Enforce cumulative
   token, context and native tool budgets. Actual spend remains unmeasured.
3. **Compute.** The proof discards each turn with a 45-second child timeout.
   Add resource quotas, idle expiry and an independent orphan reaper. Test the
   Linux image under load.
4. **Recovery and UI.** Verify cross-replica replay, ownership and uncertain
   writes before resuming. Add history, attachments and incremental answers. Verify redaction,
   accessibility and streaming in the browser.
