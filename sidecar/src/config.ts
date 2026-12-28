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
  logLevel: string;
}

function int(v: string | undefined, fallback: number): number {
  if (v === undefined || v === '') {
    return fallback;
  }
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

function trimSlash(v: string | undefined): string | undefined {
  return v ? v.replace(/\/+$/, '') : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cors = (env.CORS_ORIGINS ?? 'http://localhost:3000').trim();
  return {
    port: int(env.PORT, 4000),
    host: env.HOST ?? '0.0.0.0',
    databaseUrl: env.DATABASE_URL || undefined,
    sqlitePath: env.SQLITE_PATH ?? './data/telemetry.db',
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
    logLevel: env.LOG_LEVEL ?? 'info',
  };
}
