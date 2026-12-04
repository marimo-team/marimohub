<!-- GENERATED from internal/schemas/integrations.yml — do not edit; run `pnpm schemas:generate`. -->

<span style="display:inline-block;width:12px;height:12px;border-radius:9999px;background:#F5A800;vertical-align:-1px"></span> `otlp_traces` · other · config schema v1

::: details OpenTelemetry traces configuration reference

Fields marked 🔒 use an encrypted value or an external reference. API responses never contain the resolved value.

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `destination.type` | `weave`, `otlp` | Yes |  |  |

**`destination.type: weave`**

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `destination.entity` | string | Yes |  | W&B team or user name |
| `destination.project` | string | Yes |  | W&B project for these traces |
| `destination.api_key` 🔒 | string | Yes |  | Forge API key for the destination project |
| `destination.url` | string |  | `https://trace.wandb.ai/agents/otel/v1/traces` | Weave Agents OTLP traces endpoint |

**`destination.type: otlp`**

| Field | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `destination.url` | string | Yes |  | Full OTLP/HTTP protobuf traces endpoint |
| `destination.headers` | object[] |  |  |  |
| `destination.headers[].name` | string | Yes |  | HTTP header name |
| `destination.headers[].value` 🔒 | string | Yes |  | Header value, stored as a secret |
| `destination.resource_attributes` | map&lt;string, string&gt; |  |  | Resource attributes attached to each trace |

:::
