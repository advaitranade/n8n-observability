import { UNKNOWN_MODEL, byTokens, costOf, type CostSummary } from './cost.js';
import { PriceBook } from './prices.js';
import { dirname, join } from 'node:path';
import { AutoPrices } from './autoPrices.js';
import { timingSafeEqual } from 'node:crypto';
import { Alerter } from './alerts.js';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { replayDisabledReason, type Config } from './config.js';
import { MIN_RUNS, compareModels } from './modelCompare.js';
import type { Store } from './db/index.js';
import { Enricher } from './enricher.js';
import { inspectExecution } from './inspector.js';
import { MissedRunPoller } from './missedRuns.js';
import { SAFE_ID, UpstreamError, n8nExecutionUrl, type N8nClient } from './n8n.js';
import { ValidationError, normalizeErrorPayload, normalizeRunPayload, parseTime } from './normalize.js';
import { MAX_TRACE_BODY_BYTES, decodeTraceRequest } from './otlp.js';
import { groupSpans, traceEvent, traceModeOf, traceModelTokens } from './traces.js';
import type { Comparison, ComparisonCase, ComparisonVariant, ExecutionRow, Replay, Review, TelemetryEvent } from './types.js';
import { HelperRunFilter, REPLAY_PATH, WorkflowCatalog, webhookPathOf } from './workflows.js';
import { JUDGE_SYSTEM_PROMPT, blindTargets, blindToken, caseKey, judgeUserPrompt, judgeVerdict, referenceOf, scoreComparison, seededShuffle } from './score.js';
import { REPLAY_PROVIDERS, agentInput, callReplayWebhook, sourceFromInspection, sourceFromReview, type ReplayCall, type ReplayProvider, type ReplaySource } from './replay.js';
import { createHash } from 'node:crypto';
import { estimateCalls, runAgentReplay, type AgentCallRequest } from './agentReplay.js';
import { agentRunFor, loadHashKey, type HashKey, type ToolKind } from './tools.js';
import type { AgentReplayDetails, StoredAgentRun } from './types.js';

export interface AppDeps {
  config: Config;
  store: Store;
  n8n: N8nClient;
  logger?: boolean | object;
  /** For tests: how alerts are sent, and how often due alerts are looked for. */
  alertFetch?: typeof fetch;
  alertPollMs?: number;
  /** For tests: how soon helper workflows are checked again while n8n is unreachable. */
  helperRetryMs?: number;
  /** For tests: how the Replay webhook is called. */
  replayFetch?: typeof fetch;
  /** For tests: the automatic prices (default: downloaded from PRICES_URL when PRICES_AUTO_UPDATE is on). */
  autoPrices?: AutoPrices;
}

/** A cost summary in short, for lists: null when the run has no tokens. */
function costBrief(s: CostSummary): { cost: number | null; estimated: boolean; price_estimated: boolean; complete: boolean; currency: string; unpriced_models: string[] } | null {
  return s.lines.length ? { cost: s.cost, estimated: s.estimated, price_estimated: s.price_estimated, complete: s.complete, currency: s.currency, unpriced_models: s.unpriced_models } : null;
}

/** Where the automatic prices are saved: next to the SQLite file (/data in compose), also with Postgres; in memory for ":memory:". */
function autoPricesFile(config: Config): string | null {
  if (config.pricesAutoFile) {
    return config.pricesAutoFile;
  }
  return config.sqlitePath === ':memory:' ? null : join(dirname(config.sqlitePath), 'prices.auto.json');
}

const MAX_BATCH = 500;
/** How saved tool lists are built; a change reads the saved runs again from n8n. */
const TOOL_CALLS_VERSION = '2';

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function tokenFrom(req: FastifyRequest, headerName: string): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const h = req.headers[headerName];
  return Array.isArray(h) ? h[0] : h;
}

function requireToken(expected: string | undefined, headerName: string) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!expected) {
      return;
    }
    const got = tokenFrom(req, headerName);
    if (!got || !safeEqual(got, expected)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  };
}

const csv = (v: unknown): string[] | undefined => {
  if (typeof v !== 'string' || v.trim() === '') {
    return undefined;
  }
  const list = v.split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list.slice(0, 100) : undefined;
};

function timeParam(v: unknown, name: string): number | undefined {
  if (v === undefined || v === '') {
    return undefined;
  }
  const t = parseTime(v);
  if (t === null) {
    throw new ValidationError(`Invalid "${name}" time`);
  }
  return t;
}

const listQuerySchema = {
  type: 'object',
  properties: {
    from: { type: 'string' },
    to: { type: 'string' },
    status: { type: 'string' },
    workflow: { type: 'string' },
    outcome_tag: { type: 'string' },
    error_signature: { type: 'string', maxLength: 300 },
    error_item: { type: 'string', maxLength: 200 },
    failed_node: { type: 'string', maxLength: 300 },
    correlation_id: { type: 'string', maxLength: 200 },
    empty_result: { type: 'boolean' },
    reviewed: { type: 'boolean' },
    review_verdict: { type: 'string', enum: ['good', 'bad'] },
    q: { type: 'string', maxLength: 200 },
    limit: { type: 'integer', minimum: 1, maximum: 1000, default: 200 },
    offset: { type: 'integer', minimum: 0, default: 0 },
  },
} as const;

const reviewBodySchema = {
  type: 'object',
  required: ['node_name', 'run_index'],
  additionalProperties: false,
  properties: {
    node_name: { type: 'string', minLength: 1, maxLength: 512 },
    run_index: { type: 'integer', minimum: 0, maximum: 100000 },
    verdict: { anyOf: [{ type: 'string', enum: ['good', 'bad'] }, { type: 'null' }] },
    corrected_answer: { anyOf: [{ type: 'string', maxLength: 50000 }, { type: 'null' }] },
    note: { anyOf: [{ type: 'string', maxLength: 4000 }, { type: 'null' }] },
    // What the drawer showed; used only when n8n no longer has the execution data.
    prompt: { anyOf: [{ type: 'string', maxLength: 200000 }, { type: 'null' }] },
    answer: { anyOf: [{ type: 'string', maxLength: 200000 }, { type: 'null' }] },
    model: { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] },
  },
} as const;

const textOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

const stepQuerySchema = {
  type: 'object',
  required: ['node_name', 'run_index'],
  properties: { node_name: { type: 'string', minLength: 1, maxLength: 512 }, run_index: { type: 'integer', minimum: 0, maximum: 100000 } },
} as const;

const caseSchema = {
  type: 'object',
  required: ['execution_id', 'node_name', 'run_index'],
  additionalProperties: false,
  properties: {
    execution_id: { type: 'string', minLength: 1, maxLength: 64 },
    node_name: { type: 'string', minLength: 1, maxLength: 512 },
    run_index: { type: 'integer', minimum: 0, maximum: 100000 },
  },
} as const;

const variantSchema = {
  type: 'object',
  required: ['provider', 'model'],
  additionalProperties: false,
  properties: {
    label: { type: 'string', maxLength: 80 },
    provider: { type: 'string', enum: [...REPLAY_PROVIDERS] },
    model: { type: 'string', minLength: 1, maxLength: 200 },
    // replaces each case's own system prompt; null or absent keeps it
    system_prompt: { anyOf: [{ type: 'string', maxLength: 200000 }, { type: 'null' }] },
  },
} as const;

const comparisonBodySchema = {
  type: 'object',
  required: ['cases', 'variants'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', maxLength: 200 },
    cases: { type: 'array', minItems: 1, maxItems: 100, items: caseSchema },
    variants: { type: 'array', minItems: 2, maxItems: 4, items: variantSchema },
    // the number of calls the user confirmed: must match, so nothing runs that was not shown
    confirm_calls: { type: 'integer', minimum: 0 },
    // agent comparisons include the original model as a variant unless this is false
    baseline: { type: 'boolean' },
  },
} as const;

const toolKindBodySchema = {
  type: 'object',
  required: ['kind'],
  additionalProperties: false,
  properties: {
    // null goes back to the automatic label
    kind: { anyOf: [{ type: 'string', enum: ['read', 'write'] }, { type: 'null' }] },
  },
} as const;

const judgeBodySchema = {
  type: 'object',
  required: ['provider', 'model'],
  additionalProperties: false,
  properties: {
    provider: { type: 'string', enum: [...REPLAY_PROVIDERS] },
    model: { type: 'string', minLength: 1, maxLength: 200 },
    confirm_calls: { type: 'integer', minimum: 0 },
  },
} as const;

const blindBodySchema = {
  type: 'object',
  required: ['token', 'rating'],
  additionalProperties: false,
  properties: {
    token: { type: 'string', minLength: 1, maxLength: 64 },
    rating: { anyOf: [{ type: 'string', enum: ['good', 'bad'] }, { type: 'null' }] },
  },
} as const;

const replayBodySchema = {
  type: 'object',
  required: ['execution_id', 'node_name', 'run_index'],
  additionalProperties: false,
  properties: {
    execution_id: { type: 'string', minLength: 1, maxLength: 64 },
    node_name: { type: 'string', minLength: 1, maxLength: 512 },
    run_index: { type: 'integer', minimum: 0, maximum: 100000 },
    // Edited in the drawer; the original's are used when left out.
    provider: { type: 'string', enum: [...REPLAY_PROVIDERS] },
    model: { type: 'string', minLength: 1, maxLength: 200 },
    system_prompt: { type: 'string', maxLength: 200000 },
    user_prompt: { type: 'string', maxLength: 200000 },
  },
} as const;

const ingestBodySchema = {
  anyOf: [
    { type: 'object' },
    { type: 'array', minItems: 1, maxItems: MAX_BATCH, items: { type: 'object' } },
  ],
} as const;

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, store, n8n } = deps;
  const app = Fastify({
    logger:
      deps.logger ??
      ({
        level: config.logLevel,
        redact: ['req.headers.authorization', 'req.headers["x-n8n-api-key"]', 'req.headers["x-ingest-token"]', 'req.headers["x-read-token"]'],
      } as object),
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: true,
  });

  const replayPaths = [...new Set([REPLAY_PATH, webhookPathOf(config.replayWebhookUrl)].filter((p): p is string => p !== null))];
  const catalog = new WorkflowCatalog(n8n, config.telemetryWorkflows, undefined, replayPaths);
  const helperRuns = new HelperRunFilter(catalog, store, app.log, { enabled: n8n.configured, retryMs: deps.helperRetryMs });
  const autoPrices =
    deps.autoPrices ?? new AutoPrices({ enabled: config.pricesAutoUpdate, url: config.pricesUrl, file: config.pricesAutoUpdate ? autoPricesFile(config) : null, log: app.log });
  const prices = new PriceBook(config.pricesFile, app.log, autoPrices);
  // The key for hashes of tool call arguments: kept in the database, never logged or returned.
  let hashKeyLoad: Promise<HashKey> | null = null;
  const hashKey = () => (hashKeyLoad ??= loadHashKey(store).catch((err: unknown) => {
    hashKeyLoad = null;
    throw err;
  }));
  const enricher = new Enricher(store, n8n, {
      delayMs: config.enrichDelayMs,
      maxAttempts: config.enrichMaxAttempts,
      captureWebhookData: config.captureWebhookData,
      webhookMaxBodyBytes: config.webhookMaxBodyBytes,
      correlationPaths: config.correlationIdPaths,
      maskFields: config.maskFields,
      emptyResultCheck: config.emptyResultCheck,
      resultWorkflows: config.emptyResultWorkflows,
      tokenCountCheck: config.tokenCountCheck,
      waitTimeCheck: config.waitTimeCheck,
      maxItemsPerNode: config.maxItemsPerNode,
      catalog,
      toolCallMaxBytes: config.toolCallMaxBytes,
      hashKey,
    }, app.log);
  const missedRuns = new MissedRunPoller(
    store,
    n8n,
    catalog,
    enricher,
    { intervalMs: config.missedRunPollMs, lookbackMs: config.missedRunLookbackMs, maxPerPoll: config.missedRunMaxPerPoll },
    app.log
  );
  let tokenBackfill: NodeJS.Timeout | undefined;
  const alerter = config.alertWebhookUrl
    ? new Alerter(store, {
        url: config.alertWebhookUrl,
        token: config.alertWebhookToken,
        maskFields: config.maskFields,
        dashboardUrl: config.alertDashboardUrl,
        fetchImpl: deps.alertFetch,
        pollMs: deps.alertPollMs,
        log: app.log,
      })
    : null;
  app.addHook('onClose', async () => {
    clearTimeout(tokenBackfill);
    missedRuns.stop();
    helperRuns.close();
    alerter?.stop();
    enricher.close();
    autoPrices.stop();
  });
  app.addHook('onReady', async () => missedRuns.start());
  // Model prices from LiteLLM's list: in the background, now and every 24 hours; never holds up startup.
  app.addHook('onReady', async () => autoPrices.start());
  // Runs of helper workflows saved from traces (before they were skipped, or while n8n was unreachable).
  app.addHook('onReady', async () => {
    if (config.tracesEnabled) {
      void helperRuns.sweep().catch((err: unknown) => app.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'helper workflow check failed'));
    }
  });
  app.addHook('onReady', async () => alerter?.start());
  // Token counts for stored runs n8n still has; in the background so startup is not held up.
  app.addHook('onReady', async () => {
    if (!enricher.enabled) {
      return;
    }
    tokenBackfill = setTimeout(() => {
      if (!enricher.enabled) {
        return;
      }
      enricher
        .backfillExecutionData()
        .then((r) => r.checked + r.missing + r.failed > 0 && app.log.info(r, 'filled in token counts and waiting times'))
        .then(() => enricher.backfillModelTokens())
        .then((r) => r && r.checked + r.missing + r.failed > 0 && app.log.info(r, 'filled in tokens per model, for cost'))
        // saved tool lists are read again once when how they are built changes (2: a human review tool names its gated tools);
        // a run n8n no longer has keeps what was saved
        .then(async () => {
          if ((await store.getMeta('tool_calls_version')) !== TOOL_CALLS_VERSION) {
            const n = await store.rereadToolCalls();
            await store.setMeta('tool_calls_version', TOOL_CALLS_VERSION);
            if (n > 0) {
              app.log.info({ runs: n }, 'reading the saved tool calls of agent runs again, for an updated tool list');
            }
          }
        })
        .then(() => enricher.backfillToolCalls())
        .then((r) => r && r.checked + r.missing + r.failed > 0 && app.log.info(r, 'saved the tool calls of stored agent runs, for replays'))
        .catch((err: unknown) => app.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'execution data backfill failed'));
    }, 5_000).unref();
  });
  // The enrichment queue is in memory: resume it for recent rows that still lack timing.
  app.addHook('onReady', async () => {
    if (!enricher.enabled) {
      return;
    }
    const ids = await store.missingTiming(Date.now() - 86_400_000, 1000);
    ids.forEach((id) => enricher.schedule(id));
    if (ids.length) {
      app.log.info({ count: ids.length }, 'resumed execution enrichment');
    }
  });

  await app.register(cors, {
    origin: config.corsOrigins === '*' ? true : config.corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Read-Token', 'X-Ingest-Token'],
    maxAge: 600,
  });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    if (err instanceof ValidationError || err.validation) {
      return reply.code(400).send({ error: 'bad_request', message: err.message });
    }
    if (err instanceof UpstreamError) {
      return reply.code(err.statusCode).send({ error: 'upstream', message: err.message, upstream_status: err.upstreamStatus ?? null });
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: 'request_error', message: err.message });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'internal', message: 'Internal server error' });
  });

  const withUrl = (row: ExecutionRow) => ({
    ...row,
    n8n_url: n8nExecutionUrl(config.n8nPublicUrl, row.workflow_id, row.execution_id) ?? row.execution_url,
  });

  // Friendly index for people who open the sidecar URL in a browser.
  app.get('/', async () => ({
    service: 'n8n-telemetry-sidecar',
    message: 'This is the telemetry API used by the Grafana "Telescope for n8n" panel. Open Grafana to view the data.',
    n8n_api_configured: n8n.configured,
    endpoints: {
      health: 'GET /health',
      ingest_error: 'POST /ingest/error',
      ingest_run: 'POST /ingest/run',
      otlp_traces: 'POST /v1/traces (n8n OpenTelemetry, protobuf or JSON)',
      executions: 'GET /api/executions?from=&to=&status=&workflow=&outcome_tag=&error_signature=&failed_node=&error_item=&correlation_id=&empty_result=true&reviewed=true&review_verdict=good|bad&q=&limit=&offset=',
      execution: 'GET /api/executions/:executionId',
      webhook_data: 'GET /api/executions/:executionId/webhook',
      stats: 'GET /api/stats?from=&to=&workflow=&all_runs=true',
      daily_totals: 'GET /api/stats/daily?from=&to=&workflow=',
      n8n_execution: 'GET /api/n8n/execution/:executionId',
      reviews: 'GET|PUT|DELETE /api/executions/:executionId/reviews',
      replay_status: 'GET /api/replay/status',
      replay_source: 'GET /api/executions/:executionId/replay-source?node_name=&run_index=',
      replay: 'POST /api/replay (one model call through the Telescope Replay webhook; needs READ_TOKEN)',
      replays: 'GET /api/executions/:executionId/replays?node_name=&run_index=',
      all_reviews: 'GET /api/reviews?verdict=&limit=',
      comparisons: 'POST /api/comparisons/plan, POST|GET /api/comparisons, GET|DELETE /api/comparisons/:id',
      polling: 'GET /api/polling',
      cost: 'GET /api/prices, POST /api/prices/refresh (needs READ_TOKEN), GET /api/cost, GET /api/executions/:id/cost, GET /api/comparisons/:id/cost',
      scores: 'GET /api/comparisons/:id/score, GET|PUT /api/comparisons/:id/blind, POST /api/comparisons/:id/judge[/plan]',
      error_group_state: 'GET|PUT /api/error-groups/state',
      models_compare: 'GET /api/models/compare?from=&to=&workflow= (saved runs by model)',
      setup: 'GET /api/setup (what is set up; no secrets)',
    },
  }));

  app.get('/health', async () => {
    let db = false;
    try {
      db = await store.ping();
    } catch {
      db = false;
    }
    return { ok: db, db, n8n_configured: n8n.configured, enrich_pending: enricher.pendingCount, missed_run_poll: missedRuns.enabled, traces: config.tracesEnabled };
  });

  // n8n checks the OTLP endpoint with a bare HEAD request at startup (no token); it reveals nothing.
  app.head('/v1/traces', async (_req, reply) => reply.code(config.tracesEnabled ? 200 : 404).send());

  // ---------------------------------------------------------------- ingestion (n8n -> sidecar)
  await app.register(async (ingest) => {
    ingest.addHook('onRequest', requireToken(config.ingestToken, 'x-ingest-token'));

    // Runs of the Telescope Replay workflow are not results: an error workflow may still report them. Skipped
    // by name, and by what the workflow is once a Replay webhook is set up.
    const isReplayRun = async (ev: TelemetryEvent): Promise<boolean> => {
      if (ev.workflow_name && /^telescope replay$/i.test(ev.workflow_name.trim())) {
        return true;
      }
      return Boolean(ev.workflow_id && config.replayWebhookUrl && n8n.configured && (await catalog.get(ev.workflow_id)).kind?.replay);
    };

    const handle = async (all: TelemetryEvent[]) => {
      const rows: ExecutionRow[] = [];
      const events: TelemetryEvent[] = [];
      for (const ev of all) {
        if (!(await isReplayRun(ev))) {
          events.push(ev);
        }
      }
      for (const ev of events) {
        const row = await store.upsert(ev);
        rows.push(row);
        if (
          row.execution_id &&
          (row.duration_ms === null ||
            row.started_at === null ||
            enricher.needsEmptyCheck(row) ||
            enricher.needsTokenCheck(row) ||
            enricher.needsDataRead(row) ||
            enricher.needsErrorDetails(row) ||
            (config.captureWebhookData && !(await store.hasPayload(row.execution_id).catch(() => true))))
        ) {
          enricher.schedule(row.execution_id);
        }
      }
      return {
        ok: true,
        count: rows.length,
        results: rows.map((r) => ({ id: r.id, execution_id: r.execution_id, status: r.status, outcome_tag: r.outcome_tag })),
      };
    };

    ingest.post('/ingest/error', { schema: { body: ingestBodySchema } }, async (req, reply) => {
      const body = req.body as unknown;
      const items = Array.isArray(body) ? body : [body];
      const now = Date.now();
      reply.code(202);
      return handle(items.map((i) => normalizeErrorPayload(i, now)));
    });

    ingest.post('/ingest/run', { schema: { body: ingestBodySchema } }, async (req, reply) => {
      const body = req.body as unknown;
      const items = Array.isArray(body) ? body : [body];
      const now = Date.now();
      reply.code(202);
      return handle(items.map((i) => normalizeRunPayload(i, { highTokenThreshold: config.highTokenThreshold }, now)));
    });

    // n8n's own OpenTelemetry traces (N8N_OTEL_*): one more source of runs, matched to the others by execution id.
    // Its own scope, so the body is read as raw bytes (protobuf or JSON, maybe gzip) only on this route.
    await ingest.register(async (otlp) => {
      otlp.removeAllContentTypeParsers();
      otlp.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_TRACE_BODY_BYTES }, (_req, body, done) => done(null, body));

      otlp.post('/v1/traces', { bodyLimit: MAX_TRACE_BODY_BYTES }, async (req, reply) => {
        if (!config.tracesEnabled) {
          return reply.code(404).send({ error: 'traces_disabled', message: 'Trace ingestion is turned off (TRACES_ENABLED=false)' });
        }
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const { spans, json } = decodeTraceRequest(body, req.headers['content-type'], req.headers['content-encoding'] as string | undefined);
        const batch = groupSpans(spans);
        const ids = new Set([...batch.workflowSpans.keys(), ...batch.nodes.map((nd) => nd.execution_id)]);
        // Telemetry and error workflows are skipped, as by the missed-run check. When n8n cannot be asked which
        // kind a workflow is, the run is saved and checked again later.
        const helpers = new Set<string>();
        let unchecked = false;
        for (const id of ids) {
          const workflowId = batch.identity.get(id)?.workflow_id ?? (await store.getByExecutionId(id))?.workflow_id;
          const helper = await helperRuns.verdict(workflowId, traceModeOf(batch.workflowSpans.get(id) ?? []));
          if (helper) {
            helpers.add(id);
            ids.delete(id);
          }
          unchecked ||= helper === null;
        }
        await store.saveTraceNodes(batch.nodes.filter((nd) => !helpers.has(nd.execution_id)));
        const events: TelemetryEvent[] = [];
        for (const id of ids) {
          // Node spans can arrive in an earlier request than their run's span: work from every node saved so far.
          events.push(
            traceEvent(id, batch.workflowSpans.get(id) ?? [], await store.traceNodes(id), await store.getByExecutionId(id), { highTokenThreshold: config.highTokenThreshold }, batch.identity.get(id))
          );
        }
        const res = await handle(events);
        for (const id of ids) {
          await store.saveModelTokens(id, traceModelTokens(await store.traceNodes(id)), 'trace');
        }
        if (unchecked) {
          helperRuns.later();
        }
        req.log.debug({ spans: spans.length, runs: res.count, helper_runs: helpers.size, ignored: batch.ignored }, 'traces received');
        // OTLP: an empty ExportTraceServiceResponse means everything was accepted.
        return json ? reply.code(200).send({}) : reply.code(200).type('application/x-protobuf').send(Buffer.alloc(0));
      });
    });
  });

  // ---------------------------------------------------------------- read API (Grafana -> sidecar)
  await app.register(async (api) => {
    api.addHook('onRequest', requireToken(config.readToken, 'x-read-token'));

    api.get('/api/executions', { schema: { querystring: listQuerySchema } }, async (req) => {
      const q = req.query as Record<string, unknown>;
      const res = await store.list({
        from: timeParam(q.from, 'from'),
        to: timeParam(q.to, 'to'),
        status: csv(q.status),
        workflow: csv(q.workflow),
        outcome_tag: csv(q.outcome_tag),
        error_signature: typeof q.error_signature === 'string' && q.error_signature ? q.error_signature : undefined,
        error_item: typeof q.error_item === 'string' && q.error_item ? q.error_item : undefined,
        // "failed_node=" (empty) selects executions without a failed node
        failed_node: typeof q.failed_node === 'string' ? q.failed_node || null : undefined,
        correlation_id: typeof q.correlation_id === 'string' && q.correlation_id ? q.correlation_id : undefined,
        empty_result: q.empty_result === true ? true : undefined,
        reviewed: typeof q.reviewed === 'boolean' ? q.reviewed : undefined,
        review_verdict: q.review_verdict === 'good' || q.review_verdict === 'bad' ? q.review_verdict : undefined,
        q: typeof q.q === 'string' && q.q.trim() ? q.q.trim() : undefined,
        limit: Number(q.limit ?? 200),
        offset: Number(q.offset ?? 0),
      });
      const tokens = await store.modelTokens(res.items.map((r) => r.execution_id).filter((id): id is string => Boolean(id)));
      return {
        total: res.total,
        items: res.items.map((r) => ({ ...withUrl(r), cost: costBrief(costOf(tokens.get(r.execution_id ?? '') ?? [], prices, r.ts)) })),
      };
    });

    api.get('/api/executions/:id', async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!SAFE_ID.test(id)) {
        throw new ValidationError('Invalid execution id');
      }
      const row = await store.getByExecutionId(id);
      if (!row) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Node runs from n8n's trace: items in/out, model and tokens per node.
      return { ...withUrl(row), trace_nodes: row.has_trace_event ? await store.traceNodes(id) : [] };
    });

    // ------------------------------------------------------------ cost: tokens per model × the prices
    api.get('/api/prices', async () => prices.current());

    // Downloads the automatic prices now. Needs READ_TOKEN: it makes the sidecar download from the internet.
    api.post('/api/prices/refresh', async (_req, reply) => {
      if (!config.readToken) {
        return reply.code(409).send({ error: 'read_token_required', message: 'Set READ_TOKEN to refresh prices from Grafana.' });
      }
      if (!autoPrices.enabled) {
        return reply.code(409).send({ error: 'auto_prices_off', message: 'Automatic prices are off (PRICES_AUTO_UPDATE=false).' });
      }
      const result = await autoPrices.refresh();
      return { ...result, prices: prices.current() };
    });

    api.get('/api/executions/:id/cost', async (req) => {
      const { id } = req.params as { id: string };
      if (!SAFE_ID.test(id)) {
        throw new ValidationError('Invalid execution id');
      }
      const row = await store.getByExecutionId(id);
      return costOf((await store.modelTokens([id])).get(id) ?? [], prices, row?.ts ?? null);
    });

    api.get(
      '/api/cost',
      { schema: { querystring: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, workflow: { type: 'string' } } } } },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        const rows = await store.modelTokensByWorkflow({ from: timeParam(q.from, 'from'), to: timeParam(q.to, 'to'), workflow: csv(q.workflow) });
        const byWorkflow = new Map<string, typeof rows>();
        for (const r of rows) {
          byWorkflow.set(r.workflow_id, [...(byWorkflow.get(r.workflow_id) ?? []), r]);
        }
        const workflows = [...byWorkflow.values()].map((rs) => {
          const s = costOf(rs, prices);
          return {
            workflow_id: rs[0]!.workflow_id || null,
            workflow_name: rs[0]!.workflow_name,
            // a run with two models is one run
            runs: rs[0]!.runs,
            input_tokens: rs.reduce((n, r) => n + (r.input_tokens ?? 0), 0),
            output_tokens: rs.reduce((n, r) => n + (r.output_tokens ?? 0), 0),
            cost: s.cost,
            estimated: s.estimated,
            price_estimated: s.price_estimated,
            complete: s.complete,
            unpriced_models: s.unpriced_models,
          };
        });
        workflows.sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1) || b.input_tokens + b.output_tokens - (a.input_tokens + a.output_tokens));
        const total = costOf(rows, prices);
        return { prices: prices.current(), total: { ...total, lines: undefined }, workflows, models: [...total.lines].sort(byTokens) };
      }
    );

    // Saved runs compared by model: success rate, tokens, cost, time without waiting, tools and errors (no model is called).
    api.get(
      '/api/models/compare',
      { schema: { querystring: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, workflow: { type: 'string' } } } } },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        const rows = await store.modelRuns({ from: timeParam(q.from, 'from'), to: timeParam(q.to, 'to'), workflow: csv(q.workflow) });
        const tools = await store.toolNamesByRun([...new Set(rows.map((r) => r.execution_id))]);
        return { min_runs: MIN_RUNS, runs: new Set(rows.map((r) => r.execution_id)).size, models: compareModels(rows, tools, prices) };
      }
    );

    // What is set up, for a settings page: yes/no and counts only, never a secret, token or webhook address.
    api.get('/api/setup', async () => {
      const p = prices.current();
      const replayOff = replayDisabledReason(config);
      return {
        database: store.dialect,
        n8n_api: n8n.configured,
        n8n_public_url: Boolean(config.n8nPublicUrl),
        read_token: Boolean(config.readToken),
        ingest_token: Boolean(config.ingestToken),
        tracing: { enabled: config.tracesEnabled },
        missed_run_poll: { enabled: missedRuns.enabled, interval_ms: config.missedRunPollMs },
        replay: { enabled: replayOff === null, reason: replayOff, max_calls: config.replayMaxCalls, max_tool_steps: config.replayMaxToolSteps },
        prices: {
          file_loaded: p.loaded,
          file_prices: p.prices.length,
          currency: p.currency,
          error: p.error,
          auto: p.auto ? { enabled: p.auto.enabled, used: p.auto.used, fetched_at: p.auto.fetched_at, models: p.auto.model_count, note: p.auto.note } : null,
        },
        alerts: { enabled: Boolean(config.alertWebhookUrl), token: Boolean(config.alertWebhookToken), delay_ms: config.alertDelayMs, dashboard_link: Boolean(config.alertDashboardUrl) },
        retention_days: config.retentionDays || null,
      };
    });

    // How reading n8n goes: warnings when runs may be deleted from n8n before they are read, and the rate limit.
    api.get('/api/polling', async () => {
      const rl = n8n.rateLimit?.() ?? null;
      return { ...missedRuns.status(), n8n_configured: n8n.configured, rate_limit: rl };
    });

    // Redacted webhook request captured for an execution (kept after n8n prunes the execution).
    api.get('/api/executions/:id/webhook', async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!SAFE_ID.test(id)) {
        throw new ValidationError('Invalid execution id');
      }
      const payload = await store.getPayload(id);
      if (!payload) {
        return reply.code(404).send({ error: 'not_found', message: 'No webhook data stored for this execution' });
      }
      return payload;
    });

    api.get(
      '/api/stats',
      {
        schema: {
          querystring: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, workflow: { type: 'string' }, all_runs: { type: 'boolean' } } },
        },
      },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        return store.stats({ from: timeParam(q.from, 'from'), to: timeParam(q.to, 'to'), workflow: csv(q.workflow), all_runs: q.all_runs === true });
      }
    );

    // Daily totals per workflow (counted like n8n Insights), also for days whose detailed rows were pruned.
    api.get(
      '/api/stats/daily',
      { schema: { querystring: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, workflow: { type: 'string' } } } } },
      async (req) => {
        const q = req.query as Record<string, unknown>;
        return { items: await store.daily({ from: timeParam(q.from, 'from'), to: timeParam(q.to, 'to'), workflow: csv(q.workflow) }) };
      }
    );

    const loadInspection = async (id: string) => {
      const execution = await n8n.getExecution(id);
      const workflowId = execution.workflowId !== undefined && execution.workflowId !== null ? String(execution.workflowId) : null;
      // The public API response may not embed workflowData; fetch it (best effort) for node types & models.
      const workflow = execution.workflowData || !workflowId ? null : await n8n.getWorkflow(workflowId);
      const inspection = inspectExecution(execution, {
        maxItemsPerNode: config.maxItemsPerNode,
        workflow,
        n8nUrl: n8nExecutionUrl(config.n8nPublicUrl, workflowId, id),
      });
      return { execution, inspection, workflow: (execution.workflowData as Record<string, unknown> | undefined) ?? workflow };
    };

    // Server-side proxy: the n8n API key never leaves this process.
    api.get(
      '/api/n8n/execution/:id',
      { schema: { querystring: { type: 'object', properties: { raw: { type: 'boolean', default: false } } } } },
      async (req) => {
        const { id } = req.params as { id: string };
        const { raw } = req.query as { raw?: boolean };
        if (!SAFE_ID.test(id)) {
          throw new ValidationError('Invalid execution id');
        }
        const { execution, inspection } = await loadInspection(id);
        if (!inspection.execution.workflow_name) {
          inspection.execution.workflow_name = (await store.getByExecutionId(id))?.workflow_name ?? null;
        }
        return raw ? { ...inspection, raw: execution } : inspection;
      }
    );

    // Error groups: mark one fixed (its next failure reopens it, with an alert), or open again.
    api.get('/api/error-groups/state', async () => ({ alerts: Boolean(alerter), items: await store.groupStates() }));
    api.put(
      '/api/error-groups/state',
      {
        schema: {
          body: {
            type: 'object',
            required: ['error_signature', 'fixed'],
            additionalProperties: false,
            properties: {
              error_signature: { type: 'string', minLength: 1, maxLength: 300 },
              failed_node: { anyOf: [{ type: 'string', maxLength: 512 }, { type: 'null' }] },
              fixed: { type: 'boolean' },
            },
          },
        },
      },
      async (req, reply) => {
        const b = req.body as { error_signature: string; failed_node?: string | null; fixed: boolean };
        const state = await store.setGroupFixed(b.error_signature, b.failed_node || null, b.fixed);
        if (!state) {
          return reply.code(404).send({ error: 'not_found', message: 'No such error group' });
        }
        return state;
      }
    );

    // Reviews of AI answers. A review keeps a copy of the prompt and answer, and keeps its run, until deleted.
    const reviewRun = async (id: string, reply: FastifyReply) => {
      if (!SAFE_ID.test(id)) {
        throw new ValidationError('Invalid execution id');
      }
      const row = await store.getByExecutionId(id);
      if (!row) {
        reply.code(404).send({ error: 'not_found', message: 'The sidecar has no record of this run' });
      }
      return row;
    };

    api.get('/api/executions/:id/reviews', async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!(await reviewRun(id, reply))) {
        return reply;
      }
      return { items: await store.reviews(id) };
    });

    api.put('/api/executions/:id/reviews', { schema: { body: reviewBodySchema } }, async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!(await reviewRun(id, reply))) {
        return reply;
      }
      const b = req.body as Record<string, unknown>;
      const node_name = String(b.node_name);
      const run_index = Number(b.run_index);
      const verdict = b.verdict === 'good' || b.verdict === 'bad' ? b.verdict : null;
      const corrected_answer = textOrNull(b.corrected_answer);
      const note = textOrNull(b.note);
      if (!verdict && !corrected_answer && !note) {
        throw new ValidationError('Mark the answer good or bad, or add a corrected answer or a note (to remove a review, delete it)');
      }
      // The prompt and answer come from n8n's own data when it still has the run; what the drawer showed is
      // only a fallback. Once saved, they are not replaced.
      let llm: { prompt: string | null; response: string | null; model: string | null } | null = null;
      let fromN8n = false;
      if (n8n.configured) {
        try {
          const node = (await loadInspection(id)).inspection.nodes.find((n) => n.name === node_name && n.run_index === run_index);
          if (!node?.llm) {
            throw new ValidationError(`No AI answer at node "${node_name}" (run ${run_index}) in this run`);
          }
          llm = node.llm;
          fromN8n = true;
        } catch (err) {
          if (err instanceof ValidationError || !(err instanceof UpstreamError)) {
            throw err;
          }
          // n8n no longer has the run (or cannot be reached): fall back to what the drawer showed
        }
      }
      const review = await store.saveReview({
        execution_id: id,
        node_name,
        run_index,
        verdict,
        corrected_answer,
        note,
        prompt: fromN8n ? (llm?.prompt ?? null) : textOrNull(b.prompt),
        answer: fromN8n ? (llm?.response ?? null) : textOrNull(b.answer),
        model: fromN8n ? (llm?.model ?? null) : textOrNull(b.model),
      });
      return review;
    });

    api.delete(
      '/api/executions/:id/reviews',
      {
        schema: {
          querystring: { type: 'object', properties: { node_name: { type: 'string', minLength: 1, maxLength: 512 }, run_index: { type: 'integer', minimum: 0 } } },
        },
      },
      async (req, reply) => {
        const { id } = req.params as { id: string };
        if (!(await reviewRun(id, reply))) {
          return reply;
        }
        const q = req.query as { node_name?: string; run_index?: number };
        if ((q.node_name === undefined) !== (q.run_index === undefined)) {
          throw new ValidationError('Give both node_name and run_index to delete one review, or neither to delete all of the run');
        }
        const deleted = await store.deleteReviews(id, q.node_name !== undefined ? { node_name: q.node_name, run_index: q.run_index! } : undefined);
        return { deleted };
      }
    );

    // ------------------------------------------------------------ replay (costs money: needs READ_TOKEN)
    // One AI step's prompt sent again, through the Telescope Replay webhook, never the workflow. An agent's tool calls
    // are answered with the responses saved from the original run: no tool is ever run.
    api.get('/api/replay/status', async () => {
      const reason = replayDisabledReason(config);
      return {
        enabled: reason === null,
        reason,
        providers: REPLAY_PROVIDERS,
        max_output_tokens: config.replayMaxOutputTokens,
        max_calls: config.replayMaxCalls,
        max_tool_steps: config.replayMaxToolSteps,
      };
    });

    /** The saved agent run an AI step belongs to, and your read/write labels of its tools. */
    const agentContext = async (src: Pick<ReplaySource, 'execution_id' | 'node_name' | 'run_index' | 'start_time' | 'workflow_id'>): Promise<{ run: StoredAgentRun; kinds: Map<string, ToolKind> } | null> => {
      const run = agentRunFor(await store.agentToolRuns(src.execution_id), { node_name: src.node_name, run_index: src.run_index, start_time: src.start_time });
      if (!run) {
        return null;
      }
      const wf = src.workflow_id ?? run.workflow_id;
      return { run, kinds: wf ? await store.toolKinds(wf) : new Map() };
    };

    const withToolData = async (src: ReplaySource): Promise<ReplaySource> => {
      const ctx = await agentContext(src);
      if (!ctx) {
        src.tool_data = null;
        if (src.original_tools.length) {
          src.notes = [
            ...src.notes.filter((n) => !n.startsWith('The original answer could use tools')),
            `No tool data: the original step could use tools (${src.original_tools.join(', ')}), but none of its tool calls were saved (the run is from before they were saved, or n8n no longer had its data). This replay calls the model once with no tools, so it is not an agent test.`,
          ];
        } else if (src.source === 'masked_copy') {
          src.notes.push('No tool calls were saved for this step: this replay calls the model once with no tools.');
        }
        return src;
      }
      const { run, kinds } = ctx;
      // start from the agent's input: the replay makes its own AI and tool turns
      const input = agentInput(src.user_prompt);
      src.user_prompt = input.user_prompt;
      src.tool_data = {
        agent_node: run.agent_node,
        agent_run: run.agent_run,
        tools: run.tools.map((t) => ({ ...t, effective_kind: kinds.get(t.name) ?? t.kind, kind_source: kinds.has(t.name) ? 'yours' : 'auto' })),
        calls: run.calls.map(({ seq, tool_name, arguments: args, response, error, approval, truncated }) => ({ seq, tool_name, arguments: args, response, error, approval, truncated })),
        final_answer_tool: run.output_schema !== null,
        estimated_calls: estimateCalls(run.calls.length, config.replayMaxToolSteps),
      };
      src.original_tools = run.tools.map((t) => t.name);
      src.notes = [
        ...src.notes.filter((n) => !n.startsWith('The original answer could use tools')),
        `An agent replay: the model gets the original tools (${run.tools.map((t) => t.name).join(', ') || 'none'}), and each tool call it makes is answered with the response saved from the original run (${run.calls.length} saved). No tool is run; a write tool's call is shown as "would have called". At most ${src.tool_data.estimated_calls} model calls.`,
        ...(input.dropped ? [`It starts from the agent's input: the original's later AI and tool turns (${input.dropped}) were left out of the prompt, since the replay makes its own.`] : []),
      ];
      return src;
    };

    /** The prompt of one AI step: n8n's copy when it still has the run, else the masked copy saved with a review. */
    const replaySource = async (id: string, nodeName: string, runIndex: number): Promise<ReplaySource | null> => {
      if (!SAFE_ID.test(id)) {
        throw new ValidationError('Invalid execution id');
      }
      let unavailable: 'gone' | 'unreachable' = 'gone';
      if (n8n.configured) {
        try {
          const { inspection, workflow } = await loadInspection(id);
          const src = sourceFromInspection(inspection, workflow, nodeName, runIndex);
          if (src) {
            src.workflow_name = src.workflow_name ?? (await store.getByExecutionId(id))?.workflow_name ?? null;
            return withToolData(src);
          }
        } catch (err) {
          if (!(err instanceof UpstreamError)) {
            throw err;
          }
          unavailable = err.upstreamStatus === 404 ? 'gone' : 'unreachable';
        }
      }
      const review = (await store.reviews(id)).find((r) => r.node_name === nodeName && r.run_index === runIndex);
      if (!review?.prompt) {
        return null;
      }
      const src = sourceFromReview(review);
      src.workflow_id = src.workflow_id ?? (await store.getByExecutionId(id))?.workflow_id ?? null;
      if (unavailable === 'unreachable' && n8n.configured) {
        src.notes[0] = src.notes[0]!.replace('n8n no longer has this run', 'n8n cannot be reached right now');
      }
      return withToolData(src);
    };

    const noSource = (reply: FastifyReply) =>
      reply.code(404).send({
        error: 'not_found',
        message: 'No AI prompt to replay at this step: n8n does not have it, and no review saved a copy of it',
      });

    api.get('/api/executions/:id/replay-source', { schema: { querystring: stepQuerySchema } }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const q = req.query as { node_name: string; run_index: number };
      return (await replaySource(id, q.node_name, q.run_index)) ?? noSource(reply);
    });

    api.get('/api/executions/:id/replays', { schema: { querystring: { type: 'object', properties: stepQuerySchema.properties } } }, async (req) => {
      const { id } = req.params as { id: string };
      if (!SAFE_ID.test(id)) {
        throw new ValidationError('Invalid execution id');
      }
      const q = req.query as { node_name?: string; run_index?: number };
      if ((q.node_name === undefined) !== (q.run_index === undefined)) {
        throw new ValidationError('Give both node_name and run_index, or neither');
      }
      return { items: await store.replays(id, q.node_name !== undefined ? { node_name: q.node_name, run_index: q.run_index! } : undefined) };
    });

    const webhook = (req: ReplayCall | AgentCallRequest) =>
      callReplayWebhook({ url: config.replayWebhookUrl!, token: config.replayWebhookToken!, timeoutMs: config.replayTimeoutMs, fetchImpl: deps.replayFetch }, req);

    /**
     * Replays one AI step, saved masked: one model call, or for an agent with saved tool calls a loop where each
     * tool call is answered from the saved responses (never a real tool). Returns the saved replay and the model's own answer.
     */
    const replayStep = async (
      src: ReplaySource,
      call: { provider: ReplayProvider; model: string; system_prompt: string; user_prompt: string },
      part?: { comparison_id: string; variant_index: number }
    ): Promise<{ saved: Replay; answer: string | null }> => {
      const { provider, model, system_prompt, user_prompt } = call;
      const ctx = await agentContext(src);
      let agent: AgentReplayDetails | null = null;
      let answer: { answer: string | null; model: string | null; input_tokens: number | null; output_tokens: number | null; duration_ms: number; error: string | null };
      if (ctx) {
        const started = Date.now();
        const max = estimateCalls(ctx.run.calls.length, config.replayMaxToolSteps);
        const res = await runAgentReplay({
          call: webhook,
          provider,
          model,
          system_prompt,
          user_prompt,
          tools: ctx.run.tools,
          kindOf: (t) => ctx.kinds.get(t.name) ?? t.kind,
          saved: ctx.run.calls,
          output_schema: ctx.run.output_schema,
          key: await hashKey(),
          maskFields: config.maskFields,
          max_calls: max,
          max_output_tokens: config.replayMaxOutputTokens,
        });
        answer = { answer: res.answer, model: res.answer_model, input_tokens: res.input_tokens, output_tokens: res.output_tokens, duration_ms: Date.now() - started, error: res.error };
        agent = {
          status: res.status,
          model_calls: res.model_calls,
          max_calls: max,
          saved_calls: ctx.run.calls.length,
          tool_calls: res.tool_calls,
          responses_hash: createHash('sha256').update(JSON.stringify(res.responses_given)).digest('hex').slice(0, 16),
        };
      } else {
        answer = await webhook({ provider, model, system_prompt, user_prompt, max_output_tokens: config.replayMaxOutputTokens });
      }
      const saved = await store.saveReplay({
        execution_id: src.execution_id,
        node_name: src.node_name,
        run_index: src.run_index,
        workflow_id: src.workflow_id,
        workflow_name: src.workflow_name,
        source: src.source,
        provider,
        model,
        answer_model: answer.model && answer.model !== model ? answer.model : null,
        system_prompt,
        user_prompt,
        edited: system_prompt !== src.system_prompt || user_prompt !== src.user_prompt || model !== src.model,
        answer: answer.answer,
        error: answer.error,
        input_tokens: answer.input_tokens,
        output_tokens: answer.output_tokens,
        duration_ms: answer.duration_ms,
        original_model: src.model,
        original_answer: src.original_answer,
        original_tools: src.original_tools,
        comparison_id: part?.comparison_id ?? null,
        variant_index: part?.variant_index ?? null,
        tool_mode: ctx ? 'agent' : src.original_tools.length ? 'no_tool_data' : null,
        agent,
      });
      app.log.info(
        { replay: saved.id, execution_id: saved.execution_id, comparison: part?.comparison_id, provider, model, ok: answer.error === null, agent: agent ? { status: agent.status, model_calls: agent.model_calls } : undefined },
        'replayed an AI step'
      );
      return { saved, answer: answer.answer };
    };

    api.post('/api/replay', { schema: { body: replayBodySchema } }, async (req, reply) => {
      const reason = replayDisabledReason(config);
      if (reason !== null) {
        return reply.code(409).send({ error: 'replay_off', message: reason });
      }
      const b = req.body as { execution_id: string; node_name: string; run_index: number; provider?: ReplayProvider; model?: string; system_prompt?: string; user_prompt?: string };
      const src = await replaySource(b.execution_id, b.node_name, b.run_index);
      if (!src) {
        return noSource(reply);
      }
      const provider = b.provider ?? src.provider;
      const model = b.model?.trim() || src.model;
      if (!provider) {
        throw new ValidationError(`Pick the provider of model "${model ?? '?'}": ${REPLAY_PROVIDERS.join(' or ')}`);
      }
      if (!model) {
        throw new ValidationError('Give the model to replay with');
      }
      const system_prompt = b.system_prompt ?? src.system_prompt;
      const user_prompt = b.user_prompt ?? src.user_prompt;
      if (!user_prompt.trim()) {
        throw new ValidationError('The user prompt is empty: there is nothing to replay');
      }
      const { saved, answer } = await replayStep(src, { provider, model, system_prompt, user_prompt });
      // the answer as the model gave it; the saved copy is masked
      return { ...saved, system_prompt, user_prompt, answer, notes: src.notes };
    });

    // A workflow's agent tools, as saved from its runs, with their read/write label (automatic, or yours).
    api.get('/api/workflows/:id/tools', async (req) => {
      const { id } = req.params as { id: string };
      if (!SAFE_ID.test(id)) {
        throw new ValidationError('Invalid workflow id');
      }
      const kinds = await store.toolKinds(id);
      const tools = new Map<string, { name: string; node_name: string; node_type: string | null; description: string; schema_source: string; auto_kind: ToolKind; kind_reason: string; kind: ToolKind; kind_source: 'auto' | 'yours'; agent_node: string }>();
      for (const run of await store.workflowAgentRuns(id)) {
        for (const t of run.tools) {
          if (!tools.has(t.name)) {
            const mine = kinds.get(t.name);
            tools.set(t.name, {
              name: t.name, node_name: t.node_name, node_type: t.node_type, description: t.description, schema_source: t.schema_source,
              auto_kind: t.kind, kind_reason: t.kind_reason, kind: mine ?? t.kind, kind_source: mine ? 'yours' : 'auto', agent_node: run.agent_node,
            });
          }
        }
      }
      return { items: [...tools.values()] };
    });

    api.put('/api/workflows/:id/tools/:tool/kind', { schema: { body: toolKindBodySchema } }, async (req) => {
      const { id, tool } = req.params as { id: string; tool: string };
      if (!SAFE_ID.test(id) || !/^[A-Za-z0-9_-]{1,64}$/.test(tool)) {
        throw new ValidationError('Invalid workflow id or tool name');
      }
      const { kind } = req.body as { kind: ToolKind | null };
      await store.setToolKind(id, tool, kind);
      return { name: tool, kind: kind ?? null, kind_source: kind ? 'yours' : 'auto' };
    });

    // ------------------------------------------------------------ comparisons (cost money: needs READ_TOKEN)
    // Saved AI steps x 2 to 4 variants (a model, and optionally a system prompt). The user confirms the count first.
    api.get('/api/reviews', { schema: { querystring: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 1000 }, verdict: { type: 'string', enum: ['good', 'bad'] } } } } }, async (req) => {
      const q = req.query as { limit?: number; verdict?: 'good' | 'bad' };
      return { items: await store.allReviews(q) };
    });

    type ComparisonBody = {
      name?: string;
      cases: ComparisonCase[];
      variants: Array<Partial<ComparisonVariant> & { provider: ReplayProvider; model: string }>;
      baseline?: boolean;
      confirm_calls?: number;
    };
    const BASELINE: ComparisonVariant = { label: 'Original model', provider: 'original', model: 'original', system_prompt: null, baseline: true };
    /** The cases and variants, with each case's prompt source and its model calls (an agent replay makes several). */
    const planOf = async (b: ComparisonBody) => {
      const seen = new Set<string>();
      const cases = b.cases.filter((c) => {
        const key = `${c.execution_id}\u0000${c.node_name}\u0000${c.run_index}`;
        if (seen.has(key) || !SAFE_ID.test(c.execution_id)) {
          return false;
        }
        seen.add(key);
        return true;
      });
      const variants: ComparisonVariant[] = b.variants.map((v, i) => ({
        label: v.label?.trim() || String.fromCharCode(65 + i),
        provider: v.provider,
        model: v.model.trim(),
        system_prompt: typeof v.system_prompt === 'string' && v.system_prompt.trim() ? v.system_prompt : null,
      }));
      if (variants.some((v) => !v.model)) {
        throw new ValidationError('Every variant needs a model');
      }
      // which cases have a prompt to replay, where it comes from, and how many model calls each makes (reading costs nothing)
      const sources = new Map<string, ReplaySource | null>();
      const planned = [];
      for (const c of cases) {
        const src = await replaySource(c.execution_id, c.node_name, c.run_index).catch(() => null);
        sources.set(caseKey(c), src);
        planned.push({
          ...c,
          available: src !== null,
          source: src?.source ?? null,
          workflow_name: src?.workflow_name ?? null,
          model: src?.model ?? null,
          tool_mode: !src ? null : src.tool_data ? 'agent' : src.original_tools.length ? 'no_tool_data' : null,
          saved_tool_calls: src?.tool_data?.calls.length ?? null,
          // a case with no prompt makes no call
          calls_per_variant: !src ? 0 : (src.tool_data?.estimated_calls ?? 1),
        });
      }
      // agent comparisons include the original model by default, replayed with the same saved responses
      if (b.baseline !== false && planned.some((c) => c.tool_mode === 'agent')) {
        variants.unshift(BASELINE);
      }
      const calls = planned.reduce((n, c) => n + c.calls_per_variant, 0) * variants.length;
      return { cases, planned, sources, variants, calls, max_calls: config.replayMaxCalls };
    };

    api.post('/api/comparisons/plan', { schema: { body: comparisonBodySchema } }, async (req) => {
      const plan = await planOf(req.body as ComparisonBody);
      const reason = replayDisabledReason(config);
      return {
        calls: plan.calls,
        max_calls: plan.max_calls,
        within_limit: plan.calls <= plan.max_calls,
        enabled: reason === null,
        reason,
        cases: plan.planned,
        variants: plan.variants,
        baseline: plan.variants.some((v) => v.baseline),
        // calls are an upper bound: an agent replay stops when the model answers
        estimated: plan.planned.some((c) => c.tool_mode === 'agent'),
      };
    });

    const running = new Set<string>();
    let closing = false;
    app.addHook('onClose', async () => {
      closing = true;
    });

    /**
     * Runs a comparison's replays two at a time, saving each as it finishes. Errors are saved on the replay.
     * calls_done counts model calls made (an agent replay makes several).
     */
    const runComparison = async (cmp: Comparison, variants: ComparisonVariant[], sources: Map<string, ReplaySource | null>) => {
      running.add(cmp.id);
      let done = 0;
      const jobs: Array<() => Promise<number>> = [];
      for (const c of cmp.cases) {
        variants.forEach((v, variant_index) =>
          jobs.push(async () => {
            const src = sources.get(caseKey(c)) ?? null;
            if (!src) {
              await store.saveReplay({
                execution_id: c.execution_id, node_name: c.node_name, run_index: c.run_index, workflow_id: null, workflow_name: null,
                source: 'n8n', provider: v.provider, model: v.model, answer_model: null, system_prompt: null, user_prompt: null, edited: false,
                answer: null, error: 'No prompt to replay: n8n does not have this run and no review saved a copy', input_tokens: null,
                output_tokens: null, duration_ms: null, original_model: null, original_answer: null, original_tools: [],
                comparison_id: cmp.id, variant_index,
              });
              return 0;
            }
            const provider = (v.baseline ? src.provider : v.provider) as ReplayProvider | null;
            const model = v.baseline ? src.model : v.model;
            if (!provider || !model) {
              await store.saveReplay({
                execution_id: c.execution_id, node_name: c.node_name, run_index: c.run_index, workflow_id: src.workflow_id, workflow_name: src.workflow_name,
                source: src.source, provider: provider ?? 'unknown', model: model ?? 'unknown', answer_model: null, system_prompt: src.system_prompt,
                user_prompt: src.user_prompt, edited: false, answer: null, error: 'The original model or its provider is not known for this step, so it cannot be replayed as the baseline',
                input_tokens: null, output_tokens: null, duration_ms: null, original_model: src.model, original_answer: src.original_answer,
                original_tools: src.original_tools, comparison_id: cmp.id, variant_index, tool_mode: src.tool_data ? 'agent' : null,
              });
              return 0;
            }
            const system_prompt = v.system_prompt ?? src.system_prompt;
            const { saved } = await replayStep(src, { provider, model, system_prompt, user_prompt: src.user_prompt }, { comparison_id: cmp.id, variant_index });
            return saved.agent?.model_calls ?? 1;
          })
        );
      }
      const worker = async () => {
        for (let job = jobs.shift(); job && !closing; job = jobs.shift()) {
          try {
            // not "done += await": the other worker adds to done meanwhile
            const calls = await job();
            done += calls;
          } catch (err) {
            app.log.warn({ err, comparison: cmp.id }, 'comparison call failed');
            done++;
          }
          await store.comparisonProgress(cmp.id, { calls_done: done }).catch(() => undefined);
        }
      };
      await Promise.all([worker(), worker()]);
      running.delete(cmp.id);
      await store.comparisonProgress(cmp.id, { calls_done: done, status: closing && jobs.length > 0 ? 'interrupted' : 'done' }).catch(() => undefined);
    };

    api.post('/api/comparisons', { schema: { body: comparisonBodySchema } }, async (req, reply) => {
      const reason = replayDisabledReason(config);
      if (reason !== null) {
        return reply.code(409).send({ error: 'replay_off', message: reason });
      }
      const b = req.body as ComparisonBody;
      const plan = await planOf(b);
      if (plan.calls > plan.max_calls) {
        return reply.code(409).send({
          error: 'too_many_calls',
          message: `This comparison may make up to ${plan.calls} model calls; the limit is ${plan.max_calls} (REPLAY_MAX_CALLS). Pick fewer answers or variants.`,
        });
      }
      if (b.confirm_calls !== plan.calls) {
        return reply.code(409).send({ error: 'confirm_calls', message: `Confirm the number of model calls first: this comparison makes ${plan.calls}.`, calls: plan.calls });
      }
      const cmp = await store.saveComparison({ name: b.name?.trim() || null, cases: plan.cases, variants: plan.variants, calls_planned: plan.calls });
      void runComparison(cmp, plan.variants, plan.sources);
      return reply.code(202).send(cmp);
    });

    api.get('/api/comparisons', async () => ({ items: await store.comparisons() }));

    api.get('/api/comparisons/:id', async (req, reply) => {
      const { id } = req.params as { id: string };
      const cmp = SAFE_ID.test(id) || /^[0-9a-f-]{36}$/i.test(id) ? await store.comparison(id) : null;
      if (!cmp) {
        return reply.code(404).send({ error: 'not_found', message: 'No such comparison' });
      }
      return { ...cmp, replays: await store.comparisonReplays(id) };
    });

    // ------------------------------------------------------------ scores: your reviews are the reference set
    const loadComparison = async (id: string, reply: FastifyReply) => {
      const cmp = await store.comparison(id);
      if (!cmp) {
        reply.code(404).send({ error: 'not_found', message: 'No such comparison' });
        return null;
      }
      return { cmp, replays: await store.comparisonReplays(id) };
    };
    const reviewsOf = async (cmp: Comparison): Promise<Review[]> => {
      const out: Review[] = [];
      for (const id of new Set(cmp.cases.map((c) => c.execution_id))) {
        out.push(...(await store.reviews(id)));
      }
      return out;
    };

    // What a comparison's model calls cost: each variant's replays, and the AI judge's calls.
    api.get('/api/comparisons/:id/cost', async (req, reply) => {
      const { id } = req.params as { id: string };
      const loaded = await loadComparison(id, reply);
      if (!loaded) {
        return reply;
      }
      // each call priced as of when it was made
      const asTokens = (rs: Array<{ model: string | null; input_tokens: number | null; output_tokens: number | null; created_at: number; calls?: number }>) =>
        rs
          .filter((r) => r.input_tokens !== null || r.output_tokens !== null)
          .map((r) => ({ model: r.model?.trim() || UNKNOWN_MODEL, input_tokens: r.input_tokens, output_tokens: r.output_tokens, calls: r.calls ?? 1, estimated: false, at: r.created_at }));
      // every model call of an agent replay counts
      const replayRows = (index: number) => loaded.replays.filter((r) => r.variant_index === index).map((r) => ({ ...r, calls: r.agent?.model_calls ?? 1 }));
      const variants = loaded.cmp.variants.map((v, index) => {
        const rs = replayRows(index);
        // priced by the model asked for (the provider may answer with a dated name; list it as an alias to match that)
        return { label: v.label, model: v.model, ...costOf(asTokens(rs), prices) };
      });
      const ai = (await store.ratings(id)).filter((r) => r.rater === 'ai');
      const judgeRows = asTokens(ai.map((r) => ({ model: r.judge_model, input_tokens: r.input_tokens, output_tokens: r.output_tokens, created_at: r.created_at })));
      const judge = costOf(judgeRows, prices);
      const all = [...loaded.cmp.variants.flatMap((_v, index) => asTokens(replayRows(index))), ...judgeRows];
      return { variants, judge, total: { ...costOf(all, prices), lines: undefined } };
    });

    api.get('/api/comparisons/:id/score', async (req, reply) => {
      const { id } = req.params as { id: string };
      const loaded = await loadComparison(id, reply);
      if (!loaded) {
        return reply;
      }
      return scoreComparison(loaded.cmp, loaded.replays, await reviewsOf(loaded.cmp), await store.ratings(id));
    });

    // Blind rating: the answers of each case shuffled, under opaque tokens; no model names, and no way to tell the original.
    api.get('/api/comparisons/:id/blind', async (req, reply) => {
      const { id } = req.params as { id: string };
      const loaded = await loadComparison(id, reply);
      if (!loaded) {
        return reply;
      }
      const mine = new Map((await store.ratings(id)).filter((r) => r.rater === 'me').map((r) => [r.target, r.rating]));
      // what each answer would have sent or changed (write tools), so drafts are rated too; the original's from its saved calls
      type WouldSend = Array<{ tool_name: string; arguments: unknown; assumed: boolean }>;
      const originalSends = new Map<string, WouldSend>();
      for (const c of loaded.cmp.cases) {
        const any = loaded.replays.find((r) => caseKey(r) === caseKey(c) && r.tool_mode === 'agent');
        const ctx = any ? await agentContext({ ...c, start_time: null, workflow_id: any.workflow_id }).catch(() => null) : null;
        if (ctx) {
          const kindOf = (name: string) => ctx.kinds.get(name) ?? ctx.run.tools.find((t) => t.name === name)?.kind ?? 'write';
          originalSends.set(caseKey(c), ctx.run.calls.filter((k) => kindOf(k.tool_name) === 'write').map((k) => ({ tool_name: k.tool_name, arguments: k.arguments, assumed: false })));
        }
      }
      const wouldSend = (r: Replay | null, c: ComparisonCase): WouldSend =>
        r
          ? (r.agent?.tool_calls ?? []).filter((k) => k.would_have_called).map((k) => ({ tool_name: k.tool_name, arguments: k.arguments, assumed: k.assumed }))
          : (originalSends.get(caseKey(c)) ?? []);
      const items = blindTargets(loaded.cmp, loaded.replays).map(({ case: c, targets }) => {
        const any = loaded.replays.find((r) => caseKey(r) === caseKey(c));
        return {
          case: c,
          workflow_name: any?.workflow_name ?? null,
          prompt: any?.user_prompt ?? null,
          answers: seededShuffle(targets, `${id}\u0000${caseKey(c)}`).map((t, i) => ({
            token: blindToken(id, t.target),
            label: `Answer ${i + 1}`,
            text: t.text,
            would_send: wouldSend(t.replay, c),
            rating: mine.get(t.target) ?? null,
          })),
        };
      });
      const total = items.reduce((n, x) => n + x.answers.length, 0);
      return { items, to_rate: total, rated: items.reduce((n, x) => n + x.answers.filter((a) => a.rating).length, 0) };
    });

    api.put('/api/comparisons/:id/blind', { schema: { body: blindBodySchema } }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const loaded = await loadComparison(id, reply);
      if (!loaded) {
        return reply;
      }
      const b = req.body as { token: string; rating: 'good' | 'bad' | null };
      const target = blindTargets(loaded.cmp, loaded.replays)
        .flatMap((x) => x.targets)
        .find((t) => blindToken(id, t.target) === b.token)?.target;
      if (!target) {
        return reply.code(404).send({ error: 'not_found', message: 'No such answer in this comparison' });
      }
      if (b.rating === null) {
        await store.deleteRating(id, target, 'me');
      } else {
        await store.saveRating({ comparison_id: id, target, rater: 'me', rating: b.rating, reason: null, judge_provider: null, judge_model: null, input_tokens: null, output_tokens: null, duration_ms: null });
      }
      return { ok: true };
    });

    /** The judge's calls: each variant answer of a case that has a reference (a failed call has nothing to judge). */
    const judgeJobs = async (cmp: Comparison, replays: Replay[]) => {
      const reviews = await reviewsOf(cmp);
      const jobs: Array<{ replay: Replay; reference: string }> = [];
      let withoutReference = 0;
      for (const c of cmp.cases) {
        const ref = referenceOf(reviews.find((r) => caseKey(r) === caseKey(c)));
        if (!ref) {
          withoutReference++;
          continue;
        }
        // a diverged agent replay is left out of the score, so it is not judged either
        for (const r of replays.filter((x) => caseKey(x) === caseKey(c) && x.error === null && x.answer !== null && x.agent?.status !== 'diverged')) {
          jobs.push({ replay: r, reference: ref.text });
        }
      }
      return { jobs, withoutReference };
    };

    api.post('/api/comparisons/:id/judge/plan', { schema: { body: judgeBodySchema } }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const loaded = await loadComparison(id, reply);
      if (!loaded) {
        return reply;
      }
      const { jobs, withoutReference } = await judgeJobs(loaded.cmp, loaded.replays);
      const reason = replayDisabledReason(config);
      return { calls: jobs.length, max_calls: config.replayMaxCalls, within_limit: jobs.length <= config.replayMaxCalls, without_reference: withoutReference, enabled: reason === null, reason };
    });

    // The optional AI judge: a model's opinion of each answer against your reference. Costs money: confirmed count, limit.
    api.post('/api/comparisons/:id/judge', { schema: { body: judgeBodySchema } }, async (req, reply) => {
      const reason = replayDisabledReason(config);
      if (reason !== null) {
        return reply.code(409).send({ error: 'replay_off', message: reason });
      }
      const { id } = req.params as { id: string };
      const loaded = await loadComparison(id, reply);
      if (!loaded) {
        return reply;
      }
      if (loaded.cmp.status === 'running' || loaded.cmp.judge_status === 'running') {
        return reply.code(409).send({ error: 'running', message: 'Wait until the comparison and any judge run have finished' });
      }
      const b = req.body as { provider: ReplayProvider; model: string; confirm_calls?: number };
      const { jobs } = await judgeJobs(loaded.cmp, loaded.replays);
      if (jobs.length === 0) {
        throw new ValidationError('Nothing to judge: no answer here has a reference (an answer you marked good, or a corrected answer)');
      }
      if (jobs.length > config.replayMaxCalls) {
        return reply.code(409).send({ error: 'too_many_calls', message: `The judge would make ${jobs.length} model calls; the limit is ${config.replayMaxCalls} (REPLAY_MAX_CALLS).` });
      }
      if (b.confirm_calls !== jobs.length) {
        return reply.code(409).send({ error: 'confirm_calls', message: `Confirm the number of model calls first: the judge makes ${jobs.length}.`, calls: jobs.length });
      }
      const model = b.model.trim();
      await store.judgeProgress(id, { status: 'running', done: 0, planned: jobs.length, provider: b.provider, model });
      void (async () => {
        let done = 0;
        const worker = async () => {
          for (let job = jobs.shift(); job && !closing; job = jobs.shift()) {
            const answer = await callReplayWebhook(
              { url: config.replayWebhookUrl!, token: config.replayWebhookToken!, timeoutMs: config.replayTimeoutMs, fetchImpl: deps.replayFetch },
              { provider: b.provider, model, system_prompt: JUDGE_SYSTEM_PROMPT, user_prompt: judgeUserPrompt(job.replay.user_prompt, job.reference, job.replay.answer!), max_output_tokens: 200 }
            );
            await store
              .saveRating({
                comparison_id: id,
                target: job.replay.id,
                rater: 'ai',
                rating: answer.error ? 'error' : judgeVerdict(answer.answer),
                reason: answer.error ?? answer.answer,
                judge_provider: b.provider,
                judge_model: model,
                input_tokens: answer.input_tokens,
                output_tokens: answer.output_tokens,
                duration_ms: answer.duration_ms,
              })
              .catch((err) => app.log.warn({ err, comparison: id }, 'judge verdict not saved'));
            done++;
            await store.judgeProgress(id, { status: 'running', done }).catch(() => undefined);
          }
        };
        await Promise.all([worker(), worker()]);
        await store.judgeProgress(id, { status: closing && jobs.length > 0 ? 'interrupted' : 'done', done }).catch(() => undefined);
      })();
      return reply.code(202).send({ calls: jobs.length, status: 'running' });
    });

    api.delete('/api/comparisons/:id', async (req, reply) => {
      const { id } = req.params as { id: string };
      if (running.has(id)) {
        return reply.code(409).send({ error: 'running', message: 'This comparison is still running' });
      }
      return (await store.deleteComparison(id)) ? { deleted: true } : reply.code(404).send({ error: 'not_found', message: 'No such comparison' });
    });
  });

  return app;
}
