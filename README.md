# n8n Observability on stock Grafana

Upgrade-safe observability for self-hosted n8n: a small **telemetry sidecar**, an unsigned **Grafana panel plugin** mounted into
stock Grafana OSS, and **importable n8n workflows**. Grafana core is not forked or patched, so upgrading Grafana or n8n means changing an image tag.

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
| `grafana-plugin/` | `@grafana/create-plugin` React panel **n8n Execution & Node Inspector** (`n8n-execution-inspector-panel`). |
| `n8n-templates/` | `global-error-workflow.json` and `log-run-telemetry.json`, both importable. |
| `grafana-provisioning/` | Dashboard provider plus the **n8n Observability** dashboard (also set as Grafana's home dashboard). |
| `dashboards/` | Shareable dashboard JSON for **Dashboards → New → Import** in any Grafana. See [dashboards/README.md](dashboards/README.md). |
| `docker-compose.yml` | n8n, sidecar, Grafana, plus optional `postgres` and `build` profiles. |

## Quick start

```bash
cp .env.example .env                                   # optional; defaults work locally
docker compose --profile build run --rm plugin-builder # builds grafana-plugin/dist (Node 24 in a container)
docker compose up -d --build
```

- n8n: http://localhost:5678 (create the owner account on first visit)
- Grafana: http://localhost:3000 (admin / admin). The home dashboard is **n8n → n8n Observability**.
- Sidecar: http://localhost:4000/health

If ports are taken, set `N8N_HOST_PORT`, `GRAFANA_HOST_PORT`, `SIDECAR_HOST_PORT` in `.env`. If you change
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
   | `metadata_json` | any object up to 64 KB, e.g. `{{ { customer: $json.customer } }}` |
   | `status`, `failed_node`, `error_message`, `duration_ms` | optional |

   The HTTP node uses *continue on error*, so a sidecar outage never breaks the calling workflow.

The Error Trigger only fires for production executions (trigger, webhook, schedule), not for manual test runs in the editor.

4. **Import existing history (optional).** The hooks only see executions that happen after setup. To import the executions n8n still holds:
   ```bash
   docker compose exec sidecar node dist/backfill-cli.js --days 90                    # production runs only
   docker compose exec sidecar node dist/backfill-cli.js --days 90 --include-manual   # also editor test runs
   docker compose exec sidecar node dist/backfill-cli.js --days 90 --webhook-data     # also store their webhook requests
   ```
   Failed runs get their error message and failed node from the n8n API. Re-running is safe, because rows merge by execution id.

### Import the dashboards into an existing Grafana

If you run your own Grafana instead of the provisioned one, import the files in [`dashboards/`](dashboards/) with **Dashboards → New → Import**. The import form asks for the sidecar URL, or for your SQLite datasource. See [dashboards/README.md](dashboards/README.md).

## What you get in Grafana

- **Executions table**: execution id, workflow, status, outcome tag, failed node, error message, duration, tokens and timestamp. It follows the dashboard time range, sorts by column, filters by status, workflow, outcome and free text, and paginates.
- **Error groups**: one group per error cause and failed node, so the same message from two nodes counts as two problems. The cause is the first line of the error message with the values that change from run to run masked. The rules run in order:
  1. URLs, emails, UUIDs, timestamps, IP addresses (with port) and hex ids are always masked.
  2. Durations (`30000ms`, `30 seconds`) become `<duration>`.
  3. Quoted **field, property and column names** are kept (`field "email"`, `reading 'name'`, `column "phone"`, `"email" is required`). Other quoted values are masked.
  4. **HTTP status codes** are kept when the text around them says so (`status code 401`, `returned 503`, `404 Not Found`).
  5. **Error codes** are kept: `ECONNREFUSED`, `SQLSTATE 23505`, `error code: 1062`, `E11000`, `ORA-00001`. Data codes such as zip or promo codes are not.
  6. Remaining ids such as `D-412` become `<id>`, and remaining numbers become `<n>`.

  When it's unclear whether a value is an id, it is masked. So `status code 401` and `status code 503`, or `field "email"` and `field "phone"`, stay separate, while `Order 1001 timed out after 30000ms` and `Order 1002 timed out after 30000ms` share a group. Click a group to filter its executions to that cause and node.
  Each group shows whether one item keeps failing or many fail at once, for example `20 failures · 1 item` or `20 failures · 20 items · peak 20/min`. It also shows the top 5 items with their counts, and the first and last time the error was seen. Items are the identifiers the signature masks, such as order and record numbers, mixed ids like `D-412`, UUIDs, hex ids and emails. Durations, sizes, limits, positions, status codes, timestamps and URLs don't count. When no message names an item, the panel shows `—` instead of guessing. Click an item to filter the executions table to it. Items are read from the stored `error_message`, so rows recorded before this feature are covered too.
- **Inspector drawer** (click a row), loaded live from n8n through the sidecar proxy:
  - every executed node in chronological order, with type, status, duration and a timeline bar; failed nodes expand automatically
  - expandable JSON viewers for each node's **Input** and **Output** (binary data shows metadata only; large lists and items are truncated)
  - an **LLM** tab with prompt, response, model and prompt/completion/total tokens extracted from AI/LangChain nodes (`tokenUsage`, `tokenUsageEstimate`, OpenAI `usage`, …)
  - a **Webhook** tab with the incoming request that started the run (method, URL, headers, query, params, body) and a **Copy JSON** button, so the workflow can be re-tested with the same data. It is stored by the sidecar and still works after n8n has pruned the execution
  - a **Telemetry** tab with the stored record (metadata, stack trace, sources). This tab still works after n8n has pruned the execution.
  - **Open in n8n** and **Copy ID** buttons

Panel options: *Sidecar URL* (the dashboard sets it via the hidden `sidecar_url` constant), *Read token*, *n8n public URL override*, *Default view*, *Workflow filter* (supports `$workflow`), *Default status filter*, *Page size*, *Show summary stats*, *Auto refresh*.

## Sidecar API

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/ingest/error` | Raw Error Trigger item `{execution, workflow}`, an array of them, or the `{trigger, workflow}` variant. Flat overrides (`failed_node`, `metadata_json`, …) are accepted. |
| `POST` | `/ingest/run` | `workflow_id` or `workflow_name`, plus `execution_id` (required), `status`, `duration_ms`, `failed_node`, `error_message`, `outcome_tag`, `token_count`, `metadata_json`, `started_at`, `finished_at`. Accepts arrays of up to 500. |
| `GET` | `/api/executions` | `from`, `to` (ms or ISO), `status`, `workflow`, `outcome_tag` (comma lists), `error_signature`, `failed_node` (exact; empty value = no failed node), `error_item` (exact item from `top_items`), `q`, `limit` (≤1000), `offset` |
| `GET` | `/api/executions/:id` | One stored record |
| `GET` | `/api/executions/:id/webhook` | The stored, redacted webhook request of an execution (404 when none was captured) |
| `GET` | `/api/stats` | Totals, by status, by outcome, per workflow, error groups per signature and `failed_node` with `first_seen`, `last_seen`, `peak_per_minute`, `distinct_items` (`null` when no message names an item), `top_items`, `unidentified_count` (`from`, `to`, `workflow`) |
| `GET` | `/api/n8n/execution/:id` | Calls `GET ${N8N_BASE_URL}/api/v1/executions/:id?includeData=true` with `X-N8N-API-KEY` server-side and returns a normalized inspection. `?raw=true` adds the raw payload. |
| `GET` | `/health` | DB status, whether n8n is configured, enrichment queue length |

**Merge rules.** Events with the same `execution_id` merge into one row. Non-null values fill gaps. An `error` status is sticky, and once an execution has failed its first outcome tag is kept.
**Outcome derivation** (when `outcome_tag` is empty): `error` if the run failed, `high_tokens` if `token_count > HIGH_TOKEN_THRESHOLD`, otherwise `ok`.
**Enrichment.** Neither n8n hook knows an execution's start time or duration. About `ENRICH_DELAY_MS` after ingestion, the sidecar fetches the execution's metadata (no node data) from the n8n API and fills in duration, start/stop times and the final status, retrying while the execution is still running. The queue is resumed at startup for the last 24 hours.
**Webhook data.** During enrichment the sidecar also fetches the execution once with `includeData=true`. If a Webhook node started the run, it stores that request in the `webhook_payloads` table, keyed by `execution_id`. Before saving, it removes auth headers (`Authorization`, `Cookie`, `X-API-Key`, `X-*-Token`, …). It also masks passwords, tokens, secrets, API keys and signatures, by key name and by value pattern (Bearer/Basic, JWTs, common API key formats, `?token=` in URLs). Bodies over `WEBHOOK_MAX_BODY_BYTES` keep only a preview, and binary uploads keep only their file metadata. Rows follow the same retention as the summary rows. A failed capture is logged and skipped, and never affects ingestion or enrichment.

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
| `N8N_TIMEOUT_MS` | `15000` | |

Postgres: set `DATABASE_URL=postgres://telemetry:telemetry@postgres:5432/telemetry`, then run `docker compose --profile postgres up -d`. Tables are created automatically, and the same SQL is tested against both engines.

## Security notes

- The n8n API key lives only in the sidecar. The proxy validates execution ids (`^[A-Za-z0-9_-]{1,64}$`) so a caller cannot reach other n8n API routes.
- The panel calls the sidecar **from the browser**, so anyone who can reach port 4000 can read execution payloads. Payloads can contain customer data. For anything beyond localhost:
  - keep the sidecar on a private network or behind the same reverse proxy and auth as Grafana
  - restrict `CORS_ORIGINS`
  - set `INGEST_TOKEN` (add an `Authorization: Bearer …` header to the template HTTP nodes, preferably via a Header Auth credential)
  - set `READ_TOKEN`. It is stored in the dashboard JSON, so treat it as a soft gate rather than a secret.
- Stored webhook requests are masked for credentials, but they still hold the business data your webhooks receive (names, emails, order details). They are served by the same read API, so the advice above applies to them too.
- `N8N_SECURE_COOKIE=false` in compose is for local HTTP only.

## Upgrading

Change `N8N_VERSION` / `GRAFANA_VERSION` in `.env`. The plugin uses only public `@grafana/data` and `@grafana/ui` APIs and is loaded as an unsigned plugin through `GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS`. After changing `grafana-plugin/src/plugin.json`, restart Grafana.

**Error signature rules.** Signatures are stored per row. When a new sidecar version changes the grouping rules, it recalculates them from `error_message` on startup and records the rules version in the `sidecar_meta` table. Before any row is rewritten, it saves two backups:

- the old signature of every changed row, in a `signature_backup_v<old version>` table (SQLite and Postgres);
- on SQLite, a full copy of the database next to it: `telemetry.db.bak-before-signatures-v<new>-<timestamp>`.

The sidecar logs `recalculated stored error signatures` with the counts. On Postgres, take a `pg_dump` before upgrading if you want a full backup.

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
