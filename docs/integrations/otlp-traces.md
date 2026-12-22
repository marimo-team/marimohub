---
description: Export project chat turns to Weave or an OTLP collector, configure the endpoint allowlist and manage feedback forwarding.
---

# Trace project chat with OpenTelemetry

The Node server exports one trace per project chat turn, grouped by conversation ID.

1. Add the exact HTTPS traces URL to `MARIMOHUB_CHAT_TRACE_ENDPOINTS` and restart the server. For Weave Cloud, use `https://trace.wandb.ai/agents/otel/v1/traces`. For self-hosted Weave, use its Agents traces URL.
2. Add **OpenTelemetry traces** in organization or project integrations. Select **weave** and enter your W&B entity, project, and API key. For an OTLP/HTTP protobuf collector, select **otlp** and enter its URL, headers, and resource attributes.
3. Send a chat message. In Weave, open **Agents → marimohub.project-chat**.

**Chat feedback.** Thumbs up and thumbs down are saved in the private conversation. Select the same thumb again to clear it. Set `MARIMOHUB_CHAT_FEEDBACK=false` to disable ratings and forwarding.

Weave project members can see the rating and hub user ID for turns exported to `/agents/otel/v1/traces`. Ratings save locally before forwarding. A full queue drops the update, and a disabled or changed integration stops forwarding for that turn. Untraced replies and plain OTLP destinations keep ratings local.

By default, traces include potentially sensitive messages, system instructions, and tool inputs and outputs. For metadata-only traces across all projects, set `MARIMOHUB_CHAT_TRACE_CAPTURE_CONTENT=false` and restart the Node server.

Metadata includes timing, models, token counts, tool names, call IDs, and outcomes. See the [GenAI conventions v0.1.0](https://github.com/open-telemetry/semantic-conventions-genai/tree/v0.1.0).

Weave’s **Top tools** groups loads by skill. Even with content capture off, all destinations receive `gen_ai.tool.name` (for example, `load_agent_skill:analytics`) and `marimohub.skill.name` (`analytics`).

A project integration overrides an organization destination of the same name, even if the project integration is disabled.

If traces are missing, check the endpoint allowlist, credentials, routing fields, and server logs for `chat_trace_export_unavailable`. A full queue can drop traces. `OTEL_SDK_DISABLED=true` disables export.

## Configuration reference

<!--@include: ../partials/integrations/otlp_traces.md-->
