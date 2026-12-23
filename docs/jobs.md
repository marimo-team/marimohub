---
description: Run notebooks headlessly on a cron schedule or on demand, with a durable run history.
---

# Notebook jobs

A **job** runs saved notebook source on a schedule or on demand from the UI, API,
or CLI. Each run stores its status and rendered output separately from the notebook.

## Enabling jobs

Jobs are **off by default**. Set `MARIMOHUB_JOBS=on` to enable the job API and
UI, the Node maintenance scheduler or Cloudflare `scheduled()` handler, and the
`job.*` [project alert](./project-alerts.md) kinds. While off, the jobs routes answer
`404`, `GET /api/v1/capabilities` reports `jobs.available: false`, the UI hides
its entry points, and stored job definitions and run history are left untouched
so the feature can be turned back on without loss.

## App-consumer execution and history

Editors configure two independent settings in **New job** or **Edit job**, or through the API:

| Setting                                                    | Default | Effect                                                                                                                                              |
| ---------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Allow app users to run this job** (`consumer_execution`) | Off     | Lets authorized app users start runs.                                                                                                               |
| **Run history** (`consumer_history`)                       | Private | Limits history to the person who started the run and editors. Shared also exposes summaries and completed parameters to other authorized app users. |

Disabling app execution does not change history sharing.

To start a consumer run, a scoped token needs `job.trigger` and either
`app.read` or `project.read`. Use the `run` preset for both grants.
Editors can start runs with `notebook.write` alone.

Shared history shows run and source IDs, status, who started the run,
timestamps, tags, metadata, and completed parameters. Only editors and the
person who started the run can see active parameters, the sanitized failure
message, or rendered output.
Tags filter history and never grant access.

The hub checks current project and notebook access on every request.
Sharing changes apply to future reads. Deleted notebooks are unavailable.

To reuse completed inputs, submit their parameters to the current job.
The new run records the current caller and source version. It continues after the
initiating visit closes. Applications own progress displays; external links grant no external access.

## Triggering jobs from an app

App code can run opted-in jobs as the signed-in visitor with the `marimohub.jobs` helper.
It needs no API token. It works in published apps with proxy exposure and browser SSO or
development sign-in.

```python
from marimohub.jobs import Jobs

jobs = Jobs()
job_id = "job-7h2k9qm4xz7rp3w8"
run = jobs.trigger(job_id, parameters={"value": "42"}, tags={"app": "demo"})
active = jobs.list_active_runs(job_id)
page = jobs.list_project_runs(tag_key="app", tag_value="demo", limit=20)
```

Create `Jobs()` inside each visitor's session. The job must have `consumer_execution` on.
[Jobs from app code](https://github.com/marimo-team/marimohub/blob/main/development_docs/app-jobs.md)
lists the methods and the credential rules.
[`examples/app-jobs/`](https://github.com/marimo-team/marimohub/tree/main/examples/app-jobs) is a
complete app.

## Project jobs

Open **Jobs** in the project sidebar. **Runs** shows recent attempts across
notebooks. Combine **Mine** with **Active**, **Failed**, or another status.
Use **Filters** to match an exact user ID or a case-sensitive tag key and
value. A user ID replaces **Mine**.

Select a job name to inspect an attempt. Browser **Back** restores your
filters and position. Each refresh checks up to three pages, starting with
the newest runs. The selected attempt stays visible if it still matches.
Use **Load more runs** to find older retries, even after an empty page.

On the **Jobs** tab, search by name and open a job’s menu to edit or
duplicate it. **Refresh** returns the list to the first page. Your draft
stays open when the list refreshes. Scheduled times use each job’s time
zone. Capacity limits can delay the start.

- **Pause schedule** keeps history and allows manual runs.
- **Duplicate** copies parameters, retries, timeout, and overlap settings
  into a private draft. Scheduling, app execution, and alerts start off.
- **Delete job** removes the job and its run history.

## Create a schedule

1. Open project **Jobs**, select **New job**, and choose a notebook. You can
   also select **New job** from a saved notebook’s title menu.
2. Name the job. For a weekday report at 09:00 in Berlin, choose **Weekdays**,
   set **Time** to **09:00**, and search for **Europe/Berlin**.
3. Compare the next five occurrences in Berlin and your local time zone.
   The preview refreshes as each time passes.
4. Enter defaults as one `key=value` per line or [define typed inputs](#typed-job-inputs).
   Select **Create job**.

Repeated times run once, on the first pass. Missing times shift forward by the
clock change. In Berlin, 02:30 becomes 03:30 on the spring transition day.
Queue delays, overlap rules, and catch-up can affect dispatch. The reference
Workers deployment checks every five minutes and can miss intervening occurrences.

To edit a job, open **Jobs & schedules** from the notebook title menu. Expressions
outside the presets open unchanged in **Custom cron**. If a saved schedule
can’t be previewed, you can still edit other settings.

If a refresh fails temporarily, your draft stays open with **Save** disabled.
Select **Retry refresh** to check access again and keep your edits.
If another editor saved first, **Reload saved job** replaces your draft with
their version. If the job changes during deletion confirmation, the dialog
closes so you can review the updated job before deleting it.

<figure class="doc-screenshot doc-screenshot--narrow">
  <a href="/screenshots/job-schedule.png" target="_blank" rel="noreferrer" aria-label="Open full-size screenshot: New job form with a weekday schedule at 09:00 in Berlin (new tab)">
    <img src="/screenshots/job-schedule.png" alt="New job form with a weekday schedule at 09:00 in Berlin" width="670" height="908" loading="lazy" decoding="async" />
  </a>
  <figcaption>When Berlin enters daylight saving time, 09:00 in Berlin shifts from 01:00 to midnight in Los Angeles.</figcaption>
</figure>

## Typed job inputs

In **New job** or **Edit job**, choose **Define typed inputs**. Existing defaults
start as text fields. Add a key and open **Input settings** to choose a type,
set bounds or choices, and mark a field as required. **Remove input rules**
returns to free-form editing and keeps your values.

Use **Omit** to leave out an optional text field or **Send empty** to pass
an empty string.

In the API, `parameters` holds string defaults and `parameter_schema` validates
both defaults and run overrides.

```json
{
	"name": "Forecast",
	"parameters": { "region": "Europe", "weeks": "0", "publish": "false", "note": "" },
	"parameter_schema": {
		"unknown_keys": "reject",
		"fields": {
			"region": {
				"type": "choice",
				"label": "Sales region",
				"help": "Select a market for the forecast.",
				"required": true,
				"choices": ["Europe", "North America", "Asia Pacific"]
			},
			"weeks": { "type": "number", "min": 0, "max": 52 },
			"publish": { "type": "boolean" },
			"note": { "type": "string" }
		}
	}
}
```

Use the same fields with REST or MCP `create_job`. For `mohub jobs create` and
`mohub jobs update`, pass each JSON object to `--parameters` or `--parameter-schema`.
To remove rules and keep defaults, PATCH with `{"parameter_schema": null}`.

Scheduled runs and manual triggers use the saved defaults. Supplying `parameters`
**replaces the whole map**. For example, `jobs.trigger(job_id, parameters={"region": "Europe"})`
passes only `region`. Passing `{}` fails here because `region` is required.

You can define up to 32 fields and supply up to 32 values. An omitted field
doesn't count toward the value limit. Extra keys are allowed unless `unknown_keys`
is `"reject"`. Each field can have a `label` (120 characters), `help` (500 characters)
and `required`. Required fields need nonempty values in both defaults and overrides.

| Type      | Accepted strings                                                                                            |
| --------- | ----------------------------------------------------------------------------------------------------------- |
| `string`  | Preserves whitespace. Optional text can be empty.                                                           |
| `choice`  | Exact match from 1–50 distinct, nonempty, single-line choices of up to 128 characters each.                 |
| `boolean` | `"true"` or `"false"`.                                                                                      |
| `number`  | Finite decimals, including exponents. Bounds are inclusive. Nonzero values that round to zero are rejected. |

Numbers use JavaScript precision and `String(number)` formatting. For example,
`"1.50"` becomes `"1.5"` and `"-0"` becomes `"0"`. A `string` field preserves
the original digits in the stored job and run.

Keep secrets out of rules and values. Project members with access to the job or
its run history can read them.

## How it works

- **A job belongs to one notebook.** Choose **Manual only** to run on demand.
  For scheduled runs, select an hourly, daily, weekday, or weekly preset, or
  enter a five-field cron expression and an IANA time zone.
- **Runs pin notebook source and [Studio views](./persistence.md#studio-views).**
  Each run uses a fresh sandbox. Git-synced notebooks copy the complete workspace
  from the pinned version. Local notebooks use that version's entrypoint,
  `pyproject.toml` and saved Studio views. Other workspace files reflect their
  values when execution starts. Runs pinned before a folder entered version
  history omit that folder. HTML and logs belong to the run and never advance
  the notebook version.
- **Read parameters with `mo.cli_args()`.** The hub stores values as strings
  and passes each as one shell-quoted `--key=value` argument after `--`.
  marimo converts numeric and boolean strings even for `string` and `choice`
  fields. For example, `mo.cli_args().get("code")` returns `1` for `"001"`,
  and `"false"` becomes Python's `False`.
- **Node dispatches from the maintenance replica.** The replica running
  `MARIMOHUB_RUN_MAINTENANCE=true` evaluates schedules every
  `MARIMOHUB_JOBS_TICK_SECONDS`, dispatches queued runs under the concurrency
  caps, enforces run deadlines, and prunes old runs. Without that replica, a
  Node deployment accepts jobs but leaves manual triggers queued. The Cloudflare
  reference deployment instead dispatches from its platform `scheduled()`
  handler. See [Operations](./operations.md#scaling).
- **Missed and interrupted runs.** Replicas share one claim per job and UTC
  minute. After an outage, the scheduler considers only the latest missed
  occurrence within `MARIMOHUB_JOBS_CATCHUP_WINDOW_SECONDS`. If a previous tick
  claimed a run but stopped before recording it, the scheduler can also finish
  that claim within the window. It keeps the original run ID and decision to
  run or skip.
- **Concurrency.** `MARIMOHUB_JOBS_MAX_CONCURRENT_RUNS` bounds runs holding a
  sandbox across the deployment and `MARIMOHUB_JOBS_MAX_CONCURRENT_RUNS_PER_PROJECT`
  bounds each project's share; further runs wait in the queue, oldest first.
  Per job, the default policy **skips** a scheduled fire while the previous run
  is still active (the skip is recorded in the history); choose "run anyway" to
  let runs overlap.
  If active run records cannot be read, the scheduler pauses new scheduled fires
  and dispatches to preserve these limits. It still enforces deadlines and
  completes finalization for readable runs.
- **Timeouts and retries.** A run becomes `timed_out` after `timeout_seconds`
  (default `MARIMOHUB_JOBS_DEFAULT_TIMEOUT_SECONDS`, capped by `MARIMOHUB_JOBS_MAX_TIMEOUT_SECONDS`).
  If cleanup fails after a timeout, the scheduler holds the slot and retries cleanup
  on each tick. Once cleanup succeeds, the scheduler can retry the run.
  Failed and timed-out runs allow up to `max_retries` attempts after the first,
  with `backoff_seconds` between attempts. Each retry links to the previous run.
- **Retention.** Run records and outputs older than
  `MARIMOHUB_JOBS_RUN_RETENTION_DAYS` are pruned by the Node maintenance cycle;
  the Cloudflare scheduled handler prunes with its fixed 30-day retention.
  Deleting a job removes its history immediately; soft-deleting a notebook or
  project cancels its active runs, and the hard-delete sweep reclaims the rest.
- **Compute image and profile.** A run provisions exactly as a session start
  would: the notebook's [base image](./sandbox-image.md) choice (falling back to
  the deployment default when that image is no longer offered) and its
  [compute profile](./compute.md) when the deployment lets editors override
  (`MARIMOHUB_COMPUTE_PROFILE_OVERRIDE=editors`), else the default profile. The
  applied `image`, `compute_profile`, and `compute_resources` are recorded on
  the run for provenance, like on a session.
- **Audit events.** `job.create`, `job.update`, and `job.delete` land in the
  project [audit log](./operations.md) with the actor; `job.run.trigger` and
  `job.run.cancel` record who started or stopped a run; `job.run.finish`
  records every outcome (status, attempt, exit code, sanitized error code,
  duration), attributed to the manual triggerer or to `system` for scheduled
  runs.

## Run once and review attempts

On the notebook’s **Jobs** page, **Run now** uses saved defaults. Select its
arrow to open **Run with inputs** and override them for one run.
Fill in the typed fields or enter one unique `key=value` per line. These
values replace all defaults. **Use current defaults at submission** picks up
changes made while the dialog is open.

Tags accept a JSON object of strings. Add initial
[metadata](#run-metadata) under **Advanced**. Keep secrets out of these fields.

Select an attempt to get its permalink. **Queue to start** includes retry delays
and ends when sandbox provisioning starts. **Elapsed including provisioning**
measures time from that point. The API does not report execution time separately.
Retry links depend on access, retention and loaded history.

- **Compare** suggests a previous success. Load older attempts for more choices.
  With source access, you can open listed versions. They may omit workspace files.
- **Run again** shows the previous inputs alongside current defaults. The run
  uses the latest saved source and input rules. Replace outdated choices and
  omit disallowed keys before queuing. You can copy tags. Computed metadata
  stays with the original run.
- **Request stop** gives a running notebook [time to respond](#cooperative-stop).
  **Cancel immediately** skips that grace period. Results may be lost.

## Follow a run while it executes

With `MARIMOHUB_JOBS_LIVE_RUNS=on`, editors and the person who started the run can open **Output**
to see cells finish. The tab switches to stored output when available.

The run executes under a marimo server on the sandbox's loopback interface. The
notebook still runs once, reads its parameters from `mo.cli_args()`, and stores
the same HTML output and logs.

Live runs also try to save the final session snapshot and ordered host events
with each attempt. These private files can contain notebook source and outputs.
They expire with the run and are unavailable through the Jobs API and live view.
Each file is limited to 16 MiB. A recording can be incomplete or missing even
when the run succeeds.

Requirements:

- `MARIMOHUB_AUTH_SESSION_SECRET`.
- A compute backend that can reattach to a running sandbox. Cloudflare cannot.
- A sandbox image whose marimo serves the host protocol.

Without a suitable backend or image, the run uses `marimo export html` and
cannot be followed.

A live run differs from other runs:

- A cell that reads standard input fails with `EOFError`. Other runs wait for
  the timeout.
- A notebook that ends its own Python process fails with exit status 2 and no
  output. Other runs wait for the timeout.
- With `MARIMOHUB_COMPUTE_ASSET_URL` set, the stored output loads the marimo
  frontend from that origin. Keep staged versions while you retain run outputs.
  See [Shared marimo assets](./marimo-assets.md).

Limits of the live view:

- It is read-only. Table search, pagination, and other kernel calls do not work.
- Editors can read console output on the **Logs** tab after the run ends.
- Outputs over 4 MiB, and outputs that reference kernel-served files, appear
  only in the stored output.
- Each open view runs one sandbox command per event batch. An API
  replica serves at most eight views of a run.

The live view lasts at most one hour and ends at the run deadline or when
the caller’s credential or entitlement expires, whichever comes first.
The hub checks access and personal access token (PAT) revocation on every
connection, including reconnects. On an open stream, it repeats the check
before sending the next event after 10 seconds.

## Run states

| Status         | Meaning                                                                                |
| -------------- | -------------------------------------------------------------------------------------- |
| `queued`       | Waiting for the scheduler to dispatch it (or for a retry's backoff to elapse).         |
| `provisioning` | A sandbox is being created and loaded.                                                 |
| `running`      | The notebook is executing.                                                             |
| `succeeded`    | Every cell ran; the rendered output is available.                                      |
| `failed`       | A cell raised, the export could not run, or the sandbox could not be prepared.         |
| `timed_out`    | The run exceeded its timeout. Sandbox cleanup can still be pending.                    |
| `cancelled`    | Stopped by its triggerer or an editor. Sandbox cleanup can still be pending.           |
| `skipped`      | A scheduled fire declined because the previous run was still active (`forbid` policy). |

A failed run usually includes rendered HTML showing where execution stopped.
The triggerer and editors can read the sanitized `error.code` and `error.message`
and any [diagnostic summary](#diagnostic-summaries). Only editors can read raw logs.

Applications can read run status through the API and recover active runs after
reconnecting. Closing a browser or app session does not cancel accepted runs.
`queued` means waiting; no queue position or start-time estimate is available.

## Queue admission and capacity

`MARIMOHUB_JOBS_MAX_QUEUED_RUNS_PER_JOB` sets each job's manual admission
threshold on Node: a positive integer, default 20. All API replicas must use
the same value. Capabilities expose it as `jobs.max_queued_runs_per_job`.

Admission counts all queued runs for the job, including schedules and retries.
Scheduled fires and automatic retries can exceed the threshold. There is no
project-wide queue limit. Lowering the threshold preserves accepted runs.

Across replicas, the hub admits one manual submission at a time per job.
Retry with the same `Idempotency-Key` to retrieve an already accepted run.

- **503 `SERVICE_UNAVAILABLE`** — The hub cannot verify the project's active runs
  or the submission waited more than about five seconds for the job claim.
- **429 `RESOURCE_EXHAUSTED`** — The queue reached its threshold or a caller without
  notebook write access already has three queued or running runs for this job.

Separate deployment and project caps bound provisioning and running runs;
accepted excess stays queued. Dispatch selects eligible runs oldest first and
skips saturated projects, without reserving a share for each project.
The `forbid` policy applies only to scheduled fires.

### Node configuration for 100 runs

Set these variables on every Node replica:

```sh
MARIMOHUB_JOBS=on
MARIMOHUB_JOBS_MAX_QUEUED_RUNS_PER_JOB=100
MARIMOHUB_JOBS_MAX_CONCURRENT_RUNS=100
MARIMOHUB_JOBS_MAX_CONCURRENT_RUNS_PER_PROJECT=100
```

Use durable shared storage and enable `MARIMOHUB_RUN_MAINTENANCE=true` on the
designated maintenance replica. Keep dispatch under the maintenance lease.

Set `timeout_seconds: 14400` on jobs that need four hours. The default remains
1800 seconds (30 minutes); 14400 is the ceiling. Timeouts start at dispatch,
include provisioning, and exclude queue waiting.

This configuration accepts 100 submissions to an empty job before a scheduler
tick and lets one project use all execution capacity. For multiple projects,
choose a lower project cap to leave capacity for others. See
[Configuration](./configuration.md#jobs) for the defaults.

Production capacity is unmeasured: automated tests use test doubles, and no staged
compute load test was run. Size compute quotas, CPU, memory, and storage throughput
for the intended notebooks before using this configuration in production.

## Who can do what

| Action                            | Consumers (`app-user`, `viewer`)  | `editor`, `manager`, `admin` |
| --------------------------------- | --------------------------------- | ---------------------------- |
| See job definitions               | Yes                               | Yes                          |
| See run history                   | Own runs, or shared history       | Yes                          |
| Open rendered output              | Own runs                          | Yes                          |
| Follow a live run                 | Own runs                          | Yes                          |
| Create, configure, or delete jobs | No                                | Yes                          |
| Trigger a run                     | With `consumer_execution` enabled | Yes                          |
| Stop a run                        | Own runs, with current access     | Yes                          |
| Read raw logs                     | No                                | Yes                          |

Unfiltered live and stored output requires both source access (`project.read`)
and log access (`notebook.write`). Viewers and app users see rendered results,
including charts, without code, console messages, or tracebacks, even on runs
they started. The hub withholds exports it cannot safely filter.

Keep secrets out of displayed results. Raw logs may contain environment
values and tracebacks.

> **Security note.** A run executes the notebook's code with the project's
> resolved [integration secrets](./integration-secrets.md) and federated
> credentials injected — exactly what an app session carries — regardless of
> who triggers it or when the schedule fires. The credentials are attributed to
> the manual triggerer, or to the job's author for scheduled runs. Treat a job
> definition as you would a shared app. Treat run `parameters` from consumers as
> untrusted input: a consumer can send them through the REST API and skip the app's
> controls. Validate every parameter the notebook reads.

## Notifications

With [project alerts](./project-alerts.md) enabled, a job can send
`job.run.failed` (once retries are exhausted) and `job.run.succeeded` events to
the project's alert destinations that subscribe to them. The payload names the
job, run, status, attempt, and sanitized error code.

## MCP

With MCP enabled and `MARIMOHUB_JOBS=on`, agents can list, create, schedule, and run jobs.
Run tools support polling or bounded waits with optional SSE progress notifications.
See [MCP jobs](./mcp.md#run-and-schedule-jobs) for inputs and examples.

## API

The paths below are relative to `/api/v1/projects/{pid}/notebooks/{nid}/jobs`.
HTML and logs return `text/html` and `text/plain` on success. Other responses use the standard envelope.
Job creation and manual triggers accept an `Idempotency-Key`.

| Method   | Path                       | Notes                                                    |
| -------- | -------------------------- | -------------------------------------------------------- |
| `GET`    | `/`                        | List jobs, oldest first, with cursor pagination.         |
| `POST`   | `/preview-schedule`        | Preview up to five occurrences without creating a job.   |
| `POST`   | `/`                        | Create; validates cron/time zone/timeout.                |
| `GET`    | `/{jid}`                   | Read (ETag = `updated_at`).                              |
| `PATCH`  | `/{jid}`                   | Partial update; `null` clears an optional field.         |
| `DELETE` | `/{jid}`                   | Requires `If-Match`; cancels active runs, then deletes.  |
| `POST`   | `/{jid}/runs`              | Run now; body `{ "parameters": {…} }` overrides per run. |
| `GET`    | `/{jid}/runs`              | Run history, newest first, paginated.                    |
| `GET`    | `/{jid}/runs/{rid}`        | One run.                                                 |
| `POST`   | `/{jid}/runs/{rid}/cancel` | Cancel (runs are history; never deleted individually).   |
| `GET`    | `/{jid}/runs/{rid}/html`   | Rendered output, raw `text/html`.                        |
| `POST`   | `/{jid}/runs/{rid}/follow` | Live view during execution.                              |
| `GET`    | `/{jid}/runs/{rid}/logs`   | Captured logs, raw `text/plain`, editor-only.            |

`POST /preview-schedule` requires `notebook.write`. As with create and update,
use recurring five-field cron and an IANA zone, for example
`{ "cron": "0 9 * * 1-5", "timezone": "Europe/Berlin" }`.
The response gives the server time in `evaluated_at` and up to five later UTC
timestamps in `occurrences`. For an enabled job, the catalog’s `next_scheduled_at`
matches the first occurrence at the same evaluation time. An impossible date
such as February 31 yields an empty preview and no next scheduled time.

The CLI exposes the same operations under `mohub jobs`, except `follow`.
To check a schedule without saving a job, run

```bash
mohub jobs preview-schedule --pid "$PID" --nid "$NID" \
  --cron '0 9 * * 1-5' --timezone Europe/Berlin
```

`follow` returns `{ html, expires_at }` for a `running` run with `live: true`.
The HTML embeds a credential scoped to the caller, run, and permitted output.
Use a frame with `sandbox="allow-scripts"` and request a new view before
`expires_at`. If the stream rejects the credential, request a fresh view.
A run that cannot be followed returns 409 with code `RUN_NOT_FOLLOWABLE`.
During startup, retry while the run is still active.

## Run metadata

Triggers accept optional `metadata`, separate from immutable tags and execution parameters.
It is a flat map of strings, finite numbers, and booleans with these limits:

- 32 entries and 8,192 UTF-8 bytes per serialized map or patch.
- Keys match `[a-zA-Z][a-zA-Z0-9_.-]{0,63}`.
- String values contain at most 2,048 characters.

Metadata follows the job's history policy, including shared history. Keep credentials and private diagnostics out of it.
External result references grant no access to their destination.

Set `MARIMOHUB_APP_BASE_URL` to a hub URL reachable from the sandbox to enable execution updates.
The platform installs the bundled client in the job’s Python environment before export.
It supplies a credential limited to the current run and attempt.
The credential remains valid until the execution deadline. Client installation failure stops the job before export.

```python
from marimohub.jobs import Run

run = Run()
run.patch_metadata({"rows": 120, "report": "s3://reports/result.json"})
run.patch_metadata({"obsolete_field": None})
```

Patches merge keys. `None` deletes a key. Concurrent updates preserve independent keys. The last committed patch wins for each shared key.
The server checks the merged map against the same limits.
Finish updates before the notebook exits: terminal runs and expired deadlines reject writes.
Retries inherit the original initial metadata and parameters, without computed results from the previous attempt.

## Diagnostic summaries

Use the [execution client](#run-metadata) to tell the triggerer how to fix a problem.

```python
from marimohub.jobs import Run

if "date" not in columns:
    Run().set_diagnostic_summary("Add a date column to the CSV and try again.")
    raise ValueError("Missing date column")
```

Use nonblank, well-formed Unicode text up to 2,048 UTF-8 bytes. Only tabs and
line breaks are allowed as control characters.

Each write replaces the current attempt’s summary. Writes close when the run
finishes, its deadline passes, or the stop grace period ends, whichever comes
first. Retries start without a summary.

Shared history hides `diagnostic_summary` and `error` from other consumers.
The hub does not redact your message. Never include secrets, raw exceptions,
stdout, or stderr.

## Cooperative stop

Editors can stop any run. People who still have access to the app or notebook
can stop their own runs even after an editor disables consumer execution.
A scoped token also needs `job.trigger` or `notebook.write`. A read-only token
cannot stop a run, even for the person who started it.

Call `jobs.stop(job_id, run_id, grace_seconds=30)`, or send `grace_seconds` to the REST cancel operation.
Grace accepts integers from 1 through 300, capped by the execution deadline.
Without grace, cancellation is immediate. Queued and provisioning runs always cancel immediately.

During grace, the run stays active and exposes `stop_request`. Application code can save partial results before it acknowledges the stop:

```python
from marimohub.jobs import Run

run = Run()
for batch in batches:
    process(batch)
    if run.get_run().get("stop_request"):
        reference = save_partial_results()  # Application-defined external write.
        run.patch_metadata({"report": reference, "saved": True})
        run.acknowledge_stop()
        break
```

Only the application can promise “Stop and keep results” and report save success. Cancellation or acknowledgement does not prove a successful save.
A failed or expired flush must not produce a success message.

- Repeated requests retain the first deadline. An immediate cancellation can end grace early.
- If completion commits first, its result remains unchanged. Otherwise, completion, failure, or timeout resolves to cancellation without retry.
- Acknowledgement preserves committed metadata and rejects later updates. Repeated acknowledgements return the terminal result.

The runner polls once per second and reclaims the sandbox after acknowledgement or deadline expiry.
After a restart, maintenance resumes cleanup on its next tick and retries failed destruction.
The execution timeout remains the bound during a hub outage.

## Configuration

The `MARIMOHUB_JOBS_*` variables and their defaults are listed in
[Configuration](./configuration.md#jobs). On Node, the tuning variables apply only while
`MARIMOHUB_JOBS=on`. Jobs grant editors nothing an edit session does not; unattended cost is
bounded by the caps and timeouts, and a deployment can turn the feature off at any time.

::: tip Cloudflare Workers
The Workers reference deployment reads the same `MARIMOHUB_JOBS` toggle from
its wrangler vars and ticks the scheduler from its five-minute cron trigger, so
schedules finer than five minutes are Node-only, and a run is bounded by the
Workers invocation limits. It ignores the tuning variables and uses their
defaults, except that tick cadence comes from the five-minute platform trigger.
:::
