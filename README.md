<p align="center">
  <img src="logo.png" alt="Telescope for n8n workflows" width="520">
</p>

# Telescope: observability for self-hosted n8n

Upgrade-safe observability for self-hosted n8n: a small **telemetry sidecar**, an unsigned **Grafana panel plugin** mounted into
stock Grafana OSS, and **importable n8n workflows**. Grafana core is not forked or patched, so upgrading Grafana or n8n means changing an image tag.

Not affiliated with n8n or Grafana Labs.

```
 n8n ──(Error Trigger workflow)──────▶ POST /ingest/error ─┐
 n8n ──(Log Run Telemetry sub-wf)────▶ POST /ingest/run  ──┤   sidecar  ── SQLite (default) / Postgres
                                                           │   :4000        history survives n8n pruning
 sidecar ──(X-N8N-API-KEY, server-side)──▶ n8n /api/v1 ◀───┘   enrichment + execution proxy
 Grafana panel (browser) ──▶ GET /api/executions | /api/stats | /api/n8n/execution/:id
```

| Path | What it is |
| --- | --- |
| `sidecar/` | Node.js + TypeScript + Fastify 5. Stores normalized execution telemetry and exposes the read API and the n8n proxy. |
| `grafana-plugin/` | `@grafana/create-plugin` React panel **Telescope for n8n** (id `n8n-execution-inspector-panel`, unchanged so existing dashboards keep working). |
| `n8n-templates/` | Importable workflows: `global-error-workflow.json`, `log-run-telemetry.json`, `error-group-alert.json` (alerts) and `telescope-replay.json` (replay). |
| `prices/` | `prices.example.json`: copy it to `prices/prices.json` to set or override model prices for *Cost* (optional: prices are also fetched automatically). Mounted read-only into the sidecar at `/prices`. |
| `grafana-provisioning/` | Dashboard provider plus the **n8n Observability** dashboard (also set as Grafana's home dashboard). |
| `dashboards/` | Shareable dashboard JSON for **Dashboards → New → Import** in any Grafana. See [dashboards/README.md](dashboards/README.md). |
| `docker-compose.yml` | n8n, sidecar, Grafana, plus optional `postgres` and `build` profiles. |
| `docker-compose.external.yml` | Only the sidecar and Grafana, for an n8n this project doesn't host, such as n8n Cloud (see *Use with n8n Cloud*). |

## Quick start

```bash
cp .env.example .env                                   # optional; defaults work locally
docker compose --profile build run --rm plugin-builder # builds grafana-plugin/dist (Node 24 in a container)
docker compose up -d --build
```

- n8n: http://localhost:5678 (create the owner account on first visit)
- Grafana: http://localhost:3000 (admin / admin: change it on first login). The home dashboard is **n8n → n8n Observability**.
- Sidecar: http://localhost:4000/health

The ports are published on `127.0.0.1` only, so nothing is reachable from other machines. To open them to your network, set `BIND_ADDRESS=0.0.0.0` in `.env`, but first follow [Before opening it to a network](#before-opening-it-to-a-network). If ports are taken, set `N8N_HOST_PORT`, `GRAFANA_HOST_PORT`, `SIDECAR_HOST_PORT` in `.env`. If you change
the Grafana or n8n URLs, also set `GRAFANA_PUBLIC_URL` (used for the sidecar's CORS allow-list) and `N8N_PUBLIC_URL` (used for "Open in n8n" links).

### Connect n8n

1. **API key** (needed for node-level inspection and duration back-fill). In n8n go to *Settings → n8n API → Create an API key*. Put it in `.env` as `N8N_API_KEY=…`, then run `docker compose up -d sidecar`. The key stays inside the sidecar container and is never sent to the browser.
2. **Global Error Workflow.** Import `n8n-templates/global-error-workflow.json` (*Workflows → Import from file*; the files are also mounted read-only at `/templates` in the n8n container).
   **Publish/activate it.** n8n 3.x refuses to run an unpublished error workflow and logs *"Workflow … is not active and cannot be executed"*.
   Then, in every workflow you want to observe, open *Settings → Error workflow* and select it.
3. **Run telemetry (optional, recommended).** Import `n8n-templates/log-run-telemetry.json` and **publish it**: n8n 3.x will not publish a workflow that calls an unpublished sub-workflow. At the end of a workflow, add an *Execute Sub-workflow* node pointing to it and map:

   | input | value in the calling workflow |
   | --- | --- |
   | `workflow_id` | `{{ $workflow.id }}` |
   | `workflow_name` | `{{ $workflow.name }}` |
   | `execution_id` | `{{ $execution.id }}` |
   | `outcome_tag` | e.g. `ok`, `fallback_triggered`, `high_tokens` (empty: derived) |
   | `token_count` | e.g. `{{ $('OpenAI').item.json.usage.total_tokens }}` |
   | `token_count_estimated` | `true` when that count is n8n's estimate (`tokenUsageEstimate`); empty: the sidecar works it out |
   | `metadata_json` | any object up to 64 KB, e.g. `{{ { customer: $json.customer } }}` |
   | `status`, `failed_node`, `error_message`, `duration_ms` | optional |

   The HTTP node uses *continue on error*, so a sidecar outage never breaks the calling workflow.

The Error Trigger only fires for production executions (trigger, webhook, schedule), not for manual test runs in the editor.

**n8n's own traces (on by default in compose).** n8n sends an OpenTelemetry trace of every production run to the sidecar (`POST /v1/traces`, over the internal Docker network, with `INGEST_TOKEN` as the `x-ingest-token` header). The run is saved as soon as its trace arrives: status, mode, start, end and duration, crashes (with what detected them), retries, the failed node and its error, and per node the items in and out, the model, and the tokens the provider reported. A run is matched by its execution id, so the trace, the error workflow, the run telemetry and the missed-run check all fill in the same row and never save it twice. Runs of helper workflows are skipped with their node runs, as by the missed-run check: telemetry sub-workflows (they post to `/ingest/*`, or are listed in `TELEMETRY_WORKFLOWS`), error workflows (started only by an Error Trigger) and runs in n8n's `error` mode. Normal workflows and normal sub-workflows are saved. When the n8n API cannot be reached, the run is saved and its workflow is checked again every minute; on startup the sidecar also removes stored runs of helper workflows that only a trace reported. Prompts, answers and the webhook request are still read from the n8n API afterwards. The error workflow and the 5-minute missed-run check stay on as backups. To turn tracing off in both n8n and the sidecar, set `TRACES_ENABLED=false` in `.env`. The compose file sets n8n's `N8N_OTEL_*` variables: production runs only, node spans on, `N8N_OTEL_TRACES_INJECT_OUTBOUND=false`, so n8n adds no trace headers to the requests it sends. It also sets `OTEL_TRACES_SAMPLER=always_on`, so a caller's sampling flag cannot drop a run.

4. **Import existing history (optional).** The hooks only see executions that happen after setup. To import the executions n8n still holds:
   ```bash
   docker compose exec sidecar node dist/backfill-cli.js --days 90                    # production runs only
   docker compose exec sidecar node dist/backfill-cli.js --days 90 --include-manual   # also editor test runs
   docker compose exec sidecar node dist/backfill-cli.js --days 90 --webhook-data     # also store their webhook requests
   ```
   Failed runs get their error message and failed node from the n8n API. Re-running is safe, because rows merge by execution id.

### Import the dashboards into an existing Grafana

If you run your own Grafana instead of the provisioned one, import the files in [`dashboards/`](dashboards/) with **Dashboards → New → Import**. The import form asks for the sidecar URL, or for your SQLite datasource. See [dashboards/README.md](dashboards/README.md).

## Use with n8n Cloud

For an n8n this project doesn't host, such as n8n Cloud or a company's own server, use `docker-compose.external.yml`. It runs only the sidecar and Grafana (plus the same optional `postgres` and `build` profiles). The sidecar reads runs from the n8n API over HTTPS. It has its own project name (`telescope-external`) and volumes, so it never touches the data of `docker-compose.yml`, which is unchanged.

### 1. Set these in `.env` first

| Setting | Why |
| --- | --- |
| `N8N_BASE_URL` | Your n8n, without `/api/v1`: `https://name.app.n8n.cloud` or your server's address. Compose stops with a message when it's missing. `N8N_PUBLIC_URL` defaults to it, for the *Open in n8n* links. |
| `N8N_API_KEY` | n8n: **Settings → n8n API → Create an API key**, with the scopes below. It stays in the sidecar; the browser never sees it. |
| `READ_TOKEN` | Always. The read API serves your run data, prompts and answers; set the same token in the panel options. Replay, Compare and the AI judge need it too. |
| `INGEST_TOKEN` | Before `/ingest/*` is reachable from n8n (see below). Add `Authorization: Bearer <token>` to the HTTP Request nodes of the templates. |
| `GRAFANA_ADMIN_PASSWORD` | Grafana's admin password (default `admin`). |
| `REPLAY_WEBHOOK_TOKEN` | Only for Replay: the same value goes in the Replay workflow's Header Auth credential. |

Use long random tokens of letters and digits, for example `openssl rand -hex 24`.

**API key scopes.** The sidecar only reads. The smallest set it needs is:

| Scope | For |
| --- | --- |
| `execution:list` | Listing recent runs: the polling |
| `execution:read` | One run with its data: errors, timing, tokens, the webhook request, the drawer |
| `workflow:list` | Recognising the telemetry, error and Replay workflows |
| `workflow:read` | Workflow names, node types and models |

Scopes are on every plan from n8n 2.14; before that only on Enterprise, and other keys can do everything the account can, so keep the key server-side. If a scope is missing, n8n answers 403 and the sidecar's log and the panel name the scopes to add.

### 2. Start it

```bash
docker compose -f docker-compose.external.yml --profile build run --rm plugin-builder   # build the panel once
docker compose -f docker-compose.external.yml up -d --build
```

Grafana is on http://localhost:3000 and the sidecar on http://localhost:4000, both on `127.0.0.1` unless you set `BIND_ADDRESS`.

**A company server signed by its own CA**: put the CA certificate (PEM) in `./certs` and set `NODE_EXTRA_CA_CERTS=/certs/company-ca.pem` in `.env`. Without it, the sidecar says that n8n's certificate isn't trusted. n8n Cloud needs nothing here.

### What works with polling only

With nothing imported into n8n and nothing public, the sidecar polls every 60 s (`MISSED_RUN_POLL_SECONDS`), and brings in each saved production run once it has finished. This works:

- every run's status, timing, waiting time and workflow, in the table, the stats and the daily totals;
- failed runs with n8n's error message, description and failed node, and error groups (marked fixed, reopened);
- the drawer: node input and output, the AI tab, reviews;
- tokens, tokens per model and cost; the empty-result check;
- the webhook request that started a run (masked), and correlation ids taken from it;
- Replay, Compare and Score, and alerts. These are calls the sidecar makes *to* n8n webhooks, which are public on n8n Cloud.

This doesn't work with polling only:

- **Runs n8n doesn't save.** A workflow set not to save successful runs, or runs n8n deleted before a poll (see below), can only come from the *Log Run Telemetry* call.
- **What only the telemetry call sends**: its own `outcome_tag`, `token_count` and `correlation_id`.
- **Runs within seconds**: a polled run shows up within one poll interval (60 s).
- Manual (editor) test runs are skipped, as always.

### What needs a public HTTPS address

These are calls *from* n8n *to* the sidecar. n8n Cloud can only reach a public address, so put the sidecar behind HTTPS (a reverse proxy or a tunnel) with `INGEST_TOKEN` set. Publish only these paths; the panel's `/api/*` only has to reach your users' browsers.

| From n8n | Sidecar path | Gives |
| --- | --- | --- |
| *Global Error Workflow* template | `POST /ingest/error` | Failures within seconds instead of the next poll |
| *Log Run Telemetry* template | `POST /ingest/run` | Runs n8n doesn't save, and your own outcome tags, token counts and correlation ids |
| n8n's OpenTelemetry traces | `POST /v1/traces` | Items, model and tokens per node. **Tracing on n8n Cloud is untested.** On your own server, set the `N8N_OTEL_*` variables as in `docker-compose.yml`, with your public sidecar URL as the endpoint and `TRACES_ENABLED=true` |

### Rate limits, and runs n8n deletes

- **Rate limits.** n8n 2.47+ can limit API requests per key. On a `429`, the sidecar waits for `Retry-After` plus up to 2 s, and every request waits together. It also slows down before a window runs out (`X-RateLimit-Remaining`). A request that would have to wait more than a minute gives up, and the next poll tries again.
- **Busy periods.** One poll reads at most `MISSED_RUN_MAX_PER_POLL` (2000) new runs. Past that, the next polls read on from the same place in n8n's list instead of skipping the rest. After a restart, the sidecar reads on from where its last poll got to, however long ago. Only the very first poll uses `MISSED_RUN_LOOKBACK_HOURS`.
- **Runs deleted before they are read.** n8n deletes the oldest runs by age or by count. On n8n Cloud, Start and Starter plans keep at most 2,500 runs for 7 days, Pro 25,000 for 30 days, and Enterprise 50,000. When the database is full, only the run's data goes and the record stays. The sidecar warns in the panel, in its log and at `GET /api/polling` when:

  | Warning | When |
  | --- | --- |
  | *n8n may delete runs before they are read* | n8n keeps runs for less than three poll intervals (seen when n8n has deleted runs the sidecar already has) |
  | *Runs may have been deleted from n8n before they were read* | n8n's oldest run started after the sidecar's last poll, for example after the sidecar was off |
  | *Catching up with n8n* | More new runs than one poll reads |
  | *n8n's API rate limit is slowing reads down* | n8n answered `429` recently |
  | *Reading n8n failed* | For example a wrong key, a missing scope, or an untrusted certificate |

  The fix is to poll more often, keep more runs in n8n, or send the runs with the *Log Run Telemetry* call. A warning stays shown for a day after it was last seen.

## What you get in Grafana

- **Executions table**: execution id, workflow, status, outcome tag, failed node, error message, duration, tokens and timestamp. It follows the dashboard time range, sorts by column, filters by status, workflow, outcome and free text, and paginates.
- **Error groups**: one group per error cause and failed node, so the same message from two nodes counts as two problems. The cause is the first line of the error message, plus n8n's error description and error code when there are any, with the values that change from run to run masked. n8n often gives different causes the same short message (`The resource you are requesting could not be found`) and puts the real cause in the description, so these become separate groups: `<message> — <description> (code <code>)`. The code is read from n8n's `httpCode`, `code` (`ECONNREFUSED`, `23505`) or its cause, or sent by a workflow as `error_code`, and isn't repeated when the message already names it. The masking rules run in order on each part:
  1. URLs, emails, UUIDs, timestamps, IP addresses (with port) and hex ids are always masked.
  2. Durations (`30000ms`, `30 seconds`) become `<duration>`.
  3. Quoted **field, property and column names** are kept (`field "email"`, `reading 'name'`, `column "phone"`, `"email" is required`). Other quoted values are masked.
  4. **HTTP status codes** are kept when the text around them says so (`status code 401`, `returned 503`, `404 Not Found`).
  5. **Error codes** are kept: `ECONNREFUSED`, `SQLSTATE 23505`, `error code: 1062`, `E11000`, `ORA-00001`. Data codes such as zip or promo codes are not.
  6. Remaining ids such as `D-412` become `<id>`, and remaining numbers become `<n>`.

  When it's unclear whether a value is an id, it is masked. So `status code 401` and `status code 503`, or `field "email"` and `field "phone"`, stay separate, while `Order 1001 timed out after 30000ms` and `Order 1002 timed out after 30000ms` share a group. Click a group to filter its executions to that cause and node.
  Each group shows whether one item keeps failing or many fail at once, for example `20 failures · 1 item` or `20 failures · 20 items · peak 20/min`. The peak counts failures in a rolling 60-second window, not per clock minute, so 20 failures in the 20 seconds from 12:00:50 show `peak 20/min`. It also shows the top 5 items with their counts, and the first and last time the error was seen. Items are the identifiers the signature masks, such as order and record numbers, mixed ids like `D-412`, UUIDs, hex ids and emails. Durations, sizes, limits, positions, status codes, timestamps and URLs don't count. When no message names an item, the panel shows `—` instead of guessing. Click an item to filter the executions table to it. Items are read from the stored `error_message`, so rows recorded before this feature are covered too.
  When runs carry a **correlation id** (see below), items are counted by it instead, and the message is only the fallback for runs without one. Correlation ids show with a link icon; clicking one lists the group's runs with that id.
  Each group has a **Status**: `open`, or `fixed` after you click **Mark fixed**. A fixed group opens again when it fails after that, and the sidecar can send an alert (see *Alerts*). **Reopen** opens it without an alert.
- **Empty results**: a count of successful runs that returned nothing (see *Empty results* below). Click the tile or the *Empty results* toolbar button to list only those runs. A run whose own tag was kept shows a small marker next to its tag.
- **Replay** tab (comparisons): pick saved AI answers and 2 to 4 variants (models, or another system prompt), confirm the number of model calls, and see the answers side by side with tokens, time and errors, then a **score** against your own reviews (see *Compare* and *Score*)
- **Cost** view, a *Cost* column and the cost in the drawer: tokens per model times the model prices (fetched automatically from LiteLLM's list, or set in your prices file), per run, per workflow and per model, and per comparison (see *Cost*)
- **Inspector drawer** (click a row), loaded live from n8n through the sidecar proxy:
  - every executed node in chronological order, with type, status, duration and a timeline bar; failed nodes expand automatically
  - expandable JSON viewers for each node's **Input** and **Output** (binary data shows metadata only; large lists and items are truncated)
  - an **LLM** tab with prompt, response, model and prompt/response/reasoning/total tokens extracted from AI/LangChain nodes (`tokenUsage`, `tokenUsageEstimate`, OpenAI `usage`, …). See *Token counts* below
  - **Replay** in the LLM tab: send one AI answer's prompt to a model again, with an editable prompt and model, and see the new answer, tokens and time next to the original (see *Replay*)
  - **reviews** in the LLM tab: mark each AI answer **Good** or **Bad**, and save a corrected answer and a note (see *Reviews*). The **Reviewed** filter in the toolbar lists reviewed runs, runs with a good or bad answer, or runs without a review; reviewed runs show a `good`, `bad`, `mixed` or `noted` badge
  - a **Webhook** tab with the incoming request that started the run (method, URL, headers, query, params, body) and a **Copy JSON** button, so the workflow can be re-tested with the same data. It is stored by the sidecar and still works after n8n has pruned the execution
  - a **Telemetry** tab with the stored record (metadata, stack trace, sources, correlation id and where it came from, which steps were empty, and whether the outcome tag was sent by the workflow or set by the sidecar). This tab still works after n8n has pruned the execution.
  - the run's **correlation id** in the header; click it to list every run with that id, whatever its status or error group
  - **Open in n8n** and **Copy ID** buttons

Panel options: *Default view* can also be *Replay* or *Cost*. *Sidecar URL* (the dashboard sets it via the hidden `sidecar_url` constant), *Read token*, *n8n public URL override*, *Default view*, *Workflow filter* (supports `$workflow`), *Default status filter*, *Page size*, *Show summary stats*, *Auto refresh*.

## Sidecar API

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/ingest/error` | Raw Error Trigger item `{execution, workflow}`, an array of them, or the `{trigger, workflow}` variant. Flat overrides (`failed_node`, `metadata_json`, `correlation_id`, …) are accepted. Also `error_code` (else read from n8n's error) |
| `POST` | `/v1/traces` | n8n's OpenTelemetry traces (OTLP over HTTP, protobuf or JSON, optionally gzip). Protected by `INGEST_TOKEN` like `/ingest/*`. `404` when `TRACES_ENABLED=false` |
| `HEAD` | `/v1/traces` | n8n's startup check of its trace endpoint: `200` (no token needed, no data), `404` when `TRACES_ENABLED=false` |
| `POST` | `/ingest/run` | `workflow_id` or `workflow_name`, plus `execution_id` (required), `status`, `duration_ms`, `failed_node`, `error_message`, `error_description`, `error_code`, `outcome_tag`, `token_count`, `token_count_estimated`, `metadata_json`, `error_description`, `correlation_id`, `retry_of`, `started_at`, `finished_at`. Accepts arrays of up to 500. |
| `GET` | `/api/executions` | `from`, `to` (ms or ISO), `status`, `workflow`, `outcome_tag` (comma lists), `error_signature`, `failed_node` (exact; empty value = no failed node), `error_item` (exact message item from `top_items`), `correlation_id` (exact), `empty_result=true` (only runs with an empty result), `q` (also searches correlation ids), `limit` (≤1000), `offset`, `reviewed` (`true`/`false`), `review_verdict` (`good`/`bad`) |
| `GET` | `/api/executions/:id` | One stored record, with `trace_nodes` (node runs from n8n's trace: items in/out, model, tokens, error) |
| `GET` | `/api/executions/:id/webhook` | The stored, redacted webhook request of an execution (404 when none was captured) |
| `GET` | `/api/stats/daily` | Daily totals per workflow (UTC days): `runs`, `failures`, `empty_results`, `total_duration_ms`, `total_wait_ms`, averages with and without waiting, `tokens`, `tokens_estimated`, and `source` (`detail`: from the detailed rows, `daily`: saved after they were pruned). `from`, `to`, `workflow` |
| `GET` | `/api/stats` | Counted like n8n Insights (see *Counting runs*; `all_runs=true` counts every run). Totals, `not_counted` (`manual`, `sub_workflow`), `avg_duration_ms` (with waiting) and `avg_active_duration_ms` (without), `waiting_runs`, `wait_unknown_runs`, `empty_result_count`, by status, by outcome, per workflow, error groups per signature and `failed_node` with `first_seen`, `last_seen`, `peak_per_minute`, `distinct_items` (`null` when no run has an item), `top_items` (`item`, `count`, `kind`: `correlation` or `message`), `unidentified_count` (`from`, `to`, `workflow`) |
| `GET` | `/api/executions/:id/reviews` | The run's reviews: `node_name`, `run_index`, `verdict` (`good`, `bad` or null), `corrected_answer`, `note`, and the saved (masked) `prompt`, `answer` and `model` |
| `PUT` | `/api/executions/:id/reviews` | Saves the review of one AI answer: `node_name`, `run_index`, `verdict`, `corrected_answer`, `note` (at least one of the last three). The prompt and answer are copied from n8n; `prompt`, `answer` and `model` in the body are used only when n8n no longer has the run |
| `DELETE` | `/api/executions/:id/reviews` | `node_name` and `run_index` delete one review; neither deletes all of the run's reviews |
| `GET` | `/api/replay/status` | `enabled`, and the `reason` when replay is off (`REPLAY_WEBHOOK_URL`, `REPLAY_WEBHOOK_TOKEN` or `READ_TOKEN` missing) |
| `GET` | `/api/executions/:id/replay-source?node_name=&run_index=` | The AI step's `system_prompt`, `user_prompt`, `model`, `provider`, `original_answer`, `original_tools` and `source` (`n8n`, or `masked_copy` from a review when n8n no longer has the run), with `notes` to show. For an agent with saved tool calls, `tool_data`: its tools (with their read/write label), the saved calls (masked) and `estimated_calls` |
| `POST` | `/api/replay` | `execution_id`, `node_name`, `run_index`, and optionally an edited `provider`, `model`, `system_prompt`, `user_prompt`. Through the Telescope Replay webhook: one model call, or for an agent with saved tool calls up to `estimated_calls`, each tool call answered from the saved responses (no tool is run). Returns the `answer`, `input_tokens`, `output_tokens` (all calls), `duration_ms` or `error`, `tool_mode` (`agent`, `no_tool_data` or null) and `agent` (`status`, `model_calls` and each `tool_calls` entry), and saves the replay masked. `409` while replay is off |
| `GET` | `/api/workflows/:id/tools` | The workflow's agent tools as saved from its runs, with the automatic read/write label, its reason, and yours |
| `PUT` | `/api/workflows/:id/tools/:tool/kind` | `{ "kind": "read" \| "write" \| null }`: your label for a tool (null goes back to the automatic one) |
| `GET` | `/api/executions/:id/replays?node_name=&run_index=` | Saved replays (masked), newest first |
| `GET` | `/api/reviews?verdict=&limit=` | Every review, newest first (the answers a comparison is made of) |
| `POST` | `/api/comparisons/plan` | `cases` (`execution_id`, `node_name`, `run_index`) and 2 to 4 `variants` (`provider`, `model`, optional `system_prompt` and `label`). Optional `baseline` (default true): agent comparisons include the original model as a variant. Calls no model: returns `calls` (an upper bound when `estimated`), `max_calls`, `within_limit`, `baseline`, and for each case whether it has a prompt, where it comes from, its `tool_mode` and `calls_per_variant` |
| `POST` | `/api/comparisons` | The same body plus `name` and `confirm_calls`, which must equal the number of calls. `409` when it doesn't, when the calls are over `REPLAY_MAX_CALLS`, or while replay is off. Starts the calls in the background (`202`) |
| `GET` | `/api/comparisons` | Saved comparisons, newest first, with `status` (`running`, `done`, `interrupted`) and `calls_done` / `calls_planned` |
| `GET` / `DELETE` | `/api/comparisons/:id` | One comparison with its `replays` (one per case and `variant_index`); delete removes it and its replays |
| `GET` | `/api/polling` | How reading n8n goes: `last_poll_at`, `backlog`, `n8n_keeps_ms` (about how long n8n keeps runs, when seen), `rate_limit` and `warnings` (`deleted_before_read`, `short_retention`, `behind`, `rate_limited`, `poll_failed`) |
| `GET` | `/api/prices` | Your prices file as read (`path`, `loaded`, `currency`, `error`, `prices`, `updated_at`) and `auto`: the automatic prices (`enabled`, `used`, `fetched_at`, `checked_at`, `model_count`, `error` of the last download, `note`) |
| `POST` | `/api/prices/refresh` | Downloads the automatic prices now and returns `ok`, `updated`, `error`, `changed` and `prices`. Needs `READ_TOKEN` to be set (409 otherwise, and when `PRICES_AUTO_UPDATE=false`) |
| `GET` | `/api/cost` | `from`, `to`, `workflow`. Cost of the counted runs: `workflows` (runs, input/output tokens, `cost`), `models` (calls, tokens, `price`, `cost`) and `total`. `cost` is null for a model without a price; `estimated` marks costs from estimated tokens, `price_estimated` costs at the earliest known price; `complete` is false when some model has no price. Each `price` has `source` (`file` or `auto`), `since` and `updated_at`. Runs are priced as of their hour |
| `GET` | `/api/executions/:id/cost` | The run's cost per model. Each row of `/api/executions` also has `cost` (null without tokens per model) |
| `GET` | `/api/comparisons/:id/cost` | The cost of each variant's replays, of the AI judge's calls, and the total |
| `GET` | `/api/comparisons/:id/score` | Each variant's `exact`, `blind` and `judge` tallies (`hits` of `n` examples), the reference set (`references`), `best` per method (null on a tie or with no examples) and the judge's progress |
| `GET` / `PUT` | `/api/comparisons/:id/blind` | The answers to rate blind, shuffled under opaque `token`s with no model names; `PUT` `{token, rating: "good"|"bad"|null}` saves or removes your rating |
| `POST` | `/api/comparisons/:id/judge/plan` | `provider`, `model`. Calls nothing: returns `calls` (answers with a reference × their variant answers), `max_calls`, `without_reference` |
| `POST` | `/api/comparisons/:id/judge` | The same plus `confirm_calls`, which must equal the count. Runs the AI judge in the background (`202`); its verdicts are stored apart from your ratings |
| `GET` | `/api/error-groups/state` | Every error group's `status` (`open`/`fixed`), `fixed_at`, first and last seen, and alert state; `alerts` says whether alerts are on |
| `PUT` | `/api/error-groups/state` | `error_signature`, `failed_node`, `fixed` (true: mark fixed; false: open again, no alert) |
| `GET` | `/api/n8n/execution/:id` | Calls `GET ${N8N_BASE_URL}/api/v1/executions/:id?includeData=true` with `X-N8N-API-KEY` server-side and returns a normalized inspection. `?raw=true` adds the raw payload. |
| `GET` | `/health` | DB status, whether n8n is configured, enrichment queue length, whether the missed-run poll is on |

**Reviews.** In the drawer's LLM tab, each AI answer (one LLM call: a node's run) can be marked good or bad, with a corrected answer and a note. A verdict alone is saved at once; with the correction form open, **Save review** saves everything. When a review is saved, the sidecar copies that answer's prompt, response and model from n8n's own data (what the browser sends is used only when n8n no longer has the run), masked as described under *Privacy*. The copy is kept as it was: editing a review changes the verdict, correction and note only. **Reviewed runs are kept until their reviews are deleted**: the retention pruning skips them and their webhook request, and the drawer shows their saved prompt and answer after n8n has deleted the execution. Deleting a run's last review lets the next pruning remove it. `/api/executions?reviewed=true` (or `false`) and `review_verdict=good|bad` filter by review; a run with both a good and a bad answer matches both.

**Privacy.** Before a prompt, answer, corrected answer or note is saved, the sidecar masks:
- emails, as `[email]`;
- phone numbers, as `[phone]`: numbers starting with `+`, in brackets or grouped (`555-123-4567`), and any 7–15 digits after words such as `phone` or `call`. Dates, times, amounts and plain ids are left alone;
- card numbers, as `[card]`: 13–19 digits that pass the card checksum, so order numbers stay;
- secrets, as `[REDACTED]`: API keys, bearer tokens, JWTs, and the values of fields such as `password`, `api_key`, `secret`, `token`, `pin` or `cvv` (`password: x`, `"api_key": "x"`, `token=x`);
- the values of the extra field names you list in `MASK_FIELDS`, for example `MASK_FIELDS=customer_name,address,date_of_birth`. Names match whole and regardless of case; an unquoted value is masked up to the next comma, semicolon, bracket or line end.

Masking is one way: the original text is never stored. `MASK_FIELDS` also masks those fields in captured webhook requests, on top of their usual credential masking. Requests and reviews saved before you set `MASK_FIELDS` are not changed. The drawer still shows live prompts from n8n unmasked; only what the sidecar saves is masked.

**Replay.** The *Replay* button under each AI answer in the drawer sends that answer's prompt to a model once more, so you can try another model or a changed prompt on a real case. Only the AI step is replayed, never the workflow or a tool: the sidecar calls one n8n workflow, **Telescope Replay** (`n8n-templates/telescope-replay.json`), which is a webhook, one HTTP call to OpenAI or Anthropic, and a reply. It has no tool nodes, so it can't send an email, change Salesforce or NetSuite, run a tool or start another workflow, and a test checks that the template has no other nodes. It passes only plain function tools to the model, and refuses provider-side tools (web search, code execution) that would run at the provider. The API keys stay in n8n's credentials; the sidecar and Grafana never see them.

- **What is sent**: the system prompt and the user prompt (the step's other turns, if it was a conversation, are labelled in the user prompt), the model, and `REPLAY_MAX_OUTPUT_TOKENS`. For an agent they come from its model node's first call in that run. The form is filled with them and can be edited first.
- **Agents with tools**: an agent's answer depends on what its tools returned, so a replay gives the model the same tools and answers each of its tool calls with the response saved from the original run. The sidecar runs the loop; every model gets the same saved responses, so models are compared on the same data. Several tool calls in one model turn work for OpenAI and Anthropic. See *Agent replays* below.
- **Older runs**: if the original step could call tools but none of its tool calls were saved (a run from before this version that n8n no longer has, or a masked copy), the replay calls the model once with no tools and is labelled **no tool data**: it is not an agent test.
- **When n8n no longer has the run**: the replay uses the copy saved with your review, which is masked. The drawer says so, and the masks are sent as they are. Without n8n's copy or a review there is nothing to replay.
- **Saved**: every replay is saved in the sidecar's `replays` table, with its prompts and answers masked (see *Privacy*), and the drawer lists earlier ones. The answer you see right after a replay is the model's own text. Replays are never runs: they aren't in the executions table, stats, error groups or alerts. Runs of the Telescope Replay workflow itself are skipped like the telemetry and error workflows (missed-run check, traces, and an error workflow reporting them), and the template doesn't keep successful runs in n8n's history. Replays follow `RETENTION_DAYS`.
- **Turning it on**: replay costs money, so it stays off until `REPLAY_WEBHOOK_URL`, `REPLAY_WEBHOOK_TOKEN` and `READ_TOKEN` are all set; every replay request needs the read token. Until then the button is disabled and says what is missing.
  1. In n8n, import `n8n-templates/telescope-replay.json`.
  2. On the *Replay request* webhook node, create a Header Auth credential with name `X-Replay-Token` and a long random value.
  3. Attach your OpenAI credential to *OpenAI: one model call (runs no tool)*, and/or your Anthropic credential to *Anthropic: one model call (runs no tool)*. A branch without a credential answers with an error.
  4. Publish (activate) the workflow.
  5. In `.env`, set `REPLAY_WEBHOOK_URL=http://n8n:5678/webhook/telescope-replay`, `REPLAY_WEBHOOK_TOKEN` to the credential's value, and `READ_TOKEN`. Put the same read token in the panel's *Read token* option, then restart the sidecar.

  The workflow is recognised by its webhook path (`telescope-replay`, or the path in `REPLAY_WEBHOOK_URL` if you changed it).

**Agent replays.** When a run finishes, the sidecar reads it once (as it does for tokens) and saves each agent's tool calls in order: the tool, its arguments and its response or error, and the tool's description and argument schema. n8n doesn't record the tool definitions it sent the model, so they are rebuilt from the workflow: the node's description, its `$fromAI()` fields and a sub-workflow tool's inputs, or failing those the arguments seen in the run (labelled *rebuilt*). Stored runs n8n still has are read once in the background.

- **Saved masked, with hashes**: arguments and responses are masked like prompts (`MASK_FIELDS` too), and each is cut at `TOOL_CALL_MAX_BYTES`. Two different email addresses get the same mask, so the sidecar also saves a keyed hash (HMAC-SHA256) of each original argument value and of each address inside a text argument, and compares those. The key is made on first use and kept in the sidecar's database (`sidecar_meta`); it is never logged, and no API returns it or the hashes. Tool calls are kept as long as their run (`RETENTION_DAYS`; reviewed runs stay).
- **Matching a call**: the same tool, and every argument the same. A **read** tool's calls can come in any order. A **write** tool (it sends or changes something) keeps its order, and matches on its recipient, record id and other fields, not its free text: if only the subject, body or notes differ, the saved response is given and the panel shows both drafts side by side for you to rate. A different recipient (also an address inside the text) or a different record is not a match. If the model only had the masked value (`[email]`, from a masked copy or a masked tool response), it is accepted and labelled **recipient not verified**.
- **No match**: the model is told *no saved response*, the replay is marked **diverged**, and the panel shows what it tried to call. Nothing is made up and nothing runs.
- **Write tools** are shown as **would have called**, with their arguments beside the original call's. If the saved response was a person's approval or rejection (n8n's human review tools), it is labelled **assumed**: the person approved the original draft, not this one.
- **Read or write**: the label is automatic (the node type, its operation and HTTP method; a sub-workflow counts as write, since what it does isn't visible). Change it per tool in the Replay box, for instance for a sub-workflow that only looks things up.
- **Structured output**: an agent with an output parser gets n8n's `format_final_json_response` tool; calling it is the final answer.
- **Limits**: a replay may make its original tool calls + 2 model calls, at most `REPLAY_MAX_TOOL_STEPS` (10), and stops as soon as the model answers. Every call counts toward `REPLAY_MAX_CALLS` and the cost.
- **The template must be the new one**: re-import `n8n-templates/telescope-replay.json` (version 2). An older Replay workflow can't pass tools, and the sidecar refuses agent replays through it with a message saying so.

**Compare.** The panel's **Replay** tab replays several saved AI answers with 2 to 4 variants at once, through the same Telescope Replay workflow, never the workflow itself: one model call per answer and variant, or for an agent an agent replay (above) with the same saved tool responses for every variant.

- **Answers**: every reviewed answer is listed, and *Add to comparison* in the drawer adds any other one. Tick the ones to use.
- **Variants**: each is a provider and model, and optionally a system prompt that replaces every answer's own (empty keeps it). The user prompt is always the answer's own.
- **Baseline**: a comparison with agent answers includes **the original model** of each answer as a variant by default (untick *Include the original model*). Its replay gets the same saved responses, and the other variants are scored against it as well as against the original answer.
- **Calls are counted and confirmed first.** *Run comparison…* asks the sidecar for a plan, which calls nothing, and shows *answers × variants = N model calls (limit L)*; with agents, N is *up to*: each agent replay counts its original tool calls + 2. It also says which answers have no prompt any more (they make no call), which have no tool data and which come from a review's masked copy. Nothing runs until you confirm, and the sidecar refuses to start unless the confirmed number matches its own count and is within `REPLAY_MAX_CALLS` (60).
- **Results**: one row per answer, the original answer first, then each variant's answer with its input and output tokens, time and error, and totals per variant. Agent answers show whether they diverged, and their tool calls with drafts side by side. The calls run two at a time in the sidecar, and the view fills in as they finish.
- **Saved**: each comparison is saved with its replays (prompts and answers masked) and listed under *Saved comparisons*, where it can be opened or deleted. One left running when the sidecar stopped is marked `interrupted`. Comparisons follow `RETENTION_DAYS`, and they are never counted as runs.

**Score.** Under a finished comparison, the **Score** box says which variant does better, scored against your own reviews, and every result says how many examples it rests on. Fewer than 5 examples get a warning to treat the result as a hint.

- **Reference set**: for each answer in the comparison, its corrected answer if you wrote one, otherwise the answer itself if you marked it 👍. An answer marked 👎 without a correction, or not reviewed, has no reference; the box says how many.
- **Exact match**: a variant's answer matches when it is the same text as the reference, ignoring case, spacing, surrounding quotes and a final period. A failed call counts as a miss. Strict on purpose: it suits short answers (a category, a number, yes/no).
- **Your blind rating**: *Rate blind* shows every answer of each case (each variant's, and the original) shuffled as *Answer 1, 2, 3…*, with no model names. The browser only gets opaque ids, so it can't tell which answer is which. Mark each 👍 or 👎; the score counts your 👍 per variant. The order stays the same when you come back. For agents, each answer also shows what it *would have sent* (its write tool calls), so a draft is rated with its answer.
- **Agents**: a diverged answer is shown in the results but left out of every score, the blind rating and the judge, and counted per variant. Answers with *no tool data* are scored as plain replays and labelled. Each variant also gets *Same as the original answer* and, with a baseline, *Same as the original model's replay* (exact match; JSON answers match with their keys in any order).
- **AI judge (optional)**: a model you pick compares each variant's answer with your reference and replies PASS or FAIL with one sentence. It is never told which model wrote an answer. It is labelled **AI opinion** everywhere and kept apart from your own ratings. It costs one model call per answer with a reference, goes through the same Telescope Replay webhook, and is confirmed and limited like a comparison (`REPLAY_MAX_CALLS`). A reply that starts with neither word counts as *unclear*, not as a pass or a fail.

The judge and your ratings see the saved, masked copies of the answers. Ratings are deleted with their comparison.

**Cost.** Cost is input and output tokens per model (and searches, for rerank models) times the model's price. Nothing is guessed: a model without a price shows **no price set**, and a total that leaves such a model out ends in **+**. A cost made from tokens n8n estimated (the provider reported no usage), or priced at the earliest known price (below), starts with **~**.

A price is looked up in this order:

1. **Your prices file** (`prices/prices.json`, optional). It wins over everything and applies to every run, old and new.
2. **The automatic prices**, from [LiteLLM](https://github.com/BerriAI/litellm)'s model price list (`model_prices_and_context_window.json`, MIT licence, © Berri AI). Thanks to the LiteLLM project for keeping it up to date.
3. **No price set.**

*How the automatic prices work.* The sidecar downloads the list in the background on startup and every 24 hours. A slow or failed download never delays or stops startup. Each price is converted to a price per million tokens and rounded to remove floating-point noise. Prices are saved to `/data/prices.auto.json` in the existing `sidecar_data` volume, written to a temporary file first and then renamed. Before a download is used it is checked: it must be valid JSON, under 50 MB, with sensible prices (no negative numbers or absurd values, no sign the units changed) and not far fewer models than last time (at least 80 %). If a check fails, the last good file is kept and the sidecar logs a warning; the *Cost* view shows the reason. Prices are dated. When a price changes, the new one applies from that download on, so older runs keep the cost they had. Runs older than the first download use the earliest known price and are marked **~**. The *Cost* view shows where each price came from, when the automatic prices were last updated, and a **Refresh prices** button (`POST /api/prices/refresh`, which needs `READ_TOKEN`). Automatic prices are in USD, so they are not used when your prices file sets another `currency`.

*Matching.* A model matches only by its exact name (case ignored) or an alias, never a similar name. Automatic entries also match by the name without their maker's prefix: `mistral/mistral-large-latest` is `mistral-large-latest`, and n8n's Gemini name `models/gemini-2.5-flash` is `gemini-2.5-flash`. The provider's own entry wins over resellers: `gpt-4o-mini` is priced from OpenAI's entry, not `azure/gpt-4o-mini`. A reseller's entry (`azure/`, `perplexity/`, `openrouter/` and similar) matches only by its full name. If two equal entries disagree on the price, the model gets no price rather than a guess.

*Rerank models* (for example n8n's *Reranker Cohere*) are priced per search, and only when the number of searches is known. The sidecar counts one search per call of up to 100 documents, as Cohere counts them, from the documents n8n recorded for each call. Cohere may count a document over about 500 tokens as more than one search. If a call's documents weren't recorded, the model shows **no price set**.

**To override a price,** or add a model the list doesn't have:

1. Copy `prices/prices.example.json` to `prices/prices.json` (the example sets no prices: keys that start with `_` are ignored).
2. Under `models`, add each model by the name n8n records, with `input_per_million` and `output_per_million` (or `per_search` for a rerank model) from your provider's price page. Add `aliases` for other names of the same model (a dated name a provider answers with). `currency` defaults to `USD`.

   ```json
   { "currency": "USD", "models": { "my-model": { "input_per_million": 0.5, "output_per_million": 1.5, "aliases": ["my-model-2026-01-01"] }, "my-reranker": { "per_search": 0.002 } } }
   ```
3. Save. The sidecar reads the file again when it changes; no restart. An entry with neither both token prices nor `per_search` is skipped, and the *Cost* view says which.

**To turn automatic prices off,** set `PRICES_AUTO_UPDATE=false` in `.env` and recreate the sidecar. Nothing is downloaded, the saved file is not used, and only your prices file counts. To use your own copy of the list (same format), set `PRICES_URL`.

Where the tokens come from: each AI call's input and output tokens and model, from n8n's execution data when the sidecar reads a run (once, after it finishes), else from n8n's trace spans. On startup the sidecar also reads, once each, stored runs with tokens that were read before cost existed and that n8n still has. Runs n8n no longer has keep their total tokens but have no cost. Shown:

- **per run**: the *Cost* column and the drawer's *Cost* field, per model;
- **per workflow and per model**: the panel's **Cost** view, for the dashboard's time range and workflow filter, counted like the stats (manual test runs and sub-workflow runs are left out; replays never reach the stats);
- **per comparison**: under a finished comparison, each variant's replays and the AI judge's calls, priced by the model you asked for.

**Alerts.** Set `ALERT_WEBHOOK_URL` to an n8n webhook (import `n8n-templates/error-group-alert.json`) and the sidecar POSTs to it once when an error group first appears (`error_group.new`), and once when a group marked fixed fails again (`error_group.returned`). Repeats of an open group never alert. Groups that exist when alerts are first turned on, or when the grouping rules change, are recorded as open without alerts. A failure that happened before the group was marked fixed, but was reported late, doesn't reopen it. Each alert waits `ALERT_DELAY_MS` (60 s) before it's sent. If in that time the failure moved to another group (its description arrived later) or turned out to be a manual or sub-workflow run, the alert is dropped. Pending alerts are stored in the database, so a restart doesn't lose them. A failed delivery is retried after 1, 2, 4 and 8 minutes, then given up. The body:

```json
{
  "event": "error_group.new",
  "summary": "New error in Orders at Call API: Timeout calling partner",
  "error_signature": "Timeout calling partner", "failed_node": "Call API",
  "first_seen": "…", "last_seen": "…", "fixed_at": null,
  "failures": 1, "workflows": 1,
  "latest": { "execution_id": "…", "workflow_id": "…", "workflow_name": "Orders", "error_message": "…", "error_description": null,
              "error_code": null, "correlation_id": null, "at": "…", "n8n_url": "…" },
  "dashboard_url": null
}
```

`error_message` and `error_description` are masked like saved prompts. `ALERT_WEBHOOK_TOKEN` is sent as the `X-Alert-Token` header; use it with a Header Auth credential on the webhook.

**Merge rules.** Events with the same `execution_id` merge into one row. Non-null values fill gaps. An `error` status is sticky, and once an execution has failed its first outcome tag is kept.
**Outcome derivation** (when `outcome_tag` is empty): `error` if the run failed, `high_tokens` if `token_count > HIGH_TOKEN_THRESHOLD`, `empty_result` if the sidecar found an empty result, otherwise `ok`. Each row records whether its tag was sent by the workflow (`outcome_tag_source: workflow`) or derived by the sidecar (`derived`). A derived tag can be replaced by a sent one, or by `empty_result`. A sent tag is never replaced by a derived one, except that a run that failed is tagged `error`, as before.
**Enrichment.** Neither n8n hook knows an execution's start time or duration. About `ENRICH_DELAY_MS` after ingestion, the sidecar fetches the execution's metadata (no node data) from the n8n API and fills in duration, start/stop times and the final status, retrying while the execution is still running. The queue is resumed at startup for the last 24 hours.
**Webhook data.** During enrichment the sidecar also fetches the execution once with `includeData=true`. If a Webhook node started the run, it stores that request in the `webhook_payloads` table, keyed by `execution_id`. Before saving, it removes auth headers (`Authorization`, `Cookie`, `X-API-Key`, `X-*-Token`, …). It also masks passwords, tokens, secrets, API keys and signatures, by key name and by value pattern (Bearer/Basic, JWTs, common API key formats, `?token=` in URLs). Bodies over `WEBHOOK_MAX_BODY_BYTES` keep only a preview, and binary uploads keep only their file metadata. Rows follow the same retention as the summary rows. A failed capture is logged and skipped, and never affects ingestion or enrichment.
**Correlation ids.** A correlation id is the business key of a run, such as an order id, so you can tell one order failing repeatedly from many orders failing. Each run gets at most one, stored in the indexed `correlation_id` column. In order of priority:

1. `correlation_id` sent with `/ingest/error` or `/ingest/run`;
2. for an n8n retry (`retry_of`), the id of the run it retries, also when that id is only known later;
3. the first of `CORRELATION_ID_PATHS` found in the webhook request (default `body.order_id,body.order.id,body.correlation_id,headers.x-correlation-id,body.id`). Header names are case-insensitive, and paths may go deeper (`body.order.id`, `body.items.0.sku`). The id is read from the raw request, before redaction, but a field that redaction would mask (passwords, tokens, API keys, auth headers, credential-looking values) is never used. A redelivered webhook gets the same id as the first delivery only if the field the id comes from is the same in both: the business id in the body, or a header the sender reuses on every retry.

**Order matters: put the business id first.** The first path that holds a value wins, so list the id of the thing being processed (order, customer, ticket) before any id that is new for each delivery. Many senders put a fresh request or delivery id in a header (`X-Correlation-Id`, `X-Request-Id`) on every attempt. If that header came first, 20 deliveries of one failing order would count as 20 different items. Example for a shop whose webhook sends `{"order": {"id": "ORD-1001"}}` with a new `X-Correlation-Id` on each retry: `body.order_id,body.order.id,headers.x-correlation-id` reads `ORD-1001` every time, so the error group shows one order failing 20 times. The header is still used when a request has no order id. For a helpdesk, use something like `body.ticket.id,headers.x-correlation-id`.

**Empty results.** A run can succeed and still return nothing. When enrichment reads a successful run (the same single `includeData=true` fetch as the webhook capture), the sidecar checks it:

- **every AI step, in every workflow**: agents, LLM chains, Q&A and summarization chains, the information extractor, and OpenAI, Anthropic, Gemini and similar model nodes. The answer field (`output`, `text`, `message.content`, …) is checked. Model sub-nodes and routers such as the text classifier are not checked, and neither are steps that failed;
- **the final result**, only for workflows listed in `EMPTY_RESULT_WORKFLOWS`. This is the node you name, or else the last node on the path the run took from its trigger. Telemetry nodes are ignored: HTTP requests to `/ingest/*`, and calls to the Log Run Telemetry sub-workflow or to a workflow in `TELEMETRY_WORKFLOWS`. A step that output no items ends the path, so it becomes the result. A named result node that did not run counts as empty.

Empty means no items, `{}`, `[]`, `null` or blank text, or an item holding only those. `0` and `false` are values, and an item with a binary file is not empty. An empty run gets the tag `empty_result` unless the workflow sent its own tag. Either way, the empty steps are saved on the row (`empty_result`: node, `ai` or `result`, and the reason), and the run counts in `empty_result_count`.

**Counting runs.** Stats count runs the way n8n Insights does: production runs only. Manual (test) runs from the editor and sub-workflow runs (n8n mode `integrated`) are left out of every figure, and `/api/stats` says how many in `not_counted`. A run whose mode is not known yet (before the sidecar has read it from n8n) is counted. A failure reported by the Global Error Workflow is the failed run's own row, counted once under the workflow that failed. The error workflow's own run (mode `error`) counts under the error workflow. The executions table still lists every run. One difference from Insights: the missed-run poll does not import runs of an error-only workflow, so those runs are counted only when they report.

**Waiting time.** The sidecar reads each finished run's data once and saves the time it spent waiting (`wait_ms`): Wait nodes, Form nodes and "send and wait" approvals. A short Wait sleeps inside the node, so the node's run time is counted. A long one parks the run, and the gap until it resumed is counted. `avg_duration_ms` includes waiting, as Insights' run time average does; `avg_active_duration_ms` leaves it out. Runs whose data was not read yet count as not waiting (`wait_unknown_runs`).

**Daily totals.** Before the hourly pruning deletes the detailed rows of a day (it deletes whole UTC days), it saves that day's totals per workflow, counted the same way. Daily totals are kept `DAILY_TOTALS_RETENTION_DAYS` (365) days. `/api/stats/daily` returns them, and computes the days that still have detailed rows from those rows.

**Token counts.** When a model provider returns no usage, n8n estimates the tokens from the visible text. It marks this with `tokenUsageEstimate` instead of `tokenUsage` on the model node, `tracing["n8n.llm.usage_reported"] = false` in its metadata, and `tracing["llm.tokens.estimated"] = true` on the AI step. The inspector uses the reported usage when it is there, otherwise the estimate, and sets `tokens_estimated: true` on that call. It also returns `reasoning_tokens` when the provider reports them (they are part of the response count). An AI step and its model sub-node both report the same call, so totals count the model node and set `tokens_counted_on` on the step. `llm_summary.tokens_estimated` is true when any part of the total is an estimate. When the workflow sends no `token_count`, the sidecar saves the run's total itself whenever it reads the execution data: the drawer's *Total tokens*, each LLM call counted once (`token_count_source: derived`). Runs with no AI step or no usage data keep it empty (`none`). A count the workflow sends (`workflow`) is never overwritten, and replaces one the sidecar counted. `token_count_estimated` says whether the count is an estimate: the sidecar's own total knows; for a sent count it is worked out from the run's data (all calls estimated, none, or matching the total or one call), else `null`. `/api/stats` returns `total_tokens_estimated` (overall and per workflow) and `token_count_runs`. Set `TOKEN_COUNT_CHECK=false` to stop the sidecar counting (it then reads execution data only for the other checks). The panel shows estimates as `~11 tokens` and reported counts as `11 tokens` (the Tokens column shows just the number), with the prompt / response / reasoning split on hover, and `—` in the Tokens tile while no run has a count.

**Runs that never reported.** Every `MISSED_RUN_POLL_SECONDS` (5 minutes), the sidecar lists recent executions from the n8n API and imports the finished production runs it has no row for. That covers a workflow without the telemetry call, a branch that skipped it, or a crash. Imported runs are checked like any other: failed ones get their error from the execution data, successful ones get the empty result check. Each poll reads back to the previous poll (with overlap), also after a restart. Only the very first poll reads back `MISSED_RUN_LOOKBACK_HOURS`. A poll reads at most `MISSED_RUN_MAX_PER_POLL` new runs, and the next ones read on from there. `GET /api/polling` and the panel warn when n8n may delete runs before they are read (see *Use with n8n Cloud*). Runs still in progress are looked at again until they finish. Manual (editor) runs, the telemetry sub-workflow and the error workflow are skipped. Stored ids are never imported twice, and a run that reports while a poll is running keeps its reported data.

### Configuration (sidecar env)

| Variable | Default | |
| --- | --- | --- |
| `PORT` / `HOST` | `4000` / `0.0.0.0` | |
| `DATABASE_URL` | – | Postgres connection string; uses SQLite when empty |
| `SQLITE_PATH` | `./data/telemetry.db` | `/data/telemetry.db` in Docker |
| `N8N_BASE_URL` | – | Server-to-server URL, e.g. `http://n8n:5678` |
| `N8N_PUBLIC_URL` | `N8N_BASE_URL` | Browser-facing URL for links |
| `N8N_API_KEY` | – | Enables the proxy and enrichment |
| `CORS_ORIGINS` | `http://localhost:3000` | Comma list or `*` |
| `INGEST_TOKEN` / `READ_TOKEN` | – | Optional bearer tokens (`Authorization: Bearer …`, or the `X-Ingest-Token` / `X-Read-Token` headers) |
| `HIGH_TOKEN_THRESHOLD` | `4000` | |
| `RETENTION_DAYS` | `0` (compose: `90`) | Hourly pruning of old telemetry |
| `MAX_ITEMS_PER_NODE` | `50` | Item cap per node input/output in the inspector |
| `ENRICH_DELAY_MS` / `ENRICH_MAX_ATTEMPTS` | `20000` / `4` | `0` disables enrichment |
| `CAPTURE_WEBHOOK_DATA` | `true` | Store the redacted webhook request of each recorded run (`false` disables it and the extra API call) |
| `WEBHOOK_MAX_BODY_BYTES` | `262144` | Larger bodies keep only a 2 KB preview |
| `CORRELATION_ID_PATHS` | `body.order_id,body.order.id,body.correlation_id,headers.x-correlation-id,body.id` | Where to read a run's correlation id in its webhook request, first match wins. Paths start with `headers`, `query`, `params` or `body`. Empty disables it. |
| `EMPTY_RESULT_CHECK` | `true` | Check successful runs for empty AI answers and empty final results (`false` disables it) |
| `WAIT_TIME_CHECK` | `true` | Read each finished run's data once for the time it spent waiting, also for stored runs on startup (`false` disables it) |
| `DAILY_TOTALS_RETENTION_DAYS` | `365` | Keep daily totals per workflow this long; they are saved when `RETENTION_DAYS` pruning deletes a day's detailed rows |
| `MASK_FIELDS` | — | Extra field names whose values are masked in saved prompts, answers, reviews and webhook requests, comma separated (`customer_name,address`) |
| `ALERT_WEBHOOK_URL` | — | n8n webhook that gets one POST when an error group is new or returns after being marked fixed (unset: no alerts) |
| `ALERT_WEBHOOK_TOKEN` | — | Sent as `X-Alert-Token` with each alert |
| `ALERT_DELAY_MS` | `60000` | Wait before an alert is sent, so a failure that moves to another group or is a manual run isn't alerted |
| `ALERT_DASHBOARD_URL` | — | Dashboard link put in each alert |
| `TOKEN_COUNT_CHECK` | `true` | Count each run's tokens from its execution data when the workflow sends none, and fill in stored runs on startup (`false` disables it) |
| `EMPTY_RESULT_WORKFLOWS` | *(none)* | Workflows whose final result is checked, by name or id, each optionally `=Result node`: `Orders=Format Reply,Support Bot` |
| `TELEMETRY_WORKFLOWS` | *(none)* | Extra telemetry or error workflows, by name or id. The two templates are recognised without it. |
| `TRACES_ENABLED` | `true` | Accept n8n's OpenTelemetry traces on `POST /v1/traces` (`false` turns it off; in compose it also turns off n8n's tracing) |
| `MISSED_RUN_POLL_SECONDS` | `300` | How often to import finished runs that never reported (`0` disables it) |
| `MISSED_RUN_LOOKBACK_HOURS` | `24` | How far back the very first poll looks; later polls, also after a restart, read on from the last one |
| `MISSED_RUN_MAX_PER_POLL` | `2000` | Most new runs one poll reads; the next polls read on from there |
| `NODE_EXTRA_CA_CERTS` | — | Node's own setting: a PEM file of extra CAs to trust, for an n8n with a company certificate (`docker-compose.external.yml` mounts `./certs`) |
| `N8N_TIMEOUT_MS` | `15000` | |
| `REPLAY_WEBHOOK_URL` | — | The Telescope Replay webhook, e.g. `http://n8n:5678/webhook/telescope-replay`. Replay is off until this, `REPLAY_WEBHOOK_TOKEN` and `READ_TOKEN` are set |
| `REPLAY_WEBHOOK_TOKEN` | — | Sent as `X-Replay-Token`; the webhook's Header Auth credential checks it |
| `REPLAY_TIMEOUT_SECONDS` | `120` | How long one replayed model call may take |
| `REPLAY_MAX_OUTPUT_TOKENS` | `2048` | Longest answer a replay asks for |
| `REPLAY_MAX_CALLS` | `60` | Most model calls one comparison (or judge run) may make; every call of an agent replay counts |
| `REPLAY_MAX_TOOL_STEPS` | `10` | Most model calls one agent replay may make (each may make its original tool calls + 2, up to this) |
| `TOOL_CALL_MAX_BYTES` | `16384` | Largest tool call argument or response saved for agent replays; longer ones are cut and marked |
| `PRICES_FILE` | — (`/prices/prices.json` in compose) | Your JSON file of model prices per million input and output tokens (or per search), for *Cost*. Optional; it wins over the automatic prices |
| `PRICES_AUTO_UPDATE` | `true` | Download model prices from LiteLLM's list on startup and every 24 hours, saved next to the SQLite file (`/data/prices.auto.json`). `false`: no download, only your prices file |
| `PRICES_URL` | LiteLLM's `model_prices_and_context_window.json` on GitHub | Where the automatic prices come from (same format) |

`docker-compose.yml` passes every variable above to the sidecar, and `.env.example` explains each one. A variable left empty or unset keeps the default, except `CORRELATION_ID_PATHS`: unset uses the default, and empty turns it off. A test fails if the sidecar reads a variable that compose does not pass.

Postgres: set `DATABASE_URL=postgres://telemetry:telemetry@postgres:5432/telemetry`, then run `docker compose --profile postgres up -d`. Tables are created automatically, and the same SQL is tested against both engines.

## Security notes

### Before opening it to a network

The defaults are for one machine: every port listens on `127.0.0.1`, Grafana starts with `admin` / `admin`, and the sidecar accepts requests without a token. Before you set `BIND_ADDRESS` to anything else, or put the stack behind a proxy, tunnel or public URL:

1. **Change Grafana's `admin` / `admin` login.** Change the password on first login, or set `GRAFANA_ADMIN_USER` and `GRAFANA_ADMIN_PASSWORD` in `.env` before the first start (they only apply to a new Grafana database).
2. **Set `INGEST_TOKEN`.** Without it, anyone who reaches the sidecar can write runs into it. Send the same token from the n8n workflows that post to `/ingest/*`; compose already passes it to n8n's traces.
3. **Set `READ_TOKEN`.** Without it, anyone who reaches port 4000 can read execution data, prompts, answers and webhook requests.
4. Set `CORS_ORIGINS` to your Grafana URL.

### Details

- The n8n API key lives only in the sidecar. The proxy validates execution ids (`^[A-Za-z0-9_-]{1,64}$`) so a caller cannot reach other n8n API routes.
- The panel calls the sidecar **from the browser**, so anyone who can reach port 4000 can read execution payloads. Payloads can contain customer data. For anything beyond localhost:
  - keep the sidecar on a private network or behind the same reverse proxy and auth as Grafana
  - restrict `CORS_ORIGINS`
  - set `INGEST_TOKEN` (add an `Authorization: Bearer …` header to the template HTTP nodes, preferably via a Header Auth credential)
  - set `READ_TOKEN`. It is stored in the dashboard JSON, so treat it as a soft gate rather than a secret.
- Stored webhook requests are masked for credentials, but they still hold the business data your webhooks receive (names, emails, order details). They are served by the same read API, so the advice above applies to them too.
- Reviews are written through the same API (`READ_TOKEN`), so anyone who can open the dashboard can add, change or delete reviews and mark error groups fixed. Saved prompts and answers are masked (see *Privacy*), but other business details in them stay.
- `N8N_SECURE_COOKIE=false` in compose is for local HTTP only.

## Upgrading

Change `N8N_VERSION` / `GRAFANA_VERSION` in `.env`. The plugin uses only public `@grafana/data` and `@grafana/ui` APIs and is loaded as an unsigned plugin through `GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS`. After changing `grafana-plugin/src/plugin.json`, restart Grafana.

**Error signature rules.** Signatures are stored per row. When a new sidecar version changes the grouping rules, it recalculates them from `error_message` on startup and records the rules version in the `sidecar_meta` table. Before any row is rewritten, it saves two backups:

- the old signature of every changed row, in a `signature_backup_v<old version>` table (SQLite and Postgres);
- on SQLite, a full copy of the database next to it: `telemetry.db.bak-before-signatures-v<new>-<timestamp>`.

The sidecar logs `recalculated stored error signatures` with the counts. On Postgres, take a `pg_dump` before upgrading if you want a full backup.

**Error groups with description and code (rules version 3).** On startup the sidecar adds the `error_code` column, then recalculates every stored signature with the run's error description, after the backups above (`signature_backup_v2`, and on SQLite `telemetry.db.bak-before-signatures-v3-<timestamp>`). Failures that shared a short message but had different descriptions become separate groups. Stored rows have no error code yet; codes are read for new failures.

**n8n traces.** On startup the sidecar adds the `has_trace_event` and `trace_json` columns and the `trace_nodes` table; existing rows are kept and are not changed. `GET /api/executions/:id` now also returns `trace_nodes` (empty for runs without a trace). To send traces, n8n needs the `N8N_OTEL_*` variables from `docker-compose.yml` and a restart. Token counts read from a trace are marked `trace` and never replace a count the workflow sent.

**Polling.** The sidecar now keeps its place in n8n's list in `sidecar_meta`. After the first restart on this version, the first poll reads back `MISSED_RUN_LOOKBACK_HOURS` as before; later restarts read on from the last poll.

**Replay, Compare, Score and Cost.** On startup the sidecar adds the `replays`, `comparisons`, `comparison_ratings` and `run_model_tokens` tables and the `model_tokens_at` column; nothing existing changes. It then reads the tokens per model of stored runs n8n still has, once each, in the background. If you use your own compose file, add `PRICES_FILE: /prices/prices.json` and the volume `./prices:/prices:ro` to the sidecar.

**Agent replays.** On startup the sidecar adds the `agent_tool_runs` and `tool_kinds` tables, and the `tool_calls_at` column on executions and `tool_mode` and `agent_json` on replays; nothing existing changes, and earlier replays and comparisons keep their results. It then saves the tool calls of stored runs n8n still has, once each, in the background. **Re-import `n8n-templates/telescope-replay.json`** in n8n (or replace the old Replay workflow's nodes with it) and attach your credentials again: agent replays need this version, plain replays work with either. `REPLAY_MAX_CALLS` now defaults to 60; set it if you want the old 20. If you use your own compose file, `REPLAY_MAX_TOOL_STEPS` and `TOOL_CALL_MAX_BYTES` are optional.

**Agent replays, tool lists.** Once, on startup, the sidecar reads the runs whose tool calls it saved again from n8n, so a human review tool offers the model only the tools it gates, as n8n does. A run n8n no longer has keeps what was saved. An agent replay now starts from the agent's input, even when the agent resumed after an approval; earlier replays and comparisons keep their results.

**Automatic prices.** On startup the sidecar adds the `searches` column to `run_model_tokens`; nothing existing changes. It downloads the price list in the background (the sidecar needs outbound HTTPS to `raw.githubusercontent.com`, or set `PRICES_AUTO_UPDATE=false`). Your `prices/prices.json` is now optional and still wins. Costs of runs from before the first download are marked **~**. If you use your own compose file, `PRICES_AUTO_UPDATE` and `PRICES_URL` are optional.

**Reviews, privacy and alerts.** On startup the sidecar adds the `review_state` column and the `reviews` and `error_group_state` tables. Existing error groups are recorded as open, without alerts. Pruning now skips reviewed runs. Daily totals are no longer rolled up again for days already saved.

**Correlation ids.** On startup the sidecar adds the `correlation_id` and `correlation_source` columns to an older database (existing rows are kept). It then fills them in from the stored webhook requests and lets retries inherit them, and logs `filled in correlation ids` with the counts. It does this again when `CORRELATION_ID_PATHS` changes. Only ids read from requests or inherited are recalculated; ids sent on ingest are never touched.

**Token counts.** On startup the sidecar adds the `token_count_estimated` and `token_count_source` columns; counts already stored are marked as sent by a workflow. A few seconds after startup it reads, newest first, the stored runs it has not counted yet (up to 5000) from n8n and fills in their token counts. Only the token columns change: outcome tags and empty-result findings are left alone. Runs n8n no longer has stay empty and are not asked for again. It logs `filled in token counts and waiting times` with the numbers.

**Waiting time and daily totals.** On startup the sidecar adds the `wait_ms` and `data_read_at` columns and the `daily_workflow_totals` table. Stored runs are read once more from n8n for their waiting time (same startup job as the token counts). From now on, pruning deletes whole UTC days and saves their totals first; days pruned before this release have no daily totals.

**Outcome tag sources and empty results.** On startup the sidecar adds the `outcome_tag_source` and `empty_result_json` columns. Once, it marks the tags it sets itself on existing rows (`ok`, `error`, `high_tokens`) as derived and every other tag as sent by a workflow. Existing rows are not re-read for empty results; new runs, and runs found by the missed-run poll, are checked.

> **Image note.** The compose file uses `grafana/grafana`, which *is* the stock OSS edition. The legacy `grafana/grafana-oss`
> repository stops at 13.0.2, below the plugin's `grafanaDependency` (`>=13.2.0`, from the current create-plugin scaffold).
> To use `grafana-oss` anyway, set `GRAFANA_IMAGE=grafana/grafana-oss` / `GRAFANA_VERSION=13.0.2` and lower `grafanaDependency`. That combination is untested.

## Development

```bash
# sidecar (Node 20+)
cd sidecar && npm install && npm test        # vitest; TEST_DATABASE_URL=postgres://… also runs the Postgres store tests
npm run dev                                   # tsx watch, SQLite in ./data

# plugin (Node >= 24.5, or use the plugin-builder container)
cd grafana-plugin && npm install
npm run typecheck && npm run lint && npm run test:ci && npm run build
npm run server                                # standalone Grafana dev server with hot reload (plugin only)
npm run e2e                                   # Playwright via @grafana/plugin-e2e; the sidecar is mocked with page.route
```

On Windows, `@grafana/create-plugin` refuses to run (it requires WSL). This repo was scaffolded inside a `node:22` container.

**Plugin ID.** The ID `n8n-execution-inspector-panel` loads fine as an unsigned plugin (verified on Grafana 13.2.4). The Grafana *catalog* schema only allows one middle segment (`org-name-panel`), so signing or publishing would require renaming it, for example to `n8n-executioninspector-panel`. That is the name create-plugin originally generated.

## License

MIT, see [LICENSE](LICENSE). Copyright (c) 2026 Advait Ranade.

Automatic model prices come from [LiteLLM](https://github.com/BerriAI/litellm)'s `model_prices_and_context_window.json` (MIT licence, Copyright (c) 2023 Berri AI), downloaded at run time; `sidecar/test/fixtures/litellm-sample.json` holds a few of its entries for the tests.

The Grafana panel in `grafana-plugin/` was scaffolded with Grafana's `@grafana/create-plugin` and keeps the Apache-2.0 [license file](grafana-plugin/LICENSE) that came with it; its `.config/` folder is Grafana's and is used unchanged.
