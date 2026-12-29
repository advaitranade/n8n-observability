import { SIGNATURE_VERSION, errorItem, errorSignature } from '../normalize.js';
import type { ExecutionFilters, ExecutionRow, Stats, TelemetryEvent, WebhookPayload } from '../types.js';

export type Dialect = 'sqlite' | 'postgres';

/** Minimal async driver abstraction. SQL is written with `?` placeholders. */
export interface Driver {
  dialect: Dialect;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  /** Copies the whole database to a file next to it; returns its path, or null when not supported (Postgres, :memory:). */
  backup?(label: string): Promise<string | null>;
  close(): Promise<void>;
}

/** What the startup recalculation of stored error signatures did. */
export interface SignatureMigration {
  from: number;
  to: number;
  scanned: number;
  changed: number;
  /** Table holding the previous signature of every changed row. */
  backupTable: string | null;
  /** Full copy of the SQLite database taken before rewriting. */
  backupFile: string | null;
}

export interface Store {
  init(): Promise<void>;
  /** Set by init() when stored signatures were recalculated for new grouping rules. */
  signatureMigration?: SignatureMigration | null;
  upsert(ev: TelemetryEvent): Promise<ExecutionRow>;
  list(f: ExecutionFilters): Promise<{ items: ExecutionRow[]; total: number }>;
  getByExecutionId(executionId: string): Promise<ExecutionRow | null>;
  stats(range: { from?: number; to?: number; workflow?: string[] }): Promise<Stats>;
  prune(olderThanTs: number): Promise<number>;
  /** Execution ids seen since `sinceTs` that still lack timing (used to resume enrichment after a restart). */
  missingTiming(sinceTs: number, limit: number): Promise<string[]>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
  /** Insert or replace the captured webhook request of an execution. */
  savePayload(p: WebhookPayload): Promise<void>;
  getPayload(executionId: string): Promise<WebhookPayload | null>;
  hasPayload(executionId: string): Promise<boolean>;
}

const COLUMNS = [
  'execution_id',
  'workflow_id',
  'workflow_name',
  'status',
  'outcome_tag',
  'failed_node',
  'error_message',
  'error_stack',
  'error_signature',
  'duration_ms',
  'token_count',
  'mode',
  'execution_url',
  'retry_of',
  'metadata_json',
  'has_error_event',
  'has_run_event',
  'started_at',
  'finished_at',
  'ts',
  'created_at',
  'updated_at',
] as const;

function ddl(dialect: Dialect): string[] {
  const pk = dialect === 'postgres' ? 'id BIGSERIAL PRIMARY KEY' : 'id INTEGER PRIMARY KEY AUTOINCREMENT';
  return [
    `CREATE TABLE IF NOT EXISTS executions (
      ${pk},
      execution_id TEXT,
      workflow_id TEXT,
      workflow_name TEXT,
      status TEXT NOT NULL,
      outcome_tag TEXT,
      failed_node TEXT,
      error_message TEXT,
      error_stack TEXT,
      error_signature TEXT,
      duration_ms BIGINT,
      token_count BIGINT,
      mode TEXT,
      execution_url TEXT,
      retry_of TEXT,
      metadata_json TEXT,
      has_error_event INTEGER NOT NULL DEFAULT 0,
      has_run_event INTEGER NOT NULL DEFAULT 0,
      started_at BIGINT,
      finished_at BIGINT,
      ts BIGINT NOT NULL,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    )`,
    // NULLs are distinct in both SQLite and Postgres, so events without an execution id never merge.
    'CREATE UNIQUE INDEX IF NOT EXISTS ux_executions_execution_id ON executions (execution_id)',
    'CREATE INDEX IF NOT EXISTS ix_executions_ts ON executions (ts)',
    'CREATE INDEX IF NOT EXISTS ix_executions_workflow ON executions (workflow_id, ts)',
    'CREATE INDEX IF NOT EXISTS ix_executions_status ON executions (status, ts)',
    'CREATE INDEX IF NOT EXISTS ix_executions_signature ON executions (error_signature)',
    // Webhook request that started an execution (redacted), kept as long as the summary rows.
    `CREATE TABLE IF NOT EXISTS webhook_payloads (
      execution_id TEXT PRIMARY KEY,
      workflow_id TEXT,
      node_name TEXT,
      node_type TEXT,
      method TEXT,
      webhook_url TEXT,
      headers_json TEXT,
      query_json TEXT,
      params_json TEXT,
      body_json TEXT,
      binary_json TEXT,
      truncated INTEGER NOT NULL DEFAULT 0,
      ts BIGINT NOT NULL,
      captured_at BIGINT NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS ix_webhook_payloads_ts ON webhook_payloads (ts)',
    // Small key/value table for schema facts such as the rules version of the stored error signatures.
    'CREATE TABLE IF NOT EXISTS sidecar_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  ];
}

// Merge rules when a second event arrives for the same execution_id:
//  * non-null incoming values fill in / replace stored ones (COALESCE)
//  * an `error` status is sticky; once an execution has failed a later event cannot mark it successful
//  * once failed, the first outcome tag recorded is kept
//  * ts keeps the earliest observation
const UPSERT_SET = `
  workflow_id = COALESCE(excluded.workflow_id, executions.workflow_id),
  workflow_name = COALESCE(excluded.workflow_name, executions.workflow_name),
  status = CASE WHEN executions.status = 'error' THEN executions.status ELSE excluded.status END,
  outcome_tag = CASE WHEN executions.status = 'error'
    THEN COALESCE(executions.outcome_tag, excluded.outcome_tag)
    ELSE COALESCE(excluded.outcome_tag, executions.outcome_tag) END,
  failed_node = COALESCE(excluded.failed_node, executions.failed_node),
  error_message = COALESCE(excluded.error_message, executions.error_message),
  error_stack = COALESCE(excluded.error_stack, executions.error_stack),
  error_signature = COALESCE(excluded.error_signature, executions.error_signature),
  duration_ms = COALESCE(excluded.duration_ms, executions.duration_ms),
  token_count = COALESCE(excluded.token_count, executions.token_count),
  mode = COALESCE(excluded.mode, executions.mode),
  execution_url = COALESCE(excluded.execution_url, executions.execution_url),
  retry_of = COALESCE(excluded.retry_of, executions.retry_of),
  metadata_json = COALESCE(excluded.metadata_json, executions.metadata_json),
  has_error_event = CASE WHEN excluded.has_error_event = 1 OR executions.has_error_event = 1 THEN 1 ELSE 0 END,
  has_run_event = CASE WHEN excluded.has_run_event = 1 OR executions.has_run_event = 1 THEN 1 ELSE 0 END,
  started_at = COALESCE(executions.started_at, excluded.started_at),
  finished_at = COALESCE(excluded.finished_at, executions.finished_at),
  ts = CASE WHEN excluded.ts < executions.ts THEN excluded.ts ELSE executions.ts END,
  updated_at = excluded.updated_at`;

const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

function parseMetadata(v: unknown): unknown {
  if (typeof v !== 'string') {
    return null;
  }
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

function toRow(r: Record<string, unknown>): ExecutionRow {
  return {
    id: Number(r.id),
    execution_id: (r.execution_id as string) ?? null,
    workflow_id: (r.workflow_id as string) ?? null,
    workflow_name: (r.workflow_name as string) ?? null,
    status: r.status as ExecutionRow['status'],
    outcome_tag: (r.outcome_tag as string) ?? null,
    failed_node: (r.failed_node as string) ?? null,
    error_message: (r.error_message as string) ?? null,
    error_stack: (r.error_stack as string) ?? null,
    error_signature: (r.error_signature as string) ?? null,
    duration_ms: n(r.duration_ms),
    token_count: n(r.token_count),
    mode: (r.mode as string) ?? null,
    execution_url: (r.execution_url as string) ?? null,
    retry_of: (r.retry_of as string) ?? null,
    metadata: parseMetadata(r.metadata_json),
    has_error_event: Number(r.has_error_event) === 1,
    has_run_event: Number(r.has_run_event) === 1,
    started_at: n(r.started_at),
    finished_at: n(r.finished_at),
    ts: Number(r.ts),
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  };
}

interface Where {
  sql: string;
  params: unknown[];
}

/** "%value%" for LOWER(col) LIKE ? ESCAPE '\\', with LIKE wildcards in the value escaped. */
function likePattern(value: string): string {
  return `%${value.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Most distinct messages (or candidate rows, for the item filter) read per request. */
const MAX_ITEM_SCAN = 20_000;

type GroupDetails = Pick<
  Stats['error_groups'][number],
  'peak_per_minute' | 'distinct_items' | 'top_items' | 'unidentified_count' | 'items_sampled'
>;
/** Error groups are keyed by signature and failed node ("" when none). */
const groupKey = (signature: unknown, node: unknown) => `${String(signature)}\u0000${node ? String(node) : ''}`;
const emptyDetails = (): GroupDetails => ({ peak_per_minute: 0, distinct_items: null, top_items: [], unidentified_count: 0, items_sampled: false });

function buildWhere(f: Partial<ExecutionFilters>): Where {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const inList = (col: string, values: string[]) => `${col} IN (${values.map(() => '?').join(', ')})`;

  if (f.from !== undefined) {
    clauses.push('ts >= ?');
    params.push(f.from);
  }
  if (f.to !== undefined) {
    clauses.push('ts <= ?');
    params.push(f.to);
  }
  if (f.status?.length) {
    clauses.push(inList('status', f.status));
    params.push(...f.status);
  }
  if (f.outcome_tag?.length) {
    clauses.push(inList('outcome_tag', f.outcome_tag));
    params.push(...f.outcome_tag);
  }
  if (f.workflow?.length) {
    clauses.push(`(${inList('workflow_id', f.workflow)} OR ${inList('workflow_name', f.workflow)})`);
    params.push(...f.workflow, ...f.workflow);
  }
  if (f.error_signature) {
    clauses.push('error_signature = ?');
    params.push(f.error_signature);
  }
  if (f.failed_node === null || f.failed_node === '') {
    clauses.push("(failed_node IS NULL OR failed_node = '')");
  } else if (f.failed_node !== undefined) {
    clauses.push('failed_node = ?');
    params.push(f.failed_node);
  }
  if (f.q) {
    // LOWER(...) LIKE keeps behaviour identical on SQLite (case-insensitive LIKE) and Postgres (case-sensitive).
    const like = likePattern(f.q);
    const cols = ['execution_id', 'workflow_name', 'failed_node', 'error_message', 'outcome_tag'];
    clauses.push(`(${cols.map((c) => `LOWER(COALESCE(${c}, '')) LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    params.push(...cols.map(() => like));
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

export class SqlStore implements Store {
  constructor(private readonly db: Driver) {}

  signatureMigration: SignatureMigration | null = null;

  async init(): Promise<void> {
    for (const stmt of ddl(this.db.dialect)) {
      await this.db.exec(stmt);
    }
    await this.migrateSignatures();
  }

  /**
   * Error signatures are stored per row, so when the grouping rules change (SIGNATURE_VERSION) they are
   * recalculated from error_message. Before any row is rewritten, the SQLite file is copied next to itself
   * and the old signature of every changed row is saved in signature_backup_v<old version>. Safe to re-run:
   * the version is only recorded once every row is updated, and the backup keeps the first value it saw.
   */
  private async migrateSignatures(): Promise<void> {
    const [meta] = await this.db.query<{ value: string }>("SELECT value FROM sidecar_meta WHERE key = 'signature_version'");
    const stored = meta ? Number(meta.value) : null;
    if (stored === SIGNATURE_VERSION) {
      return;
    }
    const from = stored ?? 1; // databases created before versioning hold version 1 signatures
    const rows = await this.db.query<{ id: unknown; error_message: string | null; error_signature: string | null }>(
      'SELECT id, error_message, error_signature FROM executions WHERE error_message IS NOT NULL OR error_signature IS NOT NULL'
    );
    const changes = rows
      .map((r) => ({ id: Number(r.id), old: r.error_signature ?? null, next: errorSignature(r.error_message) }))
      .filter((c) => c.old !== c.next);
    let backupTable: string | null = null;
    let backupFile: string | null = null;
    if (changes.length) {
      backupFile = this.db.backup ? await this.db.backup(`before-signatures-v${SIGNATURE_VERSION}`) : null;
      backupTable = `signature_backup_v${from}`;
      await this.db.exec(`CREATE TABLE IF NOT EXISTS ${backupTable} (id BIGINT PRIMARY KEY, error_signature TEXT, saved_at BIGINT NOT NULL)`);
      const now = Date.now();
      for (let i = 0; i < changes.length; i += 200) {
        const chunk = changes.slice(i, i + 200);
        await this.db.query(
          `INSERT INTO ${backupTable} (id, error_signature, saved_at) VALUES ${chunk.map(() => '(?, ?, ?)').join(', ')}
           ON CONFLICT (id) DO NOTHING`,
          chunk.flatMap((c) => [c.id, c.old, now])
        );
        await this.db.query(
          `UPDATE executions SET error_signature = CASE id ${chunk.map(() => 'WHEN ? THEN ?').join(' ')} END
           WHERE id IN (${chunk.map(() => '?').join(', ')})`,
          [...chunk.flatMap((c) => [c.id, c.next]), ...chunk.map((c) => c.id)]
        );
      }
    }
    await this.db.query(
      `INSERT INTO sidecar_meta (key, value) VALUES ('signature_version', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [String(SIGNATURE_VERSION)]
    );
    this.signatureMigration = { from, to: SIGNATURE_VERSION, scanned: rows.length, changed: changes.length, backupTable, backupFile };
  }

  async upsert(ev: TelemetryEvent): Promise<ExecutionRow> {
    const now = Date.now();
    const values: Record<(typeof COLUMNS)[number], unknown> = {
      execution_id: ev.execution_id,
      workflow_id: ev.workflow_id,
      workflow_name: ev.workflow_name,
      status: ev.status,
      outcome_tag: ev.outcome_tag,
      failed_node: ev.failed_node,
      error_message: ev.error_message,
      error_stack: ev.error_stack,
      error_signature: ev.error_signature,
      duration_ms: ev.duration_ms,
      token_count: ev.token_count,
      mode: ev.mode,
      execution_url: ev.execution_url,
      retry_of: ev.retry_of,
      metadata_json: ev.metadata_json,
      has_error_event: ev.source === 'error' ? 1 : 0,
      has_run_event: ev.source === 'run' ? 1 : 0,
      started_at: ev.started_at,
      finished_at: ev.finished_at,
      ts: ev.ts,
      created_at: now,
      updated_at: now,
    };
    const sql = `INSERT INTO executions (${COLUMNS.join(', ')})
      VALUES (${COLUMNS.map(() => '?').join(', ')})
      ON CONFLICT (execution_id) DO UPDATE SET ${UPSERT_SET}
      RETURNING *`;
    const rows = await this.db.query(sql, COLUMNS.map((c) => values[c]));
    return toRow(rows[0]!);
  }

  async list(f: ExecutionFilters): Promise<{ items: ExecutionRow[]; total: number }> {
    if (f.error_item) {
      return this.listByItem(f, f.error_item);
    }
    const where = buildWhere(f);
    const [countRow] = await this.db.query<{ c: unknown }>(`SELECT COUNT(*) AS c FROM executions ${where.sql}`, where.params);
    const rows = await this.db.query(
      `SELECT * FROM executions ${where.sql} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`,
      [...where.params, f.limit, f.offset]
    );
    return { items: rows.map(toRow), total: Number(countRow?.c ?? 0) };
  }

  /**
   * Executions whose error message names exactly this item. The item is derived from the stored message, so
   * SQL only pre-filters (each identifier must appear in the message) and the exact match runs here.
   */
  private async listByItem(f: ExecutionFilters, item: string): Promise<{ items: ExecutionRow[]; total: number }> {
    const where = buildWhere(f);
    const parts = item.split(' · ').filter(Boolean);
    const clauses = [where.sql || 'WHERE 1 = 1', ...parts.map(() => `LOWER(COALESCE(error_message, '')) LIKE ? ESCAPE '\\'`)];
    const candidates = await this.db.query<{ id: unknown; error_message: string | null }>(
      `SELECT id, error_message FROM executions ${clauses.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ${MAX_ITEM_SCAN}`,
      [...where.params, ...parts.map(likePattern)]
    );
    const memo = new Map<string | null, string | null>();
    const itemOf = (m: string | null) => {
      if (!memo.has(m)) {
        memo.set(m, errorItem(m));
      }
      return memo.get(m);
    };
    const ids = candidates.filter((c) => itemOf(c.error_message) === item).map((c) => Number(c.id));
    const page = ids.slice(f.offset, f.offset + f.limit);
    if (!page.length) {
      return { items: [], total: ids.length };
    }
    const rows = await this.db.query(`SELECT * FROM executions WHERE id IN (${page.map(() => '?').join(', ')}) ORDER BY ts DESC, id DESC`, page);
    return { items: rows.map(toRow), total: ids.length };
  }

  async getByExecutionId(executionId: string): Promise<ExecutionRow | null> {
    const rows = await this.db.query('SELECT * FROM executions WHERE execution_id = ?', [executionId]);
    return rows[0] ? toRow(rows[0]) : null;
  }

  async stats(range: { from?: number; to?: number; workflow?: string[] }): Promise<Stats> {
    const w = buildWhere(range);
    const and = (cond: string) => (w.sql ? `${w.sql} AND ${cond}` : `WHERE ${cond}`);

    const [totals] = await this.db.query<Record<string, unknown>>(
      `SELECT COUNT(*) AS total, COALESCE(SUM(token_count), 0) AS total_tokens, AVG(duration_ms) AS avg_duration_ms
       FROM executions ${w.sql}`,
      w.params
    );
    const byStatus = await this.db.query<Record<string, unknown>>(
      `SELECT status, COUNT(*) AS count FROM executions ${w.sql} GROUP BY status ORDER BY count DESC`,
      w.params
    );
    const byOutcome = await this.db.query<Record<string, unknown>>(
      `SELECT COALESCE(outcome_tag, 'untagged') AS outcome_tag, COUNT(*) AS count FROM executions ${w.sql}
       GROUP BY COALESCE(outcome_tag, 'untagged') ORDER BY count DESC`,
      w.params
    );
    const workflows = await this.db.query<Record<string, unknown>>(
      `SELECT workflow_id, MAX(workflow_name) AS workflow_name, COUNT(*) AS count,
              SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_count,
              AVG(duration_ms) AS avg_duration_ms, COALESCE(SUM(token_count), 0) AS total_tokens
       FROM executions ${w.sql} GROUP BY workflow_id ORDER BY count DESC LIMIT 100`,
      w.params
    );
    const errorGroups = await this.db.query<Record<string, unknown>>(
      // One group per cause and node: the same message from two nodes is two problems.
      `SELECT error_signature, COALESCE(failed_node, '') AS node, MIN(error_message) AS sample_message, COUNT(*) AS count,
              COUNT(DISTINCT workflow_id) AS workflow_count, MIN(ts) AS first_seen, MAX(ts) AS last_seen
       FROM executions ${and('error_signature IS NOT NULL')}
       GROUP BY error_signature, COALESCE(failed_node, '') ORDER BY count DESC, last_seen DESC LIMIT 50`,
      w.params
    );

    const details = await this.errorGroupDetails(
      [...new Set(errorGroups.map((r) => String(r.error_signature)))],
      and,
      w.params
    );

    return {
      total: Number(totals?.total ?? 0),
      total_tokens: Number(totals?.total_tokens ?? 0),
      avg_duration_ms: n(totals?.avg_duration_ms) === null ? null : Math.round(Number(totals!.avg_duration_ms)),
      by_status: byStatus.map((r) => ({ status: String(r.status), count: Number(r.count) })),
      by_outcome: byOutcome.map((r) => ({ outcome_tag: String(r.outcome_tag), count: Number(r.count) })),
      workflows: workflows.map((r) => ({
        workflow_id: (r.workflow_id as string) ?? null,
        workflow_name: (r.workflow_name as string) ?? null,
        count: Number(r.count),
        error_count: Number(r.error_count),
        avg_duration_ms: r.avg_duration_ms === null ? null : Math.round(Number(r.avg_duration_ms)),
        total_tokens: Number(r.total_tokens),
      })),
      error_groups: errorGroups.map((r) => ({
        error_signature: String(r.error_signature),
        failed_node: r.node ? String(r.node) : null,
        sample_message: (r.sample_message as string) ?? null,
        count: Number(r.count),
        workflow_count: Number(r.workflow_count),
        first_seen: Number(r.first_seen),
        last_seen: Number(r.last_seen),
        ...(details.get(groupKey(r.error_signature, r.node)) ?? emptyDetails()),
      })),
    };
  }

  /**
   * Burst and blast radius per error group: the most failures in one minute, and the distinct items the
   * messages name. Items come from the stored error_message, so this also covers rows recorded before it existed.
   */
  private async errorGroupDetails(signatures: string[], and: (cond: string) => string, whereParams: unknown[]): Promise<Map<string, GroupDetails>> {
    const out = new Map<string, GroupDetails>();
    if (!signatures.length) {
      return out;
    }
    const w = and(`error_signature IN (${signatures.map(() => '?').join(', ')})`);
    const params = [...whereParams, ...signatures];
    // ts - ts % 60000 is the start of the minute on both SQLite and Postgres (integer BIGINT arithmetic).
    const peaks = await this.db.query<Record<string, unknown>>(
      `SELECT error_signature, node, MAX(c) AS peak FROM (
         SELECT error_signature, COALESCE(failed_node, '') AS node, COUNT(*) AS c FROM executions ${w}
         GROUP BY error_signature, COALESCE(failed_node, ''), ts - (ts % 60000)
       ) per_minute GROUP BY error_signature, node`,
      params
    );
    // One row per distinct message: 10 000 identical failures are a single row here.
    const messages = await this.db.query<Record<string, unknown>>(
      `SELECT error_signature, COALESCE(failed_node, '') AS node, error_message, COUNT(*) AS c FROM executions ${w}
       GROUP BY error_signature, COALESCE(failed_node, ''), error_message ORDER BY c DESC LIMIT ${MAX_ITEM_SCAN + 1}`,
      params
    );
    const sampled = messages.length > MAX_ITEM_SCAN;
    const groups = new Map<string, { counts: Map<string, number>; unidentified: number }>();
    for (const m of messages.slice(0, MAX_ITEM_SCAN)) {
      const key = groupKey(m.error_signature, m.node);
      let g = groups.get(key);
      if (!g) {
        g = { counts: new Map(), unidentified: 0 };
        groups.set(key, g);
      }
      const item = errorItem(m.error_message as string | null);
      const c = Number(m.c);
      if (item === null) {
        g.unidentified += c;
      } else {
        g.counts.set(item, (g.counts.get(item) ?? 0) + c);
      }
    }
    const peakByKey = new Map(peaks.map((p) => [groupKey(p.error_signature, p.node), Number(p.peak)]));
    for (const key of new Set([...peakByKey.keys(), ...groups.keys()])) {
      const g = groups.get(key);
      const ranked = [...(g?.counts ?? [])].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      out.set(key, {
        peak_per_minute: peakByKey.get(key) ?? 0,
        distinct_items: ranked.length ? ranked.length : null,
        top_items: ranked.slice(0, 5).map(([item, count]) => ({ item, count })),
        unidentified_count: g?.unidentified ?? 0,
        items_sampled: sampled,
      });
    }
    return out;
  }

  async prune(olderThanTs: number): Promise<number> {
    const rows = await this.db.query('DELETE FROM executions WHERE ts < ? RETURNING id', [olderThanTs]);
    // Same retention for captured webhook requests: by age, and when their summary row is gone.
    await this.db.query(
      `DELETE FROM webhook_payloads WHERE ts < ?
         OR NOT EXISTS (SELECT 1 FROM executions e WHERE e.execution_id = webhook_payloads.execution_id)
       RETURNING execution_id`,
      [olderThanTs]
    );
    return rows.length;
  }

  async savePayload(p: WebhookPayload): Promise<void> {
    const j = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
    await this.db.query(
      `INSERT INTO webhook_payloads
         (execution_id, workflow_id, node_name, node_type, method, webhook_url, headers_json, query_json, params_json, body_json, binary_json, truncated, ts, captured_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (execution_id) DO UPDATE SET
         workflow_id = excluded.workflow_id, node_name = excluded.node_name, node_type = excluded.node_type,
         method = excluded.method, webhook_url = excluded.webhook_url, headers_json = excluded.headers_json,
         query_json = excluded.query_json, params_json = excluded.params_json, body_json = excluded.body_json,
         binary_json = excluded.binary_json, truncated = excluded.truncated, ts = excluded.ts, captured_at = excluded.captured_at
       RETURNING execution_id`,
      [
        p.execution_id, p.workflow_id, p.node_name, p.node_type, p.method, p.webhook_url,
        j(p.headers), j(p.query), j(p.params), j(p.body), j(p.binary), p.truncated ? 1 : 0, p.ts, p.captured_at,
      ]
    );
  }

  async getPayload(executionId: string): Promise<WebhookPayload | null> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM webhook_payloads WHERE execution_id = ?', [executionId]);
    const r = rows[0];
    if (!r) {
      return null;
    }
    const parse = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : null);
    return {
      execution_id: String(r.execution_id),
      workflow_id: (r.workflow_id as string | null) ?? null,
      node_name: (r.node_name as string | null) ?? null,
      node_type: (r.node_type as string | null) ?? null,
      method: (r.method as string | null) ?? null,
      webhook_url: (r.webhook_url as string | null) ?? null,
      headers: parse(r.headers_json),
      query: parse(r.query_json),
      params: parse(r.params_json),
      body: parse(r.body_json),
      binary: parse(r.binary_json),
      truncated: Number(r.truncated) === 1,
      ts: Number(r.ts),
      captured_at: Number(r.captured_at),
    };
  }

  async hasPayload(executionId: string): Promise<boolean> {
    const rows = await this.db.query('SELECT 1 AS ok FROM webhook_payloads WHERE execution_id = ?', [executionId]);
    return rows.length > 0;
  }

  async missingTiming(sinceTs: number, limit: number): Promise<string[]> {
    const rows = await this.db.query<{ execution_id: string }>(
      `SELECT execution_id FROM executions
       WHERE execution_id IS NOT NULL AND (duration_ms IS NULL OR started_at IS NULL) AND ts >= ?
       ORDER BY ts DESC LIMIT ?`,
      [sinceTs, limit]
    );
    return rows.map((r) => r.execution_id);
  }

  async ping(): Promise<boolean> {
    await this.db.query('SELECT 1 AS ok');
    return true;
  }

  close(): Promise<void> {
    return this.db.close();
  }
}
