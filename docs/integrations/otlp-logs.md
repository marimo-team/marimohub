---
description: Export notebook logs over OTLP, configure authentication and connect a project to Grafana Cloud or Better Stack.
---

# Send notebook logs to an OpenTelemetry collector

In your project, open [Integrations](../integrations.md#managing-integrations) → **Add integration** and choose **OpenTelemetry logs**.

Logging integrations export Python `logging` records from notebook code and marimo to an OTLP/HTTP JSON endpoint.
They apply to new editor sessions, app sessions, and job runs, including snapshot restores.
The hub injects a handler that uses only the Python standard library. It does not install packages or change sandbox images.

Create an `otlp_logs` integration with the full logs URL. Set `auth.method` to `none`, `bearer`, `basic`, or `headers`.
Use `headers` for an API key header or a tenant header, such as `X-Scope-OrgID`.
The [configuration reference](#configuration-reference) lists the fields for each method.

```json
{
	"url": "https://collector.example.com/v1/logs",
	"auth": { "method": "bearer", "token": "YOUR_TOKEN" },
	"level": "INFO",
	"service_name": "analytics-notebooks"
}
```

The hub sends the URL unchanged and rejects redirects.
Each `auth.method` except `none` requires HTTPS. Use plain HTTP only for unauthenticated collectors on trusted networks.
Header names must be unique, ignoring case.
Saving fails if a header sets `Host`, `Content-Type`, `Content-Length`, `Connection`, or `Transfer-Encoding`.
The token, the password, and all header values are [secret fields](../integrations.md#secret-fields). They stay hidden after save.
The exporter reads proxy settings only from `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`, in upper or lower case.
It ignores operating-system proxy settings.

**Test connection** sends an empty OTLP request with the configured credentials and no log records.
The request comes from the hub, so a success does not prove that each sandbox can reach the endpoint.

Use the standard Python logging API in notebook code:

```python
import logging

logging.getLogger(__name__).info("Loaded dataset", extra={"rows": 1200})
```

To limit a destination's exports, set `logger_names`:

```json
{ "logger_names": [{ "name": "my_app" }] }
```

`my_app` matches itself and dotted descendants such as `my_app.worker`, but not `my_application`.
Matching is case-sensitive and does not support wildcards. An omitted or empty list exports all eligible loggers.
Level thresholds still apply. The exporter excludes `opentelemetry`, `urllib3`, `requests`, and their descendants.

Each record includes project, notebook, workload, sandbox, integration, mode, and process identifiers.
Logger levels, filters, or disabled propagation in notebook code can prevent export.
Export includes `logging.exception()` records. It excludes `print()`, rich cell output, unlogged cell errors, existing log files, and exporter diagnostics.

Delivery is best effort. Network failures, forced termination, and sandbox destruction can lose logs.
Each destination queues up to 2,048 records per process. A full queue discards new records.
Records larger than 64 KiB are dropped. The exporter reports dropped-record counts on stderr.
Shutdown allows three seconds to drain all destinations.
The exporter does not require OpenTelemetry packages and does not change installed ones.

Fresh Python interpreters and spawned multiprocessing children run the bootstrap, which imports marimo.
This adds startup time, even in processes that do not use marimo.
Forked children do not import marimo again. They start new exporters and do not resend records queued in the parent.

## Grafana Cloud

Open your stack's **OpenTelemetry** details in the Grafana Cloud portal, then set these values:

- `url`: the OTLP endpoint plus `/v1/logs`, for example `https://otlp-gateway-prod-us-east-0.grafana.net/otlp/v1/logs`. The host differs per region.
- `auth.method`: `basic`, with the instance ID as `auth.username`.
- `auth.password`: an access policy token with the `logs:write` scope.

## Better Stack

Create an OpenTelemetry source in Better Stack Telemetry, then set these values:

- `url`: `https://YOUR_INGESTING_HOST/v1/logs`, with the source's ingesting host.
- `auth.method`: `bearer`.
- `auth.token`: the source token.

## Configuration reference

<!--@include: ../partials/integrations/otlp_logs.md-->
