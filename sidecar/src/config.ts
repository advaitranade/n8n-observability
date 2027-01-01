import { DEFAULT_PRICES_URL } from './autoPrices.js';
import { DEFAULT_CORRELATION_ID_PATHS, parseCorrelationPaths } from './correlation.js';
import { parseResultWorkflows, type ResultWorkflow } from './emptyResult.js';
import { parseMaskFields } from './privacy.js';

export interface Config {
  port: number;
  host: string;
  /** Postgres connection string. When unset, SQLite is used. */
  databaseUrl?: string;
  /** SQLite file path (ignored when databaseUrl is set). Use ":memory:" for tests. */
  sqlitePath: string;
  /** Base URL the sidecar uses to reach n8n (server-to-server, e.g. http://n8n:5678). */
  n8nBaseUrl?: string;
  /** Base URL a *browser* uses to reach n8n, used for "Open in n8n" links. Defaults to n8nBaseUrl. */
  n8nPublicUrl?: string;
  /** n8n public API key. Only ever used server-side. */
  n8nApiKey?: string;
  n8nTimeoutMs: number;
  /** Optional shared secret required on /ingest/* (Authorization: Bearer <token> or X-Ingest-Token). */
  ingestToken?: string;
  /** Optional shared secret required on /api/* (Authorization: Bearer <token> or X-Read-Token). */
  readToken?: string;
  /** Comma separated list of allowed CORS origins for the read API, or "*". */
  corsOrigins: string[] | '*';
  /** token_count above this auto-tags a run as `high_tokens` when no outcome_tag is supplied. */
  highTokenThreshold: number;
  /** Delete telemetry older than this many days (0 = keep forever). */
  retentionDays: number;
  /** Max items per node input/output returned by the execution inspector. */
  maxItemsPerNode: number;
  /** Delay before back-filling duration/status from the n8n API (0 disables enrichment). */
  enrichDelayMs: number;
  enrichMaxAttempts: number;
  /** Store the (redacted) webhook request of each recorded execution, fetched during enrichment. */
  captureWebhookData: boolean;
  /** Larger webhook bodies keep only a preview. */
  webhookMaxBodyBytes: number;
  /** Where to find a run's correlation id in its webhook request (CORRELATION_ID_PATHS), first match wins. */
  correlationIdPaths: string[][];
  /** Extra field names whose values are masked in saved prompts, answers and webhook requests (MASK_FIELDS). */
  maskFields: string[];
  /** n8n webhook called when an error group is new or returns after being marked fixed (ALERT_WEBHOOK_URL). Unset: no alerts. */
  alertWebhookUrl?: string;
  /** Sent as X-Alert-Token (ALERT_WEBHOOK_TOKEN). */
  alertWebhookToken?: string;
  /** Wait before an alert is sent, so a failure that turns out to belong to another group is not alerted (ALERT_DELAY_MS, default 60 s). */
  alertDelayMs: number;
  /** Dashboard link put in alerts (ALERT_DASHBOARD_URL). */
  alertDashboardUrl?: string;
  /** Check successful runs for empty AI answers and empty final results (EMPTY_RESULT_CHECK, on by default). */
  emptyResultCheck: boolean;
  /** Count each run's tokens from its execution data when the workflow sends none (TOKEN_COUNT_CHECK, default on). */
  tokenCountCheck: boolean;
  /** Read each finished run's data once for the time it spent waiting (WAIT_TIME_CHECK, default on). */
  waitTimeCheck: boolean;
  /** Keep daily totals per workflow this many days (DAILY_TOTALS_RETENTION_DAYS, default 365). */
  dailyTotalsRetentionDays: number;
  /** Workflows whose final result is checked (EMPTY_RESULT_WORKFLOWS: "Workflow name or id[=Result node], ..."). */
  emptyResultWorkflows: ResultWorkflow[];
  /** Extra telemetry or error workflows, by id or name (TELEMETRY_WORKFLOWS); the templates are recognised without it. */
  telemetryWorkflows: string[];
  /** Accept n8n's OpenTelemetry traces on POST /v1/traces (TRACES_ENABLED, default on). */
  tracesEnabled: boolean;
  /** Look for finished runs that never reported this often (MISSED_RUN_POLL_SECONDS, 0 disables). */
  missedRunPollMs: number;
  /** How far back the very first poll looks (MISSED_RUN_LOOKBACK_HOURS); later polls read on from the last one. */
  missedRunLookbackMs: number;
  /** Most runs one poll reads from n8n (MISSED_RUN_MAX_PER_POLL, default 2000); the next polls read on. */
  missedRunMaxPerPoll: number;
  /** The Telescope Replay webhook in n8n (REPLAY_WEBHOOK_URL). Replay is off until it, REPLAY_WEBHOOK_TOKEN and READ_TOKEN are set. */
  replayWebhookUrl?: string;
  /** Sent as X-Replay-Token; the webhook's Header Auth credential checks it (REPLAY_WEBHOOK_TOKEN). */
  replayWebhookToken?: string;
  /** How long one replayed model call may take (REPLAY_TIMEOUT_SECONDS, default 120). */
  replayTimeoutMs: number;
  /** Longest answer a replay asks the model for, in tokens (REPLAY_MAX_OUTPUT_TOKENS, default 2048). */
  replayMaxOutputTokens: number;
  /** Most model calls one comparison may make, every call of an agent replay counted (REPLAY_MAX_CALLS, default 60). */
  replayMaxCalls: number;
  /** Most model calls one agent replay may make (REPLAY_MAX_TOOL_STEPS, default 10). */
  replayMaxToolSteps: number;
  /** Largest tool call argument or response saved for replays, in bytes (TOOL_CALL_MAX_BYTES, default 16384). */
  toolCallMaxBytes: number;
  /** JSON file of model prices per million input and output tokens (PRICES_FILE). Unset: no prices. */
  pricesFile?: string;
  /** Download model prices from LiteLLM's list on startup and every 24 hours (PRICES_AUTO_UPDATE, default true). */
  pricesAutoUpdate: boolean;
  /** Where the automatic prices come from (PRICES_URL, default LiteLLM's list on GitHub). */
  pricesUrl: string;
  /** Where the automatic prices are saved (default prices.auto.json next to the SQLite file: /data in compose). For tests. */
  pricesAutoFile?: string;
  logLevel: string;
}

function int(v: string | undefined, fallback: number): number {
  if (v === undefined || v === '') {
    return fallback;
  }
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** An http(s) URL, or undefined when unset; anything else stops the sidecar with a clear message. */
function httpUrl(v: string | undefined, name: string): string | undefined {
  if (!v || !v.trim()) {
    return undefined;
  }
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`${name} must be an http or https URL`);
  }
  return u.toString();
}

function trimSlash(v: string | undefined): string | undefined {
  return v ? v.replace(/\/+$/, '') : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cors = (env.CORS_ORIGINS || 'http://localhost:3000').trim();
  return {
    port: int(env.PORT, 4000),
    host: env.HOST || '0.0.0.0',
    databaseUrl: env.DATABASE_URL || undefined,
    sqlitePath: env.SQLITE_PATH || './data/telemetry.db',
    n8nBaseUrl: trimSlash(env.N8N_BASE_URL),
    n8nPublicUrl: trimSlash(env.N8N_PUBLIC_URL) ?? trimSlash(env.N8N_BASE_URL),
    n8nApiKey: env.N8N_API_KEY || undefined,
    n8nTimeoutMs: int(env.N8N_TIMEOUT_MS, 15000),
    ingestToken: env.INGEST_TOKEN || undefined,
    readToken: env.READ_TOKEN || undefined,
    corsOrigins: cors === '*' ? '*' : cors.split(',').map((s) => s.trim()).filter(Boolean),
    highTokenThreshold: int(env.HIGH_TOKEN_THRESHOLD, 4000),
    retentionDays: int(env.RETENTION_DAYS, 0),
    maxItemsPerNode: int(env.MAX_ITEMS_PER_NODE, 50),
    enrichDelayMs: int(env.ENRICH_DELAY_MS, 20000),
    enrichMaxAttempts: int(env.ENRICH_MAX_ATTEMPTS, 4),
    captureWebhookData: !/^(0|false|no|off)$/i.test(env.CAPTURE_WEBHOOK_DATA ?? ''),
    webhookMaxBodyBytes: int(env.WEBHOOK_MAX_BODY_BYTES, 262_144),
    // Empty means "off" here, unlike every other setting: CORRELATION_ID_PATHS= reads no correlation id from webhook requests.
    correlationIdPaths: parseCorrelationPaths(env.CORRELATION_ID_PATHS ?? DEFAULT_CORRELATION_ID_PATHS),
    maskFields: parseMaskFields(env.MASK_FIELDS),
    alertWebhookUrl: httpUrl(env.ALERT_WEBHOOK_URL, 'ALERT_WEBHOOK_URL'),
    alertWebhookToken: env.ALERT_WEBHOOK_TOKEN || undefined,
    alertDelayMs: Math.max(0, int(env.ALERT_DELAY_MS, 60_000)),
    alertDashboardUrl: httpUrl(env.ALERT_DASHBOARD_URL, 'ALERT_DASHBOARD_URL'),
    emptyResultCheck: !/^(0|false|no|off)$/i.test(env.EMPTY_RESULT_CHECK ?? ''),
    tokenCountCheck: !/^(0|false|no|off)$/i.test(env.TOKEN_COUNT_CHECK ?? ''),
    waitTimeCheck: !/^(0|false|no|off)$/i.test(env.WAIT_TIME_CHECK ?? ''),
    dailyTotalsRetentionDays: Math.max(1, int(env.DAILY_TOTALS_RETENTION_DAYS, 365)),
    emptyResultWorkflows: parseResultWorkflows(env.EMPTY_RESULT_WORKFLOWS),
    telemetryWorkflows: (env.TELEMETRY_WORKFLOWS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    tracesEnabled: !/^(0|false|no|off)$/i.test(env.TRACES_ENABLED ?? ''),
    missedRunPollMs: Math.max(0, int(env.MISSED_RUN_POLL_SECONDS, 300)) * 1000,
    missedRunLookbackMs: Math.max(1, int(env.MISSED_RUN_LOOKBACK_HOURS, 24)) * 3_600_000,
    missedRunMaxPerPoll: Math.max(1, int(env.MISSED_RUN_MAX_PER_POLL, 2000)),
    replayWebhookUrl: httpUrl(env.REPLAY_WEBHOOK_URL, 'REPLAY_WEBHOOK_URL'),
    replayWebhookToken: env.REPLAY_WEBHOOK_TOKEN || undefined,
    replayTimeoutMs: Math.max(1, int(env.REPLAY_TIMEOUT_SECONDS, 120)) * 1000,
    replayMaxOutputTokens: Math.max(1, int(env.REPLAY_MAX_OUTPUT_TOKENS, 2048)),
    replayMaxCalls: Math.max(1, int(env.REPLAY_MAX_CALLS, 60)),
    replayMaxToolSteps: Math.min(Math.max(2, int(env.REPLAY_MAX_TOOL_STEPS, 10)), 50),
    toolCallMaxBytes: Math.max(256, int(env.TOOL_CALL_MAX_BYTES, 16384)),
    pricesFile: env.PRICES_FILE?.trim() || undefined,
    pricesAutoUpdate: !/^(0|false|no|off)$/i.test(env.PRICES_AUTO_UPDATE?.trim() ?? ''),
    pricesUrl: httpUrl(env.PRICES_URL, 'PRICES_URL') ?? DEFAULT_PRICES_URL,
    logLevel: env.LOG_LEVEL || 'info',
  };
}

/** Why replay is off, or null when it is on: it needs the Replay webhook, its token, and READ_TOKEN (replays cost money). */
export function replayDisabledReason(c: Pick<Config, 'replayWebhookUrl' | 'replayWebhookToken' | 'readToken'>): string | null {
  const missing = [
    c.replayWebhookUrl ? null : 'REPLAY_WEBHOOK_URL',
    c.replayWebhookToken ? null : 'REPLAY_WEBHOOK_TOKEN',
    c.readToken ? null : 'READ_TOKEN',
  ].filter((x): x is string => x !== null);
  return missing.length ? `Replay is off: set ${missing.join(', ')} on the sidecar.` : null;
}
