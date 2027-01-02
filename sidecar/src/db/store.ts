import type { ModelTokens } from '../cost.js';
import type { ModelRunRow } from '../modelCompare.js';
import { DEFAULT_CORRELATION_ID_PATHS, findCorrelationId, parseCorrelationPaths } from '../correlation.js';
import { EMPTY_RESULT_TAG, type EmptyFinding } from '../emptyResult.js';
import { SIGNATURE_VERSION, errorItem, errorSignature } from '../normalize.js';
import { maskText } from '../privacy.js';
import type { Rating } from '../score.js';
import { randomUUID } from 'node:crypto';
import type { StoredAgentRun } from '../types.js';
import type { ToolKind } from '../tools.js';
import type { AlertKind, Comparison, DailyTotal, DueAlert, ErrorGroupState, ExecutionFilters, ExecutionRow, Replay, ReplayInput, Review, ReviewInput, ReviewState, ReviewVerdict, Stats, TelemetryEvent, TraceNode, TraceSummary, WebhookPayload } from '../types.js';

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

/** What the startup fill of correlation ids did. */
export interface CorrelationMigration {
  /** Stored webhook requests read. */
  scanned: number;
  /** Executions that have a correlation id now and had none before. */
  filled: number;
  /** True when CORRELATION_ID_PATHS changed and ids read from requests were recalculated. */
  pathsChanged: boolean;
}

export interface StoreOptions {
  /** Parsed CORRELATION_ID_PATHS, used to fill correlation ids of existing rows from their stored webhook request. */
  correlationPaths?: string[][];
  /** Extra field names (MASK_FIELDS) masked in saved prompts and answers, with personal data and secrets. */
  maskFields?: string[];
  /**
   * When set, alerts are queued for new and returning error groups, due this many ms after the failure (so a
   * failure that moves to another group, or turns out to be a manual run, is not alerted). Unset: no alerts.
   */
  alertDelayMs?: number;
}

export interface Store {
  init(): Promise<void>;
  /** Set by init() when correlation ids were filled in from stored webhook requests. */
  correlationMigration?: CorrelationMigration | null;
  /** Set by init() when stored signatures were recalculated for new grouping rules. */
  signatureMigration?: SignatureMigration | null;
  upsert(ev: TelemetryEvent): Promise<ExecutionRow>;
  list(f: ExecutionFilters): Promise<{ items: ExecutionRow[]; total: number }>;
  getByExecutionId(executionId: string): Promise<ExecutionRow | null>;
  /** Which of these execution ids are stored. */
  knownExecutionIds(executionIds: string[]): Promise<Set<string>>;
  /**
   * Records the empty steps found in a successful run ([] when none). With findings, a derived outcome tag
   * becomes empty_result; a tag sent by the workflow is kept.
   */
  saveEmptyResult(executionId: string, findings: EmptyFinding[]): Promise<ExecutionRow | null>;
  saveTokenCountEstimated(executionId: string, tokenCount: number, estimated: boolean): Promise<void>;
  saveDerivedTokens(executionId: string, total: number | null, estimated: boolean): Promise<ExecutionRow | null>;
  needingDataRead(limit: number): Promise<ExecutionRow[]>;
  saveExecutionData(executionId: string, waitMs: number | null): Promise<void>;
  rollupDays(fromDay: number, toDay: number): Promise<void>;
  daily(range: { from?: number; to?: number; workflow?: string[] }): Promise<DailyTotal[]>;
  stats(range: { from?: number; to?: number; workflow?: string[]; all_runs?: boolean }): Promise<Stats>;
  prune(olderThanTs: number, dailyKeepFromTs?: number): Promise<number>;
  saveReview(r: ReviewInput): Promise<Review | null>;
  reviews(executionId: string): Promise<Review[]>;
  deleteReviews(executionId: string, node?: { node_name: string; run_index: number }): Promise<number>;
  /** Saves a replay, with its prompts and answers masked. */
  saveReplay(r: ReplayInput): Promise<Replay>;
  /** Replays of a run, newest first; of one AI step when node is given. */
  replays(executionId: string, node?: { node_name: string; run_index: number }): Promise<Replay[]>;
  /** Every review, newest first (the answers a comparison can be made of). */
  allReviews(opts?: { limit?: number; verdict?: 'good' | 'bad' }): Promise<Review[]>;
  saveComparison(c: Pick<Comparison, 'name' | 'cases' | 'variants' | 'calls_planned'>): Promise<Comparison>;
  comparisonProgress(id: string, update: { calls_done: number; status?: Comparison['status'] }): Promise<void>;
  comparisons(limit?: number): Promise<Comparison[]>;
  comparison(id: string): Promise<Comparison | null>;
  comparisonReplays(id: string): Promise<Replay[]>;
  /** Deletes a comparison and its replays. False when there is none. */
  deleteComparison(id: string): Promise<boolean>;
  /** Blind ratings (rater me) and AI judge verdicts (rater ai) of a comparison's answers. */
  ratings(comparisonId: string): Promise<Rating[]>;
  saveRating(r: Omit<Rating, 'created_at'>): Promise<void>;
  deleteRating(comparisonId: string, target: string, rater: Rating['rater']): Promise<void>;
  judgeProgress(id: string, update: { status: 'running' | 'done' | 'interrupted'; done: number; planned?: number; provider?: string; model?: string }): Promise<void>;
  saveModelTokens(executionId: string, rows: ModelTokens[], source: 'execution' | 'trace'): Promise<void>;
  /** Replaces the saved tool calls of a run's agents (already masked and hashed), and marks the run as read for them. */
  saveAgentToolRuns(executionId: string, workflowId: string | null, runs: Omit<StoredAgentRun, 'execution_id' | 'workflow_id' | 'created_at'>[]): Promise<void>;
  agentToolRuns(executionId: string): Promise<StoredAgentRun[]>;
  /** The latest saved agent runs of a workflow (for its tool list). */
  workflowAgentRuns(workflowId: string, limit?: number): Promise<StoredAgentRun[]>;
  markToolCallsRead(executionId: string): Promise<void>;
  /** Marks the runs with saved tool calls to be read again (when how they are saved changes); returns how many. */
  rereadToolCalls(): Promise<number>;
  /** Runs read before tool calls were saved, that may have some (they used tokens). */
  needingToolCalls(limit: number): Promise<ExecutionRow[]>;
  /** Your read/write labels per tool of a workflow. */
  toolKinds(workflowId: string): Promise<Map<string, ToolKind>>;
  setToolKind(workflowId: string, toolName: string, kind: ToolKind | null): Promise<void>;
  /** A small value kept across restarts (sidecar_meta). */
  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
  /** Whether a run from n8n (with an execution id) started before ts. */
  hasRunBefore(ts: number): Promise<boolean>;
  markModelTokensRead(executionId: string): Promise<void>;
  modelTokens(executionIds: string[]): Promise<Map<string, ModelTokens[]>>;
  modelTokensByWorkflow(range: { from?: number; to?: number; workflow?: string[] }): Promise<Array<ModelTokens & { workflow_id: string; workflow_name: string | null; runs: number; at: number }>>;
  /** Tokens per model of each finished, counted run in a time range, with the run's status, time and error. */
  modelRuns(range: { from?: number; to?: number; workflow?: string[] }): Promise<ModelRunRow[]>;
  /** The tool names each run's agents called, in order (one entry per call). */
  toolNamesByRun(executionIds: string[]): Promise<Map<string, string[]>>;
  /** Which database this is. */
  readonly dialect: 'sqlite' | 'postgres';
  needingModelTokens(limit: number): Promise<ExecutionRow[]>;
  groupStates(): Promise<ErrorGroupState[]>;
  setGroupFixed(signature: string, failedNode: string | null, fixed: boolean): Promise<ErrorGroupState | null>;
  dueAlerts(now?: number): Promise<DueAlert[]>;
  alertDone(g: Pick<ErrorGroupState, 'error_signature' | 'failed_node'>, outcome: { sent: true } | { sent: false; retryAt: number | null }): Promise<void>;
  /** Execution ids seen since `sinceTs` that still lack timing (used to resume enrichment after a restart). */
  missingTiming(sinceTs: number, limit: number): Promise<string[]>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
  /** Insert or replace the captured webhook request of an execution. */
  savePayload(p: WebhookPayload): Promise<void>;
  getPayload(executionId: string): Promise<WebhookPayload | null>;
  hasPayload(executionId: string): Promise<boolean>;
  /** Saves node runs from n8n's OpenTelemetry trace; a span sent twice is saved once. */
  saveTraceNodes(nodes: TraceNode[]): Promise<void>;
  /** Node runs of an execution from its trace, in the order they started. */
  traceNodes(executionId: string): Promise<TraceNode[]>;
  /** Workflow ids of runs known only from n8n's traces (no /ingest event), most recent first. */
  traceOnlyWorkflowIds(): Promise<string[]>;
  /**
   * Deletes runs known only from n8n's traces that belong to `workflowIds` (and, with `errorMode`, any that ran in
   * n8n's error mode), with their trace nodes and webhook requests. Reviewed runs are kept. Returns the deleted ids.
   */
  deleteTraceOnlyRuns(workflowIds: string[], opts?: { errorMode?: boolean }): Promise<string[]>;
}

/** A run that n8n's traces reported and no workflow sent to /ingest/*. */
const TRACE_ONLY = 'has_trace_event = 1 AND has_error_event = 0 AND has_run_event = 0';

const COLUMNS = [
  'execution_id',
  'workflow_id',
  'workflow_name',
  'status',
  'outcome_tag',
  'outcome_tag_source',
  'failed_node',
  'error_message',
  'error_description',
  'error_code',
  'error_stack',
  'error_signature',
  'duration_ms',
  'token_count',
  'token_count_estimated',
  'token_count_source',
  'wait_ms',
  'data_read_at',
  'mode',
  'execution_url',
  'retry_of',
  'correlation_id',
  'correlation_source',
  'empty_result_json',
  'metadata_json',
  'has_error_event',
  'has_run_event',
  'has_trace_event',
  'trace_json',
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
      outcome_tag_source TEXT,
      failed_node TEXT,
      error_message TEXT,
      error_description TEXT,
      error_code TEXT,
      error_stack TEXT,
      error_signature TEXT,
      duration_ms BIGINT,
      token_count BIGINT,
      token_count_estimated INTEGER,
      token_count_source TEXT,
      wait_ms BIGINT,
      data_read_at BIGINT,
      review_state TEXT,
      mode TEXT,
      execution_url TEXT,
      retry_of TEXT,
      correlation_id TEXT,
      correlation_source TEXT,
      empty_result_json TEXT,
      metadata_json TEXT,
      has_error_event INTEGER NOT NULL DEFAULT 0,
      has_run_event INTEGER NOT NULL DEFAULT 0,
      has_trace_event INTEGER NOT NULL DEFAULT 0,
      trace_json TEXT,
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
      correlation_id TEXT,
      ts BIGINT NOT NULL,
      captured_at BIGINT NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS ix_webhook_payloads_ts ON webhook_payloads (ts)',
    // Node runs from n8n's OpenTelemetry trace (node.execute spans), kept as long as their run.
    `CREATE TABLE IF NOT EXISTS trace_nodes (
      execution_id TEXT NOT NULL,
      span_id TEXT NOT NULL,
      trace_id TEXT,
      node_name TEXT NOT NULL,
      node_type TEXT,
      parent_node TEXT,
      status TEXT NOT NULL,
      items_in BIGINT,
      items_out BIGINT,
      operation TEXT,
      provider TEXT,
      model TEXT,
      input_tokens BIGINT,
      output_tokens BIGINT,
      usage_reported INTEGER,
      error_type TEXT,
      error_message TEXT,
      termination_reason TEXT,
      started_at BIGINT,
      duration_ms BIGINT,
      PRIMARY KEY (execution_id, span_id)
    )`,
    // Small key/value table for schema facts such as the rules version of the stored error signatures.
    'CREATE TABLE IF NOT EXISTS sidecar_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
    // Daily totals per workflow, kept after the detailed rows of a day are pruned. day = UTC day number (ts / 86400000).
    `CREATE TABLE IF NOT EXISTS daily_workflow_totals (
      day BIGINT NOT NULL,
      workflow_id TEXT NOT NULL,
      workflow_name TEXT,
      runs BIGINT NOT NULL,
      failures BIGINT NOT NULL,
      empty_results BIGINT NOT NULL,
      duration_runs BIGINT NOT NULL,
      total_duration_ms BIGINT NOT NULL,
      total_wait_ms BIGINT NOT NULL,
      tokens BIGINT NOT NULL,
      tokens_estimated INTEGER NOT NULL,
      updated_at BIGINT NOT NULL,
      PRIMARY KEY (day, workflow_id)
    )`,
    // Reviews of AI answers, one per LLM call (node and run index) in a run. Kept until deleted, with the prompt
    // and answer as they were, so they outlive n8n's execution data and the sidecar's own retention.
    `CREATE TABLE IF NOT EXISTS reviews (
      execution_id TEXT NOT NULL,
      node_name TEXT NOT NULL,
      run_index INTEGER NOT NULL,
      verdict TEXT,
      corrected_answer TEXT,
      note TEXT,
      prompt TEXT,
      answer TEXT,
      model TEXT,
      workflow_id TEXT,
      workflow_name TEXT,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      PRIMARY KEY (execution_id, node_name, run_index)
    )`,
    // Replays of AI steps (Telescope Replay webhook). Their own table: they are never runs and never in stats.
    `CREATE TABLE IF NOT EXISTS replays (
      id TEXT PRIMARY KEY,
      execution_id TEXT NOT NULL,
      node_name TEXT NOT NULL,
      run_index INTEGER NOT NULL,
      workflow_id TEXT,
      workflow_name TEXT,
      source TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      answer_model TEXT,
      system_prompt TEXT,
      user_prompt TEXT,
      edited INTEGER NOT NULL DEFAULT 0,
      answer TEXT,
      error TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      duration_ms INTEGER,
      original_model TEXT,
      original_answer TEXT,
      original_tools TEXT,
      created_at BIGINT NOT NULL
    )`,
    'CREATE INDEX IF NOT EXISTS ix_replays_step ON replays (execution_id, node_name, run_index, created_at)',
    // Comparisons: saved AI steps replayed with 2 to 4 variants; the answers are their replays.
    `CREATE TABLE IF NOT EXISTS comparisons (
      id TEXT PRIMARY KEY,
      name TEXT,
      status TEXT NOT NULL,
      cases_json TEXT NOT NULL,
      variants_json TEXT NOT NULL,
      calls_planned INTEGER NOT NULL,
      calls_done INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      finished_at BIGINT
    )`,
    // Your blind ratings (rater 'me': good or bad) and the AI judge's verdicts (rater 'ai') of a comparison's answers.
    // target: a replay id, or 'original:' and the AI step for the original answer.
    `CREATE TABLE IF NOT EXISTS comparison_ratings (
      comparison_id TEXT NOT NULL,
      target TEXT NOT NULL,
      rater TEXT NOT NULL,
      rating TEXT NOT NULL,
      reason TEXT,
      judge_provider TEXT,
      judge_model TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      duration_ms INTEGER,
      created_at BIGINT NOT NULL,
      PRIMARY KEY (comparison_id, target, rater)
    )`,
    // The tool calls of each agent run, in order, for replays: masked arguments and responses, and keyed hashes of
    // the original argument values (never the values). Kept as long as the run is.
    `CREATE TABLE IF NOT EXISTS agent_tool_runs (
      execution_id TEXT NOT NULL,
      agent_node TEXT NOT NULL,
      agent_run INTEGER NOT NULL,
      workflow_id TEXT,
      data_json TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      PRIMARY KEY (execution_id, agent_node, agent_run)
    )`,
    'CREATE INDEX IF NOT EXISTS ix_agent_tool_runs_workflow ON agent_tool_runs (workflow_id, created_at)',
    // Your read/write label of a workflow's tool, over the automatic one.
    `CREATE TABLE IF NOT EXISTS tool_kinds (
      workflow_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      updated_at BIGINT NOT NULL,
      PRIMARY KEY (workflow_id, tool_name)
    )`,
    // Per error group (signature and failed node, '' for none): open or marked fixed, and its pending alert.
    `CREATE TABLE IF NOT EXISTS run_model_tokens (
      execution_id TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens BIGINT,
      output_tokens BIGINT,
      calls INTEGER NOT NULL,
      estimated INTEGER NOT NULL,
      source TEXT NOT NULL,
      PRIMARY KEY (execution_id, model)
    )`,
    `CREATE TABLE IF NOT EXISTS error_group_state (
      error_signature TEXT NOT NULL,
      failed_node TEXT NOT NULL,
      status TEXT NOT NULL,
      first_seen BIGINT NOT NULL,
      last_seen BIGINT NOT NULL,
      fixed_at BIGINT,
      alert_kind TEXT,
      alert_due_at BIGINT,
      alerted_at BIGINT,
      alert_count INTEGER NOT NULL DEFAULT 0,
      alert_attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (error_signature, failed_node)
    )`,
  ];
}

// Merge rules when a second event arrives for the same execution_id:
//  * non-null incoming values fill in / replace stored ones (COALESCE)
//  * an `error` status is sticky; once an execution has failed a later event cannot mark it successful
//  * once failed, the first outcome tag recorded is kept
//  * a failure sets its tag (error), as before
//  * otherwise a tag sent by the workflow is never replaced by one the sidecar derived (ok, high_tokens,
//    empty_result), and empty_result, found in the run's data, is only replaced by a sent tag
//  * ts keeps the earliest observation
const tagMerge = (col: 'outcome_tag' | 'outcome_tag_source') => `CASE
    WHEN executions.status = 'error' THEN CASE WHEN executions.outcome_tag IS NOT NULL THEN executions.${col} ELSE excluded.${col} END
    WHEN excluded.outcome_tag IS NULL THEN executions.${col}
    WHEN excluded.status IN ('error', 'crashed') THEN excluded.${col}
    WHEN executions.outcome_tag IS NULL OR excluded.outcome_tag_source = 'workflow' THEN excluded.${col}
    WHEN executions.outcome_tag_source = 'workflow' THEN executions.${col}
    WHEN executions.outcome_tag = '${EMPTY_RESULT_TAG}' THEN executions.${col}
    ELSE excluded.${col} END`;
// A token count read from the trace never replaces one the workflow sent.
const TRACE_KEEPS_SENT = "(excluded.token_count_source = 'trace' AND executions.token_count_source = 'workflow')";
const UPSERT_SET = `
  workflow_id = COALESCE(excluded.workflow_id, executions.workflow_id),
  workflow_name = COALESCE(excluded.workflow_name, executions.workflow_name),
  status = CASE WHEN executions.status = 'error' THEN executions.status ELSE excluded.status END,
  outcome_tag = ${tagMerge('outcome_tag')},
  outcome_tag_source = ${tagMerge('outcome_tag_source')},
  failed_node = COALESCE(excluded.failed_node, executions.failed_node),
  error_message = COALESCE(excluded.error_message, executions.error_message),
  error_description = COALESCE(excluded.error_description, executions.error_description),
  error_code = COALESCE(excluded.error_code, executions.error_code),
  error_stack = COALESCE(excluded.error_stack, executions.error_stack),
  error_signature = COALESCE(excluded.error_signature, executions.error_signature),
  duration_ms = COALESCE(excluded.duration_ms, executions.duration_ms),
  token_count = CASE WHEN ${TRACE_KEEPS_SENT} THEN executions.token_count ELSE COALESCE(excluded.token_count, executions.token_count) END,
  token_count_estimated = CASE
    WHEN ${TRACE_KEEPS_SENT} THEN executions.token_count_estimated
    WHEN excluded.token_count IS NOT NULL AND (executions.token_count IS NULL OR excluded.token_count <> executions.token_count) THEN excluded.token_count_estimated
    ELSE COALESCE(excluded.token_count_estimated, executions.token_count_estimated) END,
  token_count_source = CASE WHEN ${TRACE_KEEPS_SENT} OR excluded.token_count IS NULL THEN executions.token_count_source ELSE excluded.token_count_source END,
  wait_ms = COALESCE(excluded.wait_ms, executions.wait_ms),
  data_read_at = COALESCE(excluded.data_read_at, executions.data_read_at),
  mode = COALESCE(excluded.mode, executions.mode),
  execution_url = COALESCE(excluded.execution_url, executions.execution_url),
  retry_of = COALESCE(excluded.retry_of, executions.retry_of),
  correlation_id = COALESCE(excluded.correlation_id, executions.correlation_id),
  correlation_source = CASE WHEN excluded.correlation_id IS NOT NULL THEN excluded.correlation_source ELSE executions.correlation_source END,
  empty_result_json = COALESCE(excluded.empty_result_json, executions.empty_result_json),
  metadata_json = COALESCE(excluded.metadata_json, executions.metadata_json),
  has_error_event = CASE WHEN excluded.has_error_event = 1 OR executions.has_error_event = 1 THEN 1 ELSE 0 END,
  has_run_event = CASE WHEN excluded.has_run_event = 1 OR executions.has_run_event = 1 THEN 1 ELSE 0 END,
  has_trace_event = CASE WHEN excluded.has_trace_event = 1 OR executions.has_trace_event = 1 THEN 1 ELSE 0 END,
  trace_json = COALESCE(excluded.trace_json, executions.trace_json),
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

function parseFindings(v: unknown): EmptyFinding[] | null {
  if (typeof v !== 'string') {
    return null;
  }
  try {
    const parsed = JSON.parse(v) as unknown;
    return Array.isArray(parsed) ? (parsed as EmptyFinding[]) : null;
  } catch {
    return null;
  }
}

/**
 * Runs counted the way n8n Insights counts them: production runs only, not manual (test) runs or sub-workflow runs
 * (n8n mode "integrated"). A run of an error workflow (mode "error") is a run of that error workflow, under its own
 * workflow id; the failure it reports is the failed run's own row. Runs whose mode is not known yet are counted.
 */
export const NOT_COUNTED_MODES = ['manual', 'integrated'] as const;
const COUNTED_RUN = `(mode IS NULL OR mode NOT IN (${NOT_COUNTED_MODES.map((m) => `'${m}'`).join(', ')}))`;
/** Failures that make up an error group's state and alerts: counted runs (no manual or sub-workflow runs). */
const GROUPED_STATUS = new Set(['error', 'crashed']);
const GROUPED_ROW = `error_signature IS NOT NULL AND status IN ('error', 'crashed') AND ${COUNTED_RUN}`;

function toGroupState(r: Record<string, unknown>): ErrorGroupState {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    error_signature: String(r.error_signature),
    failed_node: r.failed_node ? String(r.failed_node) : null,
    status: r.status === 'fixed' ? 'fixed' : 'open',
    first_seen: Number(r.first_seen),
    last_seen: Number(r.last_seen),
    fixed_at: num(r.fixed_at),
    alert_kind: r.alert_kind === 'new' || r.alert_kind === 'returned' ? r.alert_kind : null,
    alert_due_at: num(r.alert_due_at),
    alerted_at: num(r.alerted_at),
    alert_count: Number(r.alert_count ?? 0),
    alert_attempts: Number(r.alert_attempts ?? 0),
  };
}
const DAY_MS = 86_400_000;
/** Peak failures per minute are counted in a rolling window of this length. */
const PEAK_WINDOW_MS = 60_000;
const FAILED = "status IN ('error', 'crashed')";
/** Duration without time spent waiting (Wait nodes, forms, approvals); wait_ms is null until the run's data was read. */
const ACTIVE_DURATION = 'CASE WHEN wait_ms IS NULL THEN duration_ms WHEN wait_ms > duration_ms THEN 0 ELSE duration_ms - wait_ms END';

/** 1 when any counted token_count in the group is an n8n estimate. */
const TOKENS_ESTIMATED = 'COALESCE(MAX(CASE WHEN token_count IS NOT NULL AND token_count_estimated = 1 THEN 1 ELSE 0 END), 0)';

/** Runs with an empty result: tagged empty_result (by the workflow or the sidecar), or successful with empty steps found. */
const EMPTY_RESULT_COND = `(outcome_tag = '${EMPTY_RESULT_TAG}' OR (status = 'success' AND empty_result_json IS NOT NULL AND empty_result_json <> '[]'))`;

function parseTrace(v: unknown): TraceSummary | null {
  if (typeof v !== 'string' || !v) {
    return null;
  }
  try {
    const t = JSON.parse(v) as unknown;
    return typeof t === 'object' && t !== null && !Array.isArray(t) ? (t as TraceSummary) : null;
  } catch {
    return null;
  }
}

function toTraceNode(r: Record<string, unknown>): TraceNode {
  return {
    execution_id: String(r.execution_id),
    span_id: String(r.span_id),
    trace_id: (r.trace_id as string) ?? '',
    node_name: String(r.node_name),
    node_type: (r.node_type as string) ?? null,
    parent_node: (r.parent_node as string) ?? null,
    status: r.status as TraceNode['status'],
    items_in: n(r.items_in),
    items_out: n(r.items_out),
    operation: (r.operation as string) ?? null,
    provider: (r.provider as string) ?? null,
    model: (r.model as string) ?? null,
    input_tokens: n(r.input_tokens),
    output_tokens: n(r.output_tokens),
    usage_reported: r.usage_reported === null || r.usage_reported === undefined ? null : Number(r.usage_reported) === 1,
    error_type: (r.error_type as string) ?? null,
    error_message: (r.error_message as string) ?? null,
    termination_reason: (r.termination_reason as string) ?? null,
    started_at: n(r.started_at),
    duration_ms: n(r.duration_ms),
  };
}

function toRow(r: Record<string, unknown>): ExecutionRow {
  return {
    id: Number(r.id),
    execution_id: (r.execution_id as string) ?? null,
    workflow_id: (r.workflow_id as string) ?? null,
    workflow_name: (r.workflow_name as string) ?? null,
    status: r.status as ExecutionRow['status'],
    outcome_tag: (r.outcome_tag as string) ?? null,
    outcome_tag_source: (r.outcome_tag_source as ExecutionRow['outcome_tag_source']) ?? null,
    failed_node: (r.failed_node as string) ?? null,
    error_message: (r.error_message as string) ?? null,
    error_description: (r.error_description as string) ?? null,
    error_code: (r.error_code as string) ?? null,
    error_stack: (r.error_stack as string) ?? null,
    error_signature: (r.error_signature as string) ?? null,
    duration_ms: n(r.duration_ms),
    token_count: n(r.token_count),
    token_count_estimated: r.token_count_estimated === null || r.token_count_estimated === undefined ? null : Number(r.token_count_estimated) === 1,
    token_count_source: (r.token_count_source as ExecutionRow['token_count_source']) ?? null,
    wait_ms: n(r.wait_ms),
    data_read_at: n(r.data_read_at),
    review_state: (r.review_state as ExecutionRow['review_state']) ?? null,
    mode: (r.mode as string) ?? null,
    execution_url: (r.execution_url as string) ?? null,
    retry_of: (r.retry_of as string) ?? null,
    correlation_id: (r.correlation_id as string) ?? null,
    correlation_source: (r.correlation_source as ExecutionRow['correlation_source']) ?? null,
    empty_result: parseFindings(r.empty_result_json),
    metadata: parseMetadata(r.metadata_json),
    has_error_event: Number(r.has_error_event) === 1,
    has_run_event: Number(r.has_run_event) === 1,
    has_trace_event: Number(r.has_trace_event) === 1,
    trace: parseTrace(r.trace_json),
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
  if (f.correlation_id) {
    clauses.push('correlation_id = ?');
    params.push(f.correlation_id);
  }
  if (f.empty_result) {
    clauses.push(EMPTY_RESULT_COND);
  }
  if (f.reviewed !== undefined) {
    clauses.push(f.reviewed ? 'review_state IS NOT NULL' : 'review_state IS NULL');
  }
  if (f.review_verdict) {
    clauses.push("review_state IN (?, 'mixed')");
    params.push(f.review_verdict);
  }
  if (f.q) {
    // LOWER(...) LIKE keeps behaviour identical on SQLite (case-insensitive LIKE) and Postgres (case-sensitive).
    const like = likePattern(f.q);
    const cols = ['execution_id', 'workflow_name', 'failed_node', 'error_message', 'error_description', 'error_code', 'outcome_tag', 'correlation_id'];
    clauses.push(`(${cols.map((c) => `LOWER(COALESCE(${c}, '')) LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    params.push(...cols.map(() => like));
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function modelTokensRow(r: Record<string, unknown>): ModelTokens {
  return {
    model: String(r.model),
    input_tokens: numOrNull(r.input_tokens),
    output_tokens: numOrNull(r.output_tokens),
    calls: Number(r.calls ?? 0),
    estimated: Number(r.estimated ?? 0) === 1,
    ...(r.searches === null || r.searches === undefined ? {} : { searches: Number(r.searches) }),
  };
}

const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function replayRow(r: Record<string, unknown>): Replay {
  let tools: string[] = [];
  try {
    const t = JSON.parse(String(r.original_tools ?? '[]'));
    tools = Array.isArray(t) ? t.map(String) : [];
  } catch {
    tools = [];
  }
  return {
    id: String(r.id),
    execution_id: String(r.execution_id),
    node_name: String(r.node_name),
    run_index: Number(r.run_index),
    workflow_id: strOrNull(r.workflow_id),
    workflow_name: strOrNull(r.workflow_name),
    source: r.source === 'masked_copy' ? 'masked_copy' : 'n8n',
    provider: String(r.provider),
    model: String(r.model),
    answer_model: strOrNull(r.answer_model),
    system_prompt: strOrNull(r.system_prompt),
    user_prompt: strOrNull(r.user_prompt),
    edited: Number(r.edited) === 1,
    answer: strOrNull(r.answer),
    error: strOrNull(r.error),
    input_tokens: numOrNull(r.input_tokens),
    output_tokens: numOrNull(r.output_tokens),
    duration_ms: numOrNull(r.duration_ms),
    original_model: strOrNull(r.original_model),
    original_answer: strOrNull(r.original_answer),
    original_tools: tools,
    tool_mode: r.tool_mode === 'agent' || r.tool_mode === 'no_tool_data' ? r.tool_mode : null,
    agent: jsonObject(r.agent_json) as Replay['agent'],
    comparison_id: strOrNull(r.comparison_id),
    variant_index: numOrNull(r.variant_index),
    created_at: Number(r.created_at),
  };
}

function jsonObject(v: unknown): Record<string, unknown> | null {
  if (typeof v !== 'string' || !v) {
    return null;
  }
  try {
    const o: unknown = JSON.parse(v);
    return typeof o === 'object' && o !== null && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function agentRunRow(r: Record<string, unknown>): StoredAgentRun {
  const d = jsonObject(r.data_json) ?? {};
  return {
    ...(d as unknown as StoredAgentRun),
    execution_id: String(r.execution_id),
    agent_node: String(r.agent_node),
    agent_run: Number(r.agent_run),
    workflow_id: strOrNull(r.workflow_id),
    created_at: Number(r.created_at),
  };
}

function jsonArray<T>(v: unknown): T[] {
  try {
    const parsed = JSON.parse(String(v ?? '[]'));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function comparisonRow(r: Record<string, unknown>): Comparison {
  const status = String(r.status);
  return {
    id: String(r.id),
    name: strOrNull(r.name),
    status: status === 'done' || status === 'interrupted' ? status : 'running',
    cases: jsonArray(r.cases_json),
    variants: jsonArray(r.variants_json),
    calls_planned: Number(r.calls_planned),
    calls_done: Number(r.calls_done),
    created_at: Number(r.created_at),
    finished_at: numOrNull(r.finished_at),
    judge_status: r.judge_status === 'running' || r.judge_status === 'done' || r.judge_status === 'interrupted' ? r.judge_status : null,
    judge_provider: strOrNull(r.judge_provider),
    judge_model: strOrNull(r.judge_model),
    judge_planned: Number(r.judge_planned ?? 0),
    judge_done: Number(r.judge_done ?? 0),
  };
}

export class SqlStore implements Store {
  private readonly correlationPaths: string[][];
  private readonly maskFields: string[];
  private readonly alertDelayMs: number | undefined;

  constructor(
    private readonly db: Driver,
    opts: StoreOptions = {}
  ) {
    this.correlationPaths = opts.correlationPaths ?? parseCorrelationPaths(DEFAULT_CORRELATION_ID_PATHS);
    this.maskFields = opts.maskFields ?? [];
    this.alertDelayMs = opts.alertDelayMs;
  }

  signatureMigration: SignatureMigration | null = null;
  correlationMigration: CorrelationMigration | null = null;

  async init(): Promise<void> {
    for (const stmt of ddl(this.db.dialect)) {
      await this.db.exec(stmt);
    }
    // Columns added after the first release: tables created by older versions get them here (existing rows are kept).
    await this.ensureColumn('executions', 'correlation_id', 'TEXT');
    await this.ensureColumn('executions', 'correlation_source', 'TEXT');
    await this.ensureColumn('webhook_payloads', 'correlation_id', 'TEXT');
    await this.ensureColumn('executions', 'outcome_tag_source', 'TEXT');
    await this.ensureColumn('executions', 'empty_result_json', 'TEXT');
    await this.ensureColumn('executions', 'error_description', 'TEXT');
    await this.ensureColumn('executions', 'error_code', 'TEXT');
    await this.ensureColumn('executions', 'token_count_estimated', 'INTEGER');
    await this.ensureColumn('executions', 'token_count_source', 'TEXT');
    await this.ensureColumn('executions', 'wait_ms', 'BIGINT');
    await this.ensureColumn('executions', 'data_read_at', 'BIGINT');
    await this.ensureColumn('executions', 'review_state', 'TEXT');
    await this.ensureColumn('executions', 'has_trace_event', 'INTEGER NOT NULL DEFAULT 0');
    await this.ensureColumn('executions', 'trace_json', 'TEXT');
    await this.ensureColumn('executions', 'model_tokens_at', 'BIGINT');
    await this.ensureColumn('run_model_tokens', 'searches', 'BIGINT');
    await this.ensureColumn('replays', 'comparison_id', 'TEXT');
    await this.ensureColumn('replays', 'variant_index', 'INTEGER');
    await this.ensureColumn('replays', 'tool_mode', 'TEXT');
    await this.ensureColumn('replays', 'agent_json', 'TEXT');
    await this.ensureColumn('executions', 'tool_calls_at', 'BIGINT');
    await this.db.exec('CREATE INDEX IF NOT EXISTS ix_replays_comparison ON replays (comparison_id, variant_index)');
    await this.ensureColumn('comparisons', 'judge_status', 'TEXT');
    await this.ensureColumn('comparisons', 'judge_provider', 'TEXT');
    await this.ensureColumn('comparisons', 'judge_model', 'TEXT');
    await this.ensureColumn('comparisons', 'judge_planned', 'INTEGER NOT NULL DEFAULT 0');
    await this.ensureColumn('comparisons', 'judge_done', 'INTEGER NOT NULL DEFAULT 0');
    await this.db.query("UPDATE comparisons SET judge_status = 'interrupted' WHERE judge_status = 'running'");
    // a comparison left running by a sidecar that stopped will not finish
    await this.db.query("UPDATE comparisons SET status = 'interrupted', finished_at = ? WHERE status = 'running'", [Date.now()]);
    // counts stored before the sidecar counted tokens itself were all sent by a workflow
    await this.db.query("UPDATE executions SET token_count_source = 'workflow' WHERE token_count IS NOT NULL AND token_count_source IS NULL");
    await this.db.exec('CREATE INDEX IF NOT EXISTS ix_executions_correlation ON executions (correlation_id, ts)');
    await this.db.exec('CREATE INDEX IF NOT EXISTS ix_executions_retry_of ON executions (retry_of)');
    await this.migrateSignatures();
    await this.seedGroupState();
    await this.migrateCorrelation();
    await this.migrateTagSources();
    // successful runs checked before healthy ones were tagged: they are ok
    await this.db.query(
      "UPDATE executions SET outcome_tag = 'ok', outcome_tag_source = 'derived' WHERE status = 'success' AND outcome_tag IS NULL AND empty_result_json = '[]'"
    );
  }

  /**
   * Rows recorded before tag sources existed: the tags the sidecar sets on its own count as derived, any other
   * tag was sent by a workflow. Runs once.
   */
  private async migrateTagSources(): Promise<void> {
    const [meta] = await this.db.query<{ value: string }>("SELECT value FROM sidecar_meta WHERE key = 'outcome_tag_sources'");
    if (meta) {
      return;
    }
    await this.db.query(
      `UPDATE executions SET outcome_tag_source = CASE WHEN outcome_tag IN ('ok', 'error', 'high_tokens') THEN 'derived' ELSE 'workflow' END
       WHERE outcome_tag IS NOT NULL AND outcome_tag_source IS NULL`
    );
    await this.db.query(
      `INSERT INTO sidecar_meta (key, value) VALUES ('outcome_tag_sources', '1')
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`
    );
  }

  private async ensureColumn(table: string, column: string, type: string): Promise<void> {
    const cols =
      this.db.dialect === 'sqlite'
        ? await this.db.query<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
        : await this.db.query<{ name: string }>(
            'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?',
            [table]
          );
    if (!cols.some((c) => c.name === column)) {
      await this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  /**
   * Fills in correlation ids for rows recorded before they existed, from their stored (redacted) webhook
   * request, then lets retries inherit them. Runs once, and again when CORRELATION_ID_PATHS changes; only
   * ids read from requests or inherited are ever replaced, never ones sent on ingest.
   */
  private async migrateCorrelation(): Promise<void> {
    const pathsKey = JSON.stringify(this.correlationPaths);
    const [meta] = await this.db.query<{ value: string }>("SELECT value FROM sidecar_meta WHERE key = 'correlation_paths'");
    if (meta?.value === pathsKey) {
      return;
    }
    const pathsChanged = meta !== undefined;
    const countIds = async () =>
      Number((await this.db.query<{ c: unknown }>('SELECT COUNT(*) AS c FROM executions WHERE correlation_id IS NOT NULL'))[0]?.c ?? 0);
    const before = await countIds();
    if (pathsChanged) {
      await this.db.query("UPDATE executions SET correlation_id = NULL, correlation_source = NULL WHERE correlation_source IN ('webhook', 'retry')");
    }
    const parse = (v: unknown) => {
      try {
        return typeof v === 'string' ? JSON.parse(v) : null;
      } catch {
        return null;
      }
    };
    let scanned = 0;
    for (let offset = 0; ; offset += 500) {
      const page = await this.db.query<Record<string, unknown>>(
        `SELECT execution_id, headers_json, query_json, params_json, body_json, correlation_id FROM webhook_payloads
         ORDER BY execution_id LIMIT 500 OFFSET ${offset}`
      );
      scanned += page.length;
      const found = page.map((p) => ({
        id: String(p.execution_id),
        old: (p.correlation_id as string | null) ?? null,
        cid: findCorrelationId(
          { headers: parse(p.headers_json), query: parse(p.query_json), params: parse(p.params_json), body: parse(p.body_json) },
          this.correlationPaths
        ),
      }));
      const changed = found.filter((f) => f.cid !== f.old);
      if (changed.length) {
        await this.db.query(
          `UPDATE webhook_payloads SET correlation_id = CASE execution_id ${changed.map(() => 'WHEN ? THEN ?').join(' ')} END
           WHERE execution_id IN (${changed.map(() => '?').join(', ')})`,
          [...changed.flatMap((f) => [f.id, f.cid]), ...changed.map((f) => f.id)]
        );
      }
      const withId = found.filter((f) => f.cid !== null);
      if (withId.length) {
        await this.db.query(
          `UPDATE executions SET correlation_id = CASE execution_id ${withId.map(() => 'WHEN ? THEN ?').join(' ')} END, correlation_source = 'webhook'
           WHERE execution_id IN (${withId.map(() => '?').join(', ')}) AND correlation_source IS NULL`,
          [...withId.flatMap((f) => [f.id, f.cid]), ...withId.map((f) => f.id)]
        );
      }
      if (page.length < 500) {
        break;
      }
    }
    const retries = await this.db.query<{ execution_id: string }>(
      'SELECT execution_id FROM executions WHERE retry_of IS NOT NULL AND execution_id IS NOT NULL ORDER BY ts, id'
    );
    for (const r of retries) {
      await this.resolveCorrelation(r.execution_id);
    }
    await this.db.query(
      `INSERT INTO sidecar_meta (key, value) VALUES ('correlation_paths', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [pathsKey]
    );
    this.correlationMigration = { scanned, filled: Math.max(0, (await countIds()) - before), pathsChanged };
  }

  /**
   * Applies retry inheritance around one execution: a retry takes the correlation id of the run it retries
   * (unless an id was sent with its own event), and passes its id on to its own retries. Returns true when
   * this execution's id changed.
   */
  private async resolveCorrelation(executionId: string, depth = 0): Promise<boolean> {
    const [r] = await this.db.query<{ correlation_id: string | null; correlation_source: string | null; retry_of: string | null }>(
      'SELECT correlation_id, correlation_source, retry_of FROM executions WHERE execution_id = ?',
      [executionId]
    );
    if (!r) {
      return false;
    }
    let cid = r.correlation_id;
    let changed = false;
    if (r.retry_of && r.retry_of !== executionId && r.correlation_source !== 'ingest') {
      const [orig] = await this.db.query<{ correlation_id: string | null }>('SELECT correlation_id FROM executions WHERE execution_id = ?', [r.retry_of]);
      if (orig?.correlation_id && (orig.correlation_id !== cid || r.correlation_source !== 'retry')) {
        await this.db.query("UPDATE executions SET correlation_id = ?, correlation_source = 'retry' WHERE execution_id = ?", [orig.correlation_id, executionId]);
        cid = orig.correlation_id;
        changed = true;
      }
    }
    if (cid && depth < 10) {
      const children = await this.db.query<{ execution_id: string }>(
        `UPDATE executions SET correlation_id = ?, correlation_source = 'retry'
         WHERE retry_of = ? AND execution_id <> ? AND COALESCE(correlation_source, '') <> 'ingest'
           AND (correlation_id IS NULL OR correlation_id <> ? OR COALESCE(correlation_source, '') <> 'retry')
         RETURNING execution_id`,
        [cid, executionId, executionId, cid]
      );
      for (const c of children) {
        await this.resolveCorrelation(c.execution_id, depth + 1);
      }
    }
    return changed;
  }

  /**
   * Error signatures are stored per row, so when the grouping rules change (SIGNATURE_VERSION) they are
   * recalculated from error_message, error_description and error_code. Before any row is rewritten, the SQLite file is copied next to itself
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
    const rows = await this.db.query<{ id: unknown; error_message: string | null; error_description: string | null; error_code: string | null; error_signature: string | null }>(
      'SELECT id, error_message, error_description, error_code, error_signature FROM executions WHERE error_message IS NOT NULL OR error_signature IS NOT NULL'
    );
    const changes = rows
      .map((r) => ({ id: Number(r.id), old: r.error_signature ?? null, next: errorSignature(r.error_message, r.error_description, r.error_code) }))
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
      outcome_tag_source: ev.outcome_tag ? (ev.outcome_tag_source ?? 'derived') : null,
      failed_node: ev.failed_node,
      error_message: ev.error_message,
      error_description: ev.error_description,
      error_code: ev.error_code,
      error_stack: ev.error_stack,
      error_signature: ev.error_signature,
      duration_ms: ev.duration_ms,
      token_count: ev.token_count,
      token_count_estimated: ev.token_count === null || ev.token_count_estimated === null ? null : ev.token_count_estimated ? 1 : 0,
      token_count_source: ev.token_count === null ? null : ev.source === 'trace' ? 'trace' : 'workflow',
      wait_ms: null,
      data_read_at: null,
      mode: ev.mode,
      execution_url: ev.execution_url,
      retry_of: ev.retry_of,
      correlation_id: ev.correlation_id,
      correlation_source: ev.correlation_id ? 'ingest' : null,
      empty_result_json: null,
      metadata_json: ev.metadata_json,
      has_error_event: ev.source === 'error' ? 1 : 0,
      has_run_event: ev.source === 'run' ? 1 : 0,
      has_trace_event: ev.source === 'trace' ? 1 : 0,
      trace_json: ev.trace_json ?? null,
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
    let row = toRow(rows[0]!);
    // The message, description and code can come from different events (the workflow's report, the Error
    // Trigger, the run data): the signature is worked out from what the row holds after merging.
    const signature = errorSignature(row.error_message, row.error_description, row.error_code);
    if (signature !== row.error_signature && row.error_message) {
      const [fixed] = await this.db.query('UPDATE executions SET error_signature = ? WHERE id = ? RETURNING *', [signature, row.id]);
      row = toRow(fixed!);
    }
    if (row.error_signature && GROUPED_STATUS.has(row.status) && !NOT_COUNTED_MODES.includes(row.mode as (typeof NOT_COUNTED_MODES)[number])) {
      await this.trackGroup(row.error_signature, row.failed_node ?? '', row.ts);
    }
    if (row.execution_id && (row.retry_of || row.correlation_id) && (await this.resolveCorrelation(row.execution_id))) {
      return (await this.getByExecutionId(row.execution_id)) ?? row;
    }
    return row;
  }

  // ---------------------------------------------------------------- error group state and alerts

  /**
   * Records the error groups that exist, as open and without alerts: on the first start with group state, and
   * after the grouping rules change (the groups get new keys). So existing failures never cause an alert.
   */
  private async seedGroupState(): Promise<void> {
    const [meta] = await this.db.query<{ value: string }>("SELECT value FROM sidecar_meta WHERE key = 'error_group_state'");
    if (meta?.value === String(SIGNATURE_VERSION) && !this.signatureMigration?.changed) {
      return;
    }
    await this.db.query(
      `INSERT INTO error_group_state (error_signature, failed_node, status, first_seen, last_seen)
       SELECT error_signature, COALESCE(failed_node, ''), 'open', MIN(ts), MAX(ts) FROM executions
       WHERE ${GROUPED_ROW} GROUP BY error_signature, COALESCE(failed_node, '')
       ON CONFLICT (error_signature, failed_node) DO NOTHING`
    );
    await this.db.query(
      `INSERT INTO sidecar_meta (key, value) VALUES ('error_group_state', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [String(SIGNATURE_VERSION)]
    );
  }

  /** A failure of a group: a new group, or one marked fixed failing again, gets an alert; a repeat does not. */
  private async trackGroup(signature: string, node: string, ts: number): Promise<void> {
    const now = Date.now();
    const due = this.alertDelayMs === undefined ? null : now + this.alertDelayMs;
    const kind = (k: AlertKind) => (due === null ? null : k);
    const inserted = await this.db.query(
      `INSERT INTO error_group_state (error_signature, failed_node, status, first_seen, last_seen, alert_kind, alert_due_at)
       VALUES (?, ?, 'open', ?, ?, ?, ?) ON CONFLICT (error_signature, failed_node) DO NOTHING RETURNING status`,
      [signature, node, ts, ts, kind('new'), due]
    );
    if (inserted.length) {
      return;
    }
    // Only a failure after the group was marked fixed reopens it; one reported late (from before) does not.
    await this.db.query(
      `UPDATE error_group_state SET
         status = CASE WHEN status = 'fixed' AND ? > fixed_at THEN 'open' ELSE status END,
         alert_kind = CASE WHEN status = 'fixed' AND ? > fixed_at THEN ? ELSE alert_kind END,
         alert_due_at = CASE WHEN status = 'fixed' AND ? > fixed_at THEN ? ELSE alert_due_at END,
         alert_attempts = CASE WHEN status = 'fixed' AND ? > fixed_at THEN 0 ELSE alert_attempts END,
         first_seen = CASE WHEN ? < first_seen THEN ? ELSE first_seen END,
         last_seen = CASE WHEN ? > last_seen THEN ? ELSE last_seen END
       WHERE error_signature = ? AND failed_node = ?`,
      [ts, ts, kind('returned'), ts, due, ts, ts, ts, ts, ts, signature, node]
    );
  }

  async groupStates(): Promise<ErrorGroupState[]> {
    return (await this.db.query<Record<string, unknown>>('SELECT * FROM error_group_state ORDER BY last_seen DESC')).map(toGroupState);
  }

  /**
   * Marks a group fixed (its next failure reopens it with an alert), or open again (no alert). Returns the
   * group's state, or null when the sidecar has never seen it.
   */
  async setGroupFixed(signature: string, failedNode: string | null, fixed: boolean): Promise<ErrorGroupState | null> {
    const rows = await this.db.query<Record<string, unknown>>(
      `UPDATE error_group_state SET status = ?, fixed_at = ?, alert_kind = NULL, alert_due_at = NULL, alert_attempts = 0
       WHERE error_signature = ? AND failed_node = ? RETURNING *`,
      [fixed ? 'fixed' : 'open', fixed ? Date.now() : null, signature, failedNode ?? '']
    );
    return rows[0] ? toGroupState(rows[0]) : null;
  }

  /**
   * Alerts that are due, each checked against the stored runs first: a group whose failures all moved to another
   * group (its description or code arrived later), or turned out to be manual or sub-workflow runs, is dropped.
   */
  async dueAlerts(now = Date.now()): Promise<DueAlert[]> {
    const due = (await this.db.query<Record<string, unknown>>('SELECT * FROM error_group_state WHERE alert_kind IS NOT NULL AND alert_due_at <= ?', [now])).map(
      toGroupState
    );
    const out: DueAlert[] = [];
    for (const g of due) {
      const since = g.alert_kind === 'returned' ? (g.fixed_at ?? 0) : -1;
      const where = `WHERE ${GROUPED_ROW} AND error_signature = ? AND COALESCE(failed_node, '') = ? AND ts > ?`;
      const params = [g.error_signature, g.failed_node ?? '', since];
      const [c] = await this.db.query<Record<string, unknown>>(`SELECT COUNT(*) AS c, COUNT(DISTINCT workflow_id) AS w FROM executions ${where}`, params);
      const [latest] = await this.db.query(`SELECT * FROM executions ${where} ORDER BY ts DESC, id DESC LIMIT 1`, params);
      if (!latest || !Number(c?.c)) {
        // nothing left to alert about: a new group without failures is forgotten, a returned one is fixed again
        await this.db.query(
          g.alert_kind === 'new'
            ? 'DELETE FROM error_group_state WHERE error_signature = ? AND failed_node = ?'
            : "UPDATE error_group_state SET status = 'fixed', alert_kind = NULL, alert_due_at = NULL, alert_attempts = 0 WHERE error_signature = ? AND failed_node = ?",
          [g.error_signature, g.failed_node ?? '']
        );
        continue;
      }
      out.push({ group: g, kind: g.alert_kind!, count: Number(c!.c), workflow_count: Number(c!.w), sample: toRow(latest) });
    }
    return out;
  }

  /** The alert was delivered (sent) or given up on; retryAt: delivery failed, try again then. */
  async alertDone(g: Pick<ErrorGroupState, 'error_signature' | 'failed_node'>, outcome: { sent: true } | { sent: false; retryAt: number | null }): Promise<void> {
    const key = [g.error_signature, g.failed_node ?? ''];
    if (outcome.sent) {
      await this.db.query(
        `UPDATE error_group_state SET alert_kind = NULL, alert_due_at = NULL, alert_attempts = 0, alerted_at = ?, alert_count = alert_count + 1
         WHERE error_signature = ? AND failed_node = ?`,
        [Date.now(), ...key]
      );
    } else if (outcome.retryAt === null) {
      await this.db.query('UPDATE error_group_state SET alert_kind = NULL, alert_due_at = NULL, alert_attempts = 0 WHERE error_signature = ? AND failed_node = ?', key);
    } else {
      await this.db.query('UPDATE error_group_state SET alert_due_at = ?, alert_attempts = alert_attempts + 1 WHERE error_signature = ? AND failed_node = ?', [
        outcome.retryAt,
        ...key,
      ]);
    }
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
    // runs with a correlation id are counted under it in the error groups, not under the message item
    const clauses = [where.sql || 'WHERE 1 = 1', "(correlation_id IS NULL OR correlation_id = '')", ...parts.map(() => `LOWER(COALESCE(error_message, '')) LIKE ? ESCAPE '\\'`)];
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

  async knownExecutionIds(executionIds: string[]): Promise<Set<string>> {
    const known = new Set<string>();
    for (let i = 0; i < executionIds.length; i += 500) {
      const chunk = executionIds.slice(i, i + 500);
      const rows = await this.db.query<{ execution_id: string }>(
        `SELECT execution_id FROM executions WHERE execution_id IN (${chunk.map(() => '?').join(', ')})`,
        chunk
      );
      rows.forEach((r) => known.add(String(r.execution_id)));
    }
    return known;
  }

  async saveEmptyResult(executionId: string, findings: EmptyFinding[]): Promise<ExecutionRow | null> {
    const empty = findings.length > 0 ? 1 : 0;
    // keep: failed runs and tags sent by the workflow. Otherwise empty_result when empty; a healthy run without
    // a tag (found by the missed-run poll, or enriched before the telemetry call arrived) and a stale
    // empty_result (an earlier check) become ok.
    const keep = "status IN ('error', 'crashed') OR outcome_tag_source = 'workflow'";
    const rows = await this.db.query(
      `UPDATE executions SET empty_result_json = ?,
         outcome_tag = CASE WHEN ${keep} THEN outcome_tag WHEN ? = 1 THEN '${EMPTY_RESULT_TAG}'
           WHEN outcome_tag IS NULL OR outcome_tag = '${EMPTY_RESULT_TAG}' THEN 'ok' ELSE outcome_tag END,
         outcome_tag_source = CASE WHEN ${keep} THEN outcome_tag_source WHEN ? = 1 OR outcome_tag IS NULL OR outcome_tag = '${EMPTY_RESULT_TAG}' THEN 'derived'
           ELSE outcome_tag_source END,
         updated_at = ?
       WHERE execution_id = ?
       RETURNING *`,
      [JSON.stringify(findings), empty, empty, Date.now(), executionId]
    );
    return rows[0] ? toRow(rows[0]) : null;
  }

  /**
   * Saves the token total the sidecar counted from the execution data (null: no AI usage found). Never replaces a
   * count the workflow sent. Leaves the outcome tag alone.
   */
  async saveDerivedTokens(executionId: string, total: number | null, estimated: boolean): Promise<ExecutionRow | null> {
    const rows = await this.db.query(
      `UPDATE executions SET token_count = ?, token_count_estimated = ?, token_count_source = ?, updated_at = ?
       WHERE execution_id = ? AND (token_count_source IS NULL OR token_count_source <> 'workflow') AND (token_count IS NULL OR token_count_source = 'derived')
       RETURNING *`,
      [total, total === null ? null : estimated ? 1 : 0, total === null ? 'none' : 'derived', Date.now(), executionId]
    );
    return rows[0] ? toRow(rows[0]) : null;
  }

  /** Finished runs whose execution data the sidecar has not read yet (token count, waiting time), newest first. */
  async needingDataRead(limit: number): Promise<ExecutionRow[]> {
    const rows = await this.db.query(
      `SELECT * FROM executions
       WHERE execution_id IS NOT NULL AND status NOT IN ('running', 'waiting', 'unknown') AND data_read_at IS NULL
       ORDER BY ts DESC, id DESC LIMIT ?`,
      [limit]
    );
    return rows.map(toRow);
  }

  /**
   * Saves a run's input and output tokens per model. Tokens from the execution data replace any from traces;
   * traces never replace the execution data's.
   */
  async saveModelTokens(executionId: string, rows: ModelTokens[], source: 'execution' | 'trace'): Promise<void> {
    if (source === 'trace') {
      const [had] = await this.db.query("SELECT 1 AS x FROM run_model_tokens WHERE execution_id = ? AND source = 'execution'", [executionId]);
      const [read] = await this.db.query('SELECT 1 AS x FROM executions WHERE execution_id = ? AND model_tokens_at IS NOT NULL', [executionId]);
      if (had || read || rows.length === 0) {
        return;
      }
    }
    await this.db.query('DELETE FROM run_model_tokens WHERE execution_id = ?', [executionId]);
    for (const r of rows) {
      await this.db.query(
        'INSERT INTO run_model_tokens (execution_id, model, input_tokens, output_tokens, calls, estimated, source, searches) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [executionId, r.model, r.input_tokens, r.output_tokens, r.calls, r.estimated ? 1 : 0, source, r.searches ?? null]
      );
    }
    if (source === 'execution') {
      await this.db.query('UPDATE executions SET model_tokens_at = ? WHERE execution_id = ?', [Date.now(), executionId]);
    }
  }

  async getMeta(key: string): Promise<string | null> {
    const [row] = await this.db.query<{ value: string }>('SELECT value FROM sidecar_meta WHERE key = ?', [key]);
    return row ? String(row.value) : null;
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.db.query('INSERT INTO sidecar_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [key, value]);
  }

  async hasRunBefore(ts: number): Promise<boolean> {
    const rows = await this.db.query('SELECT 1 AS x FROM executions WHERE execution_id IS NOT NULL AND ts < ? LIMIT 1', [ts]);
    return rows.length > 0;
  }

  /** Marks a run whose execution data cannot give per-model tokens (n8n no longer has it): not asked for again. */
  async saveAgentToolRuns(executionId: string, workflowId: string | null, runs: Omit<StoredAgentRun, 'execution_id' | 'workflow_id' | 'created_at'>[]): Promise<void> {
    await this.db.query('DELETE FROM agent_tool_runs WHERE execution_id = ?', [executionId]);
    const now = Date.now();
    for (const r of runs) {
      await this.db.query('INSERT INTO agent_tool_runs (execution_id, agent_node, agent_run, workflow_id, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
        executionId,
        r.agent_node,
        r.agent_run,
        workflowId,
        JSON.stringify(r),
        now,
      ]);
    }
    await this.markToolCallsRead(executionId);
  }

  async agentToolRuns(executionId: string): Promise<StoredAgentRun[]> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM agent_tool_runs WHERE execution_id = ? ORDER BY agent_node, agent_run', [executionId]);
    return rows.map(agentRunRow);
  }

  async workflowAgentRuns(workflowId: string, limit = 20): Promise<StoredAgentRun[]> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM agent_tool_runs WHERE workflow_id = ? ORDER BY created_at DESC LIMIT ?', [workflowId, limit]);
    return rows.map(agentRunRow);
  }

  async markToolCallsRead(executionId: string): Promise<void> {
    await this.db.query('UPDATE executions SET tool_calls_at = ? WHERE execution_id = ?', [Date.now(), executionId]);
  }

  async rereadToolCalls(): Promise<number> {
    const ids = await this.db.query<{ execution_id: string }>('SELECT DISTINCT execution_id FROM agent_tool_runs');
    for (const { execution_id } of ids) {
      await this.db.query('UPDATE executions SET tool_calls_at = NULL WHERE execution_id = ?', [execution_id]);
    }
    return ids.length;
  }

  async needingToolCalls(limit: number): Promise<ExecutionRow[]> {
    const rows = await this.db.query(
      `SELECT * FROM executions
       WHERE execution_id IS NOT NULL AND status NOT IN ('running', 'waiting', 'unknown') AND tool_calls_at IS NULL
         AND data_read_at IS NOT NULL AND token_count IS NOT NULL AND token_count > 0
       ORDER BY ts DESC LIMIT ?`,
      [limit]
    );
    return rows.map(toRow);
  }

  async toolKinds(workflowId: string): Promise<Map<string, ToolKind>> {
    const rows = await this.db.query<{ tool_name: string; kind: string }>('SELECT tool_name, kind FROM tool_kinds WHERE workflow_id = ?', [workflowId]);
    return new Map(rows.filter((r) => r.kind === 'read' || r.kind === 'write').map((r) => [String(r.tool_name), r.kind as ToolKind]));
  }

  async setToolKind(workflowId: string, toolName: string, kind: ToolKind | null): Promise<void> {
    if (kind === null) {
      await this.db.query('DELETE FROM tool_kinds WHERE workflow_id = ? AND tool_name = ?', [workflowId, toolName]);
      return;
    }
    await this.db.query(
      'INSERT INTO tool_kinds (workflow_id, tool_name, kind, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (workflow_id, tool_name) DO UPDATE SET kind = excluded.kind, updated_at = excluded.updated_at',
      [workflowId, toolName, kind, Date.now()]
    );
  }

  async markModelTokensRead(executionId: string): Promise<void> {
    await this.db.query('UPDATE executions SET model_tokens_at = ? WHERE execution_id = ?', [Date.now(), executionId]);
  }

  /** Tokens per model of some runs. */
  async modelTokens(executionIds: string[]): Promise<Map<string, ModelTokens[]>> {
    const out = new Map<string, ModelTokens[]>();
    for (let i = 0; i < executionIds.length; i += 500) {
      const chunk = executionIds.slice(i, i + 500);
      const rows = await this.db.query(`SELECT * FROM run_model_tokens WHERE execution_id IN (${chunk.map(() => '?').join(', ')}) ORDER BY model`, chunk);
      for (const r of rows) {
        const id = String(r.execution_id);
        out.set(id, [...(out.get(id) ?? []), modelTokensRow(r)]);
      }
    }
    return out;
  }

  /**
   * Tokens per workflow, model and hour of the counted runs in a time range (manual test runs are left out, as in
   * the stats): each hour is priced as of its start. runs: the workflow's runs with tokens in the whole range.
   */
  async modelTokensByWorkflow(range: { from?: number; to?: number; workflow?: string[] }): Promise<Array<ModelTokens & { workflow_id: string; workflow_name: string | null; runs: number; at: number }>> {
    const w = buildWhere({ from: range.from, to: range.to, workflow: range.workflow });
    const counted = `(SELECT * FROM executions ${w.sql ? w.sql + ' AND' : 'WHERE'} ${COUNTED_RUN}) e JOIN run_model_tokens t ON t.execution_id = e.execution_id`;
    const hour = 'CAST(e.ts / 3600000 AS INTEGER)';
    const rows = await this.db.query(
      `SELECT COALESCE(e.workflow_id, '') AS workflow_id, MAX(e.workflow_name) AS workflow_name, t.model AS model, ${hour} AS hour,
          SUM(t.input_tokens) AS input_tokens, SUM(t.output_tokens) AS output_tokens, SUM(t.calls) AS calls,
          MAX(t.estimated) AS estimated, SUM(t.searches) AS searches, COUNT(t.searches) AS with_searches, COUNT(*) AS n
       FROM ${counted}
       GROUP BY COALESCE(e.workflow_id, ''), t.model, ${hour}`,
      w.params
    );
    const runs = new Map(
      (
        await this.db.query(`SELECT COALESCE(e.workflow_id, '') AS workflow_id, COUNT(DISTINCT e.execution_id) AS runs FROM ${counted} GROUP BY COALESCE(e.workflow_id, '')`, w.params)
      ).map((r) => [String(r.workflow_id), Number(r.runs)])
    );
    return rows.map((r) => {
      const row = { ...modelTokensRow(r), workflow_id: String(r.workflow_id), workflow_name: strOrNull(r.workflow_name), runs: runs.get(String(r.workflow_id)) ?? 0, at: Number(r.hour) * 3_600_000 };
      // some runs' searches are known and some are not: the total is not known
      if (Number(r.with_searches) > 0 && Number(r.with_searches) < Number(r.n)) {
        row.searches = null;
      }
      return row;
    });
  }

  get dialect(): 'sqlite' | 'postgres' {
    return this.db.dialect;
  }

  async modelRuns(range: { from?: number; to?: number; workflow?: string[] }): Promise<ModelRunRow[]> {
    const w = buildWhere({ from: range.from, to: range.to, workflow: range.workflow });
    const rows = await this.db.query(
      `SELECT t.*, e.ts AS ts, e.status AS status, e.duration_ms AS duration_ms, e.wait_ms AS wait_ms, e.error_message AS error_message, e.workflow_id AS workflow_id
       FROM (SELECT * FROM executions ${w.sql ? w.sql + ' AND' : 'WHERE'} ${COUNTED_RUN} AND status NOT IN ('running', 'waiting')) e
       JOIN run_model_tokens t ON t.execution_id = e.execution_id
       ORDER BY e.ts DESC LIMIT 50000`,
      w.params
    );
    return rows.map((r) => ({
      ...modelTokensRow(r),
      execution_id: String(r.execution_id),
      ts: Number(r.ts),
      status: String(r.status),
      duration_ms: numOrNull(r.duration_ms),
      wait_ms: numOrNull(r.wait_ms),
      error_message: strOrNull(r.error_message),
      workflow_id: strOrNull(r.workflow_id),
    }));
  }

  async toolNamesByRun(executionIds: string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    for (let i = 0; i < executionIds.length; i += 500) {
      const chunk = executionIds.slice(i, i + 500);
      const rows = await this.db.query(`SELECT * FROM agent_tool_runs WHERE execution_id IN (${chunk.map(() => '?').join(', ')})`, chunk);
      for (const r of rows) {
        const run = agentRunRow(r);
        out.set(run.execution_id, [...(out.get(run.execution_id) ?? []), ...(run.calls ?? []).map((c) => c.tool_name)]);
      }
    }
    return out;
  }

  /** Finished runs with tokens (or not read yet) whose tokens per model were never read from their execution data. */
  async needingModelTokens(limit: number): Promise<ExecutionRow[]> {
    const rows = await this.db.query(
      `SELECT * FROM executions
       WHERE execution_id IS NOT NULL AND status NOT IN ('running', 'waiting', 'unknown') AND model_tokens_at IS NULL
         AND ((token_count IS NOT NULL AND token_count > 0) OR data_read_at IS NULL)
       ORDER BY ts DESC, id DESC LIMIT ?`,
      [limit]
    );
    return rows.map(toRow);
  }

  /** Records that the run's data was read: its waiting time (null when n8n no longer has the data). */
  async saveExecutionData(executionId: string, waitMs: number | null): Promise<void> {
    await this.db.query('UPDATE executions SET wait_ms = COALESCE(?, wait_ms), data_read_at = ?, updated_at = ? WHERE execution_id = ?', [
      waitMs,
      Date.now(),
      Date.now(),
      executionId,
    ]);
  }

  /** Per-day, per-workflow totals of counted runs (see COUNTED_RUN), straight from the detailed rows. */
  private dailyFromDetail(where: string): string {
    return `SELECT ts / ${DAY_MS} AS day, COALESCE(workflow_id, '') AS workflow_id, MAX(workflow_name) AS workflow_name,
        COUNT(*) AS runs,
        COALESCE(SUM(CASE WHEN ${FAILED} THEN 1 ELSE 0 END), 0) AS failures,
        COALESCE(SUM(CASE WHEN ${EMPTY_RESULT_COND} THEN 1 ELSE 0 END), 0) AS empty_results,
        COUNT(duration_ms) AS duration_runs,
        COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
        COALESCE(SUM(CASE WHEN duration_ms IS NULL OR wait_ms IS NULL THEN 0 WHEN wait_ms > duration_ms THEN duration_ms ELSE wait_ms END), 0) AS total_wait_ms,
        COALESCE(SUM(token_count), 0) AS tokens,
        ${TOKENS_ESTIMATED} AS tokens_estimated
      FROM executions WHERE ${COUNTED_RUN} AND ${where}
      GROUP BY 1, 2`;
  }

  /** Saves the daily totals of whole UTC days [fromDay, toDay] from the detailed rows. */
  async rollupDays(fromDay: number, toDay: number): Promise<void> {
    if (toDay < fromDay) {
      return;
    }
    await this.db.query(
      `INSERT INTO daily_workflow_totals
         (day, workflow_id, workflow_name, runs, failures, empty_results, duration_runs, total_duration_ms, total_wait_ms, tokens, tokens_estimated, updated_at)
       SELECT d.*, ? FROM (${this.dailyFromDetail('ts >= ? AND ts < ?')}) d
       WHERE 1 = 1
       ON CONFLICT (day, workflow_id) DO UPDATE SET
         workflow_name = excluded.workflow_name, runs = excluded.runs, failures = excluded.failures, empty_results = excluded.empty_results,
         duration_runs = excluded.duration_runs, total_duration_ms = excluded.total_duration_ms, total_wait_ms = excluded.total_wait_ms,
         tokens = excluded.tokens, tokens_estimated = excluded.tokens_estimated, updated_at = excluded.updated_at`,
      [Date.now(), fromDay * DAY_MS, (toDay + 1) * DAY_MS]
    );
  }

  /**
   * Daily totals per workflow: from the saved daily totals for days whose detailed rows were pruned, and from the
   * detailed rows for later days. Counts runs like n8n Insights.
   */
  async daily(range: { from?: number; to?: number; workflow?: string[] }): Promise<DailyTotal[]> {
    const fromDay = range.from !== undefined ? Math.floor(range.from / DAY_MS) : null;
    const toDay = range.to !== undefined ? Math.floor(range.to / DAY_MS) : null;
    const wf = range.workflow?.length ? range.workflow : null;
    const wfSql = (idCol: string) => (wf ? ` AND (${idCol} IN (${wf.map(() => '?').join(', ')}) OR workflow_name IN (${wf.map(() => '?').join(', ')}))` : '');
    const wfParams = wf ? [...wf, ...wf] : [];

    const [last] = await this.db.query<{ day: unknown }>('SELECT MAX(day) AS day FROM daily_workflow_totals');
    const lastSaved = last?.day === null || last?.day === undefined ? null : Number(last.day);
    const saved = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM daily_workflow_totals WHERE 1 = 1${fromDay !== null ? ' AND day >= ?' : ''}${toDay !== null ? ' AND day <= ?' : ''}${wfSql('workflow_id')}`,
      [...(fromDay !== null ? [fromDay] : []), ...(toDay !== null ? [toDay] : []), ...wfParams]
    );
    const liveFrom = Math.max(lastSaved !== null ? (lastSaved + 1) * DAY_MS : -Infinity, fromDay !== null ? fromDay * DAY_MS : -Infinity);
    const clauses = ['1 = 1'];
    const params: unknown[] = [];
    if (Number.isFinite(liveFrom)) {
      clauses.push('ts >= ?');
      params.push(liveFrom);
    }
    if (toDay !== null) {
      clauses.push('ts < ?');
      params.push((toDay + 1) * DAY_MS);
    }
    const live = await this.db.query<Record<string, unknown>>(this.dailyFromDetail(clauses.join(' AND ') + wfSql('workflow_id')), [...params, ...wfParams]);

    const toTotal = (r: Record<string, unknown>, source: DailyTotal['source']): DailyTotal => {
      const durationRuns = Number(r.duration_runs);
      const total = Number(r.total_duration_ms);
      const wait = Number(r.total_wait_ms);
      return {
        day: new Date(Number(r.day) * DAY_MS).toISOString().slice(0, 10),
        workflow_id: r.workflow_id ? String(r.workflow_id) : null,
        workflow_name: (r.workflow_name as string) ?? null,
        runs: Number(r.runs),
        failures: Number(r.failures),
        empty_results: Number(r.empty_results),
        duration_runs: durationRuns,
        total_duration_ms: total,
        total_wait_ms: wait,
        avg_duration_ms: durationRuns ? Math.round(total / durationRuns) : null,
        avg_active_duration_ms: durationRuns ? Math.round((total - wait) / durationRuns) : null,
        tokens: Number(r.tokens),
        tokens_estimated: Number(r.tokens_estimated) === 1,
        source,
      };
    };
    return [...saved.map((r) => toTotal(r, 'daily')), ...live.map((r) => toTotal(r, 'detail'))].sort(
      (a, b) => a.day.localeCompare(b.day) || (a.workflow_name ?? a.workflow_id ?? '').localeCompare(b.workflow_name ?? b.workflow_id ?? '')
    );
  }

  /** Records whether the run's saved token_count (still this value) comes from n8n's estimates. */
  async saveTokenCountEstimated(executionId: string, tokenCount: number, estimated: boolean): Promise<void> {
    await this.db.query('UPDATE executions SET token_count_estimated = ?, updated_at = ? WHERE execution_id = ? AND token_count = ?', [
      estimated ? 1 : 0,
      Date.now(),
      executionId,
      tokenCount,
    ]);
  }

  async stats(range: { from?: number; to?: number; workflow?: string[]; all_runs?: boolean }): Promise<Stats> {
    const all = buildWhere(range);
    const allAnd = (cond: string) => (all.sql ? `${all.sql} AND ${cond}` : `WHERE ${cond}`);
    // everything below counts runs like n8n Insights, unless all_runs is set
    const w = range.all_runs ? all : { sql: allAnd(COUNTED_RUN), params: all.params };
    const and = (cond: string) => (w.sql ? `${w.sql} AND ${cond}` : `WHERE ${cond}`);
    const notCounted = range.all_runs
      ? []
      : await this.db.query<Record<string, unknown>>(
          `SELECT mode, COUNT(*) AS count FROM executions ${allAnd(`mode IN (${NOT_COUNTED_MODES.map(() => '?').join(', ')})`)} GROUP BY mode`,
          [...all.params, ...NOT_COUNTED_MODES]
        );
    const notCountedOf = (mode: string) => Number(notCounted.find((r) => r.mode === mode)?.count ?? 0);

    const [totals] = await this.db.query<Record<string, unknown>>(
      `SELECT COUNT(*) AS total, COALESCE(SUM(token_count), 0) AS total_tokens, AVG(duration_ms) AS avg_duration_ms,
              ${TOKENS_ESTIMATED} AS total_tokens_estimated, COUNT(token_count) AS token_count_runs,
              COALESCE(SUM(CASE WHEN ${EMPTY_RESULT_COND} THEN 1 ELSE 0 END), 0) AS empty_result_count,
              AVG(${ACTIVE_DURATION}) AS avg_active_duration_ms,
              COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL AND wait_ms IS NULL THEN 1 ELSE 0 END), 0) AS wait_unknown_runs,
              COALESCE(SUM(CASE WHEN wait_ms > 0 THEN 1 ELSE 0 END), 0) AS waiting_runs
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
              AVG(duration_ms) AS avg_duration_ms, AVG(${ACTIVE_DURATION}) AS avg_active_duration_ms,
              COALESCE(SUM(token_count), 0) AS total_tokens, ${TOKENS_ESTIMATED} AS total_tokens_estimated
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
    const states = new Map<string, ErrorGroupState>();
    const sigs = [...new Set(errorGroups.map((r) => String(r.error_signature)))];
    if (sigs.length) {
      for (const r of await this.db.query<Record<string, unknown>>(`SELECT * FROM error_group_state WHERE error_signature IN (${sigs.map(() => '?').join(', ')})`, sigs)) {
        states.set(groupKey(r.error_signature, r.failed_node), toGroupState(r));
      }
    }

    return {
      total: Number(totals?.total ?? 0),
      empty_result_count: Number(totals?.empty_result_count ?? 0),
      total_tokens: Number(totals?.total_tokens ?? 0),
      total_tokens_estimated: Number(totals?.total_tokens_estimated ?? 0) === 1,
      token_count_runs: Number(totals?.token_count_runs ?? 0),
      avg_duration_ms: n(totals?.avg_duration_ms) === null ? null : Math.round(Number(totals!.avg_duration_ms)),
      avg_active_duration_ms: n(totals?.avg_active_duration_ms) === null ? null : Math.round(Number(totals!.avg_active_duration_ms)),
      wait_unknown_runs: Number(totals?.wait_unknown_runs ?? 0),
      waiting_runs: Number(totals?.waiting_runs ?? 0),
      not_counted: range.all_runs ? null : { manual: notCountedOf('manual'), sub_workflow: notCountedOf('integrated') },
      by_status: byStatus.map((r) => ({ status: String(r.status), count: Number(r.count) })),
      by_outcome: byOutcome.map((r) => ({ outcome_tag: String(r.outcome_tag), count: Number(r.count) })),
      workflows: workflows.map((r) => ({
        workflow_id: (r.workflow_id as string) ?? null,
        workflow_name: (r.workflow_name as string) ?? null,
        count: Number(r.count),
        error_count: Number(r.error_count),
        avg_duration_ms: r.avg_duration_ms === null ? null : Math.round(Number(r.avg_duration_ms)),
        avg_active_duration_ms: r.avg_active_duration_ms === null || r.avg_active_duration_ms === undefined ? null : Math.round(Number(r.avg_active_duration_ms)),
        total_tokens: Number(r.total_tokens),
        total_tokens_estimated: Number(r.total_tokens_estimated) === 1,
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
        state: states.get(groupKey(r.error_signature, r.node))?.status ?? 'open',
        fixed_at: states.get(groupKey(r.error_signature, r.node))?.fixed_at ?? null,
      })),
    };
  }

  /**
   * Burst and blast radius per error group: the most failures within any 60 seconds, and the distinct items the
   * messages name. Items come from the stored error_message, so this also covers rows recorded before it existed.
   */
  private async errorGroupDetails(signatures: string[], and: (cond: string) => string, whereParams: unknown[]): Promise<Map<string, GroupDetails>> {
    const out = new Map<string, GroupDetails>();
    if (!signatures.length) {
      return out;
    }
    const w = and(`error_signature IN (${signatures.map(() => '?').join(', ')})`);
    const params = [...whereParams, ...signatures];
    // Rolling 60-second window, not clock minutes: for each failure, the failures of its group from then until
    // 59 999 ms later. A burst that straddles a minute boundary is counted whole. RANGE with a numeric offset works
    // on SQLite (3.28+) and Postgres (11+).
    const peaks = await this.db.query<Record<string, unknown>>(
      `SELECT error_signature, node, MAX(c) AS peak FROM (
         SELECT error_signature, COALESCE(failed_node, '') AS node,
                COUNT(*) OVER (PARTITION BY error_signature, COALESCE(failed_node, '') ORDER BY ts RANGE BETWEEN CURRENT ROW AND ${PEAK_WINDOW_MS - 1} FOLLOWING) AS c
         FROM executions ${w}
       ) rolling GROUP BY error_signature, node`,
      params
    );
    // One row per distinct correlation id and message: 10 000 identical failures are a single row here.
    const messages = await this.db.query<Record<string, unknown>>(
      `SELECT error_signature, COALESCE(failed_node, '') AS node, correlation_id, error_message, COUNT(*) AS c FROM executions ${w}
       GROUP BY error_signature, COALESCE(failed_node, ''), correlation_id, error_message ORDER BY c DESC LIMIT ${MAX_ITEM_SCAN + 1}`,
      params
    );
    const sampled = messages.length > MAX_ITEM_SCAN;
    type Kind = GroupDetails['top_items'][number]['kind'];
    const groups = new Map<string, { counts: Map<string, { item: string; kind: Kind; count: number }>; unidentified: number }>();
    for (const m of messages.slice(0, MAX_ITEM_SCAN)) {
      const key = groupKey(m.error_signature, m.node);
      let g = groups.get(key);
      if (!g) {
        g = { counts: new Map(), unidentified: 0 };
        groups.set(key, g);
      }
      // The run's correlation id when it has one, else the identifier its error message names.
      const cid = typeof m.correlation_id === 'string' && m.correlation_id ? m.correlation_id : null;
      const item = cid ?? errorItem(m.error_message as string | null);
      const kind: Kind = cid ? 'correlation' : 'message';
      const c = Number(m.c);
      if (item === null) {
        g.unidentified += c;
      } else {
        const k = `${kind}\u0000${item}`;
        const entry = g.counts.get(k) ?? { item, kind, count: 0 };
        entry.count += c;
        g.counts.set(k, entry);
      }
    }
    const peakByKey = new Map(peaks.map((p) => [groupKey(p.error_signature, p.node), Number(p.peak)]));
    for (const key of new Set([...peakByKey.keys(), ...groups.keys()])) {
      const g = groups.get(key);
      const ranked = [...(g?.counts.values() ?? [])].sort((a, b) => b.count - a.count || a.item.localeCompare(b.item) || a.kind.localeCompare(b.kind));
      out.set(key, {
        peak_per_minute: peakByKey.get(key) ?? 0,
        distinct_items: ranked.length ? ranked.length : null,
        top_items: ranked.slice(0, 5).map(({ item, count, kind }) => ({ item, count, kind })),
        unidentified_count: g?.unidentified ?? 0,
        items_sampled: sampled,
      });
    }
    return out;
  }

  /**
   * Deletes detailed rows older than the cutoff, rounded down to the start of its UTC day so a day is either kept
   * whole or rolled up whole. Before that, the days about to go are saved as daily totals per workflow. Daily totals
   * older than dailyKeepFromTs are deleted.
   */
  async prune(olderThanTs: number, dailyKeepFromTs?: number): Promise<number> {
    const cutoffDay = Math.floor(olderThanTs / DAY_MS);
    const [oldest] = await this.db.query<{ ts: unknown }>('SELECT MIN(ts) AS ts FROM executions WHERE ts < ?', [cutoffDay * DAY_MS]);
    if (oldest?.ts !== null && oldest?.ts !== undefined) {
      // Reviewed runs stay after their day is pruned: days already saved are not rolled up again from what is left.
      const [saved] = await this.db.query<{ day: unknown }>('SELECT MAX(day) AS day FROM daily_workflow_totals');
      const after = saved?.day === null || saved?.day === undefined ? -Infinity : Number(saved.day) + 1;
      await this.rollupDays(Math.max(Math.floor(Number(oldest.ts) / DAY_MS), after), cutoffDay - 1);
    }
    if (dailyKeepFromTs !== undefined) {
      await this.db.query('DELETE FROM daily_workflow_totals WHERE day < ?', [Math.floor(dailyKeepFromTs / DAY_MS)]);
    }
    // Reviewed runs are kept until their reviews are deleted.
    const rows = await this.db.query('DELETE FROM executions WHERE ts < ? AND review_state IS NULL RETURNING id', [cutoffDay * DAY_MS]);
    olderThanTs = cutoffDay * DAY_MS;
    // Same retention for captured webhook requests: by age, and when their summary row is gone.
    await this.db.query(
      `DELETE FROM webhook_payloads WHERE (ts < ? AND NOT EXISTS (
           SELECT 1 FROM executions e WHERE e.execution_id = webhook_payloads.execution_id AND e.review_state IS NOT NULL))
         OR NOT EXISTS (SELECT 1 FROM executions e WHERE e.execution_id = webhook_payloads.execution_id)
       RETURNING execution_id`,
      [olderThanTs]
    );
    await this.db.query(
      `DELETE FROM trace_nodes WHERE NOT EXISTS (SELECT 1 FROM executions e WHERE e.execution_id = trace_nodes.execution_id)
         AND (started_at IS NULL OR started_at < ?)`,
      [olderThanTs]
    );
    // replays and comparisons follow the same retention, by when they were made
    await this.db.query('DELETE FROM run_model_tokens WHERE NOT EXISTS (SELECT 1 FROM executions e WHERE e.execution_id = run_model_tokens.execution_id)');
    await this.db.query('DELETE FROM agent_tool_runs WHERE NOT EXISTS (SELECT 1 FROM executions e WHERE e.execution_id = agent_tool_runs.execution_id)');
    await this.db.query('DELETE FROM replays WHERE created_at < ?', [olderThanTs]);
    await this.db.query("DELETE FROM comparisons WHERE created_at < ? AND status <> 'running'", [olderThanTs]);
    await this.db.query('DELETE FROM comparison_ratings WHERE NOT EXISTS (SELECT 1 FROM comparisons c WHERE c.id = comparison_ratings.comparison_id)');
    return rows.length;
  }

  async saveTraceNodes(nodes: TraceNode[]): Promise<void> {
    const cols = [
      'execution_id', 'span_id', 'trace_id', 'node_name', 'node_type', 'parent_node', 'status', 'items_in', 'items_out', 'operation',
      'provider', 'model', 'input_tokens', 'output_tokens', 'usage_reported', 'error_type', 'error_message', 'termination_reason',
      'started_at', 'duration_ms',
    ] as const;
    const update = cols.filter((c) => c !== 'execution_id' && c !== 'span_id').map((c) => `${c} = excluded.${c}`).join(', ');
    for (const node of nodes) {
      const v = { ...node, usage_reported: node.usage_reported === null ? null : node.usage_reported ? 1 : 0 };
      await this.db.query(
        `INSERT INTO trace_nodes (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
         ON CONFLICT (execution_id, span_id) DO UPDATE SET ${update}`,
        cols.map((c) => v[c])
      );
    }
  }

  async traceNodes(executionId: string): Promise<TraceNode[]> {
    const rows = await this.db.query('SELECT * FROM trace_nodes WHERE execution_id = ? ORDER BY started_at, span_id', [executionId]);
    return rows.map(toTraceNode);
  }

  async traceOnlyWorkflowIds(): Promise<string[]> {
    const rows = await this.db.query<{ workflow_id: string }>(
      `SELECT workflow_id FROM executions WHERE ${TRACE_ONLY} AND workflow_id IS NOT NULL GROUP BY workflow_id ORDER BY MAX(ts) DESC`
    );
    return rows.map((r) => String(r.workflow_id));
  }

  async deleteTraceOnlyRuns(workflowIds: string[], opts: { errorMode?: boolean } = {}): Promise<string[]> {
    const deleted: string[] = [];
    const remove = async (where: string, params: unknown[]) => {
      const rows = await this.db.query<{ execution_id: string }>(
        `DELETE FROM executions WHERE ${TRACE_ONLY} AND review_state IS NULL AND (${where}) RETURNING execution_id`,
        params
      );
      deleted.push(...rows.map((r) => String(r.execution_id)));
    };
    for (let i = 0; i < workflowIds.length; i += 500) {
      const chunk = workflowIds.slice(i, i + 500);
      await remove(`workflow_id IN (${chunk.map(() => '?').join(', ')})`, chunk);
    }
    if (opts.errorMode) {
      await remove("mode = 'error'", []);
    }
    for (let i = 0; i < deleted.length; i += 500) {
      const chunk = deleted.slice(i, i + 500);
      const list = chunk.map(() => '?').join(', ');
      await this.db.query(`DELETE FROM trace_nodes WHERE execution_id IN (${list})`, chunk);
      await this.db.query(`DELETE FROM webhook_payloads WHERE execution_id IN (${list})`, chunk);
    }
    return deleted;
  }

  /**
   * Saves (creates or replaces) the review of one AI answer; the run must be stored. Returns null when it is not.
   * The prompt, answer, corrected answer and note are masked first (emails, phone numbers, card numbers,
   * secrets and MASK_FIELDS values): the original text is never stored.
   */
  async saveReview(input: ReviewInput): Promise<Review | null> {
    const mask = (s: string | null) => maskText(s, this.maskFields);
    const r = { ...input, prompt: mask(input.prompt), answer: mask(input.answer), corrected_answer: mask(input.corrected_answer), note: mask(input.note) };
    const run = await this.getByExecutionId(r.execution_id);
    if (!run) {
      return null;
    }
    const now = Date.now();
    await this.db.query(
      `INSERT INTO reviews (execution_id, node_name, run_index, verdict, corrected_answer, note, prompt, answer, model, workflow_id, workflow_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (execution_id, node_name, run_index) DO UPDATE SET
         verdict = excluded.verdict, corrected_answer = excluded.corrected_answer, note = excluded.note,
         prompt = COALESCE(reviews.prompt, excluded.prompt), answer = COALESCE(reviews.answer, excluded.answer),
         model = COALESCE(reviews.model, excluded.model), workflow_id = excluded.workflow_id,
         workflow_name = excluded.workflow_name, updated_at = excluded.updated_at`,
      [r.execution_id, r.node_name, r.run_index, r.verdict, r.corrected_answer, r.note, r.prompt, r.answer, r.model, run.workflow_id, run.workflow_name, now, now]
    );
    await this.refreshReviewState(r.execution_id);
    return (await this.reviews(r.execution_id)).find((x) => x.node_name === r.node_name && x.run_index === r.run_index) ?? null;
  }

  async reviews(executionId: string): Promise<Review[]> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM reviews WHERE execution_id = ? ORDER BY node_name, run_index', [executionId]);
    return rows.map((r) => ({
      execution_id: String(r.execution_id),
      node_name: String(r.node_name),
      run_index: Number(r.run_index),
      verdict: (r.verdict as Review['verdict']) ?? null,
      corrected_answer: (r.corrected_answer as string) ?? null,
      note: (r.note as string) ?? null,
      prompt: (r.prompt as string) ?? null,
      answer: (r.answer as string) ?? null,
      model: (r.model as string) ?? null,
      workflow_id: (r.workflow_id as string) ?? null,
      workflow_name: (r.workflow_name as string) ?? null,
      created_at: Number(r.created_at),
      updated_at: Number(r.updated_at),
    }));
  }

  async saveReplay(input: ReplayInput): Promise<Replay> {
    const mask = (s: string | null) => maskText(s, this.maskFields);
    const r: Replay = {
      ...input,
      id: randomUUID(),
      comparison_id: input.comparison_id ?? null,
      variant_index: input.variant_index ?? null,
      tool_mode: input.tool_mode ?? null,
      agent: input.agent ?? null,
      created_at: Date.now(),
      system_prompt: mask(input.system_prompt),
      user_prompt: mask(input.user_prompt),
      answer: mask(input.answer),
      original_answer: mask(input.original_answer),
      error: mask(input.error),
    };
    await this.db.query(
      `INSERT INTO replays (id, execution_id, node_name, run_index, workflow_id, workflow_name, source, provider, model, answer_model, system_prompt,
         user_prompt, edited, answer, error, input_tokens, output_tokens, duration_ms, original_model, original_answer, original_tools, created_at,
         comparison_id, variant_index, tool_mode, agent_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [r.id, r.execution_id, r.node_name, r.run_index, r.workflow_id, r.workflow_name, r.source, r.provider, r.model, r.answer_model, r.system_prompt,
        r.user_prompt, r.edited ? 1 : 0, r.answer, r.error, r.input_tokens, r.output_tokens, r.duration_ms, r.original_model, r.original_answer,
        JSON.stringify(r.original_tools), r.created_at, r.comparison_id, r.variant_index, r.tool_mode, r.agent ? JSON.stringify(r.agent) : null]
    );
    return r;
  }

  async allReviews(opts: { limit?: number; verdict?: 'good' | 'bad' } = {}): Promise<Review[]> {
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
    const rows = opts.verdict
      ? await this.db.query<{ execution_id: string }>('SELECT DISTINCT execution_id FROM reviews WHERE verdict = ?', [opts.verdict])
      : await this.db.query<{ execution_id: string }>('SELECT DISTINCT execution_id FROM reviews');
    const all: Review[] = [];
    for (const r of rows) {
      all.push(...(await this.reviews(String(r.execution_id))));
    }
    return all
      .filter((r) => !opts.verdict || r.verdict === opts.verdict)
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, limit);
  }

  async saveComparison(c: Pick<Comparison, 'name' | 'cases' | 'variants' | 'calls_planned'>): Promise<Comparison> {
    const variants = c.variants.map((v) => ({ ...v, system_prompt: maskText(v.system_prompt, this.maskFields) }));
    const saved: Comparison = {
      ...c,
      variants,
      id: randomUUID(),
      status: 'running',
      calls_done: 0,
      created_at: Date.now(),
      finished_at: null,
      judge_status: null,
      judge_provider: null,
      judge_model: null,
      judge_planned: 0,
      judge_done: 0,
    };
    await this.db.query(
      'INSERT INTO comparisons (id, name, status, cases_json, variants_json, calls_planned, calls_done, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [saved.id, saved.name, saved.status, JSON.stringify(saved.cases), JSON.stringify(variants), saved.calls_planned, 0, saved.created_at, null]
    );
    return saved;
  }

  async comparisonProgress(id: string, update: { calls_done: number; status?: Comparison['status'] }): Promise<void> {
    if (update.status && update.status !== 'running') {
      await this.db.query('UPDATE comparisons SET calls_done = ?, status = ?, finished_at = ? WHERE id = ?', [update.calls_done, update.status, Date.now(), id]);
    } else {
      await this.db.query('UPDATE comparisons SET calls_done = ? WHERE id = ?', [update.calls_done, id]);
    }
  }

  async comparisons(limit = 100): Promise<Comparison[]> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM comparisons ORDER BY created_at DESC LIMIT ?', [Math.min(Math.max(limit, 1), 500)]);
    return rows.map(comparisonRow);
  }

  async comparison(id: string): Promise<Comparison | null> {
    const [row] = await this.db.query<Record<string, unknown>>('SELECT * FROM comparisons WHERE id = ?', [id]);
    return row ? comparisonRow(row) : null;
  }

  async comparisonReplays(id: string): Promise<Replay[]> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM replays WHERE comparison_id = ? ORDER BY variant_index, created_at', [id]);
    return rows.map(replayRow);
  }

  async deleteComparison(id: string): Promise<boolean> {
    const rows = await this.db.query('DELETE FROM comparisons WHERE id = ? RETURNING id', [id]);
    await this.db.query('DELETE FROM replays WHERE comparison_id = ?', [id]);
    await this.db.query('DELETE FROM comparison_ratings WHERE comparison_id = ?', [id]);
    return rows.length > 0;
  }

  async ratings(comparisonId: string): Promise<Rating[]> {
    const rows = await this.db.query<Record<string, unknown>>('SELECT * FROM comparison_ratings WHERE comparison_id = ?', [comparisonId]);
    return rows.map((r) => ({
      comparison_id: String(r.comparison_id),
      target: String(r.target),
      rater: r.rater === 'ai' ? 'ai' : 'me',
      rating: String(r.rating),
      reason: strOrNull(r.reason),
      judge_provider: strOrNull(r.judge_provider),
      judge_model: strOrNull(r.judge_model),
      input_tokens: numOrNull(r.input_tokens),
      output_tokens: numOrNull(r.output_tokens),
      duration_ms: numOrNull(r.duration_ms),
      created_at: Number(r.created_at),
    }));
  }

  async saveRating(r: Omit<Rating, 'created_at'>): Promise<void> {
    await this.db.query(
      `INSERT INTO comparison_ratings (comparison_id, target, rater, rating, reason, judge_provider, judge_model, input_tokens, output_tokens, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (comparison_id, target, rater) DO UPDATE SET rating = excluded.rating, reason = excluded.reason,
         judge_provider = excluded.judge_provider, judge_model = excluded.judge_model, input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens, duration_ms = excluded.duration_ms, created_at = excluded.created_at`,
      [r.comparison_id, r.target, r.rater, r.rating, maskText(r.reason, this.maskFields), r.judge_provider, r.judge_model, r.input_tokens, r.output_tokens, r.duration_ms, Date.now()]
    );
  }

  async deleteRating(comparisonId: string, target: string, rater: Rating['rater']): Promise<void> {
    await this.db.query('DELETE FROM comparison_ratings WHERE comparison_id = ? AND target = ? AND rater = ?', [comparisonId, target, rater]);
  }

  async judgeProgress(id: string, u: { status: 'running' | 'done' | 'interrupted'; done: number; planned?: number; provider?: string; model?: string }): Promise<void> {
    if (u.planned !== undefined) {
      await this.db.query('UPDATE comparisons SET judge_status = ?, judge_done = ?, judge_planned = ?, judge_provider = ?, judge_model = ? WHERE id = ?', [
        u.status,
        u.done,
        u.planned,
        u.provider ?? null,
        u.model ?? null,
        id,
      ]);
    } else {
      await this.db.query('UPDATE comparisons SET judge_status = ?, judge_done = ? WHERE id = ?', [u.status, u.done, id]);
    }
  }

  async replays(executionId: string, node?: { node_name: string; run_index: number }): Promise<Replay[]> {
    const rows = node
      ? await this.db.query<Record<string, unknown>>(
          'SELECT * FROM replays WHERE execution_id = ? AND node_name = ? AND run_index = ? ORDER BY created_at DESC LIMIT 200',
          [executionId, node.node_name, node.run_index]
        )
      : await this.db.query<Record<string, unknown>>('SELECT * FROM replays WHERE execution_id = ? ORDER BY created_at DESC LIMIT 200', [executionId]);
    return rows.map(replayRow);
  }

  /** Deletes one review, or every review of the run when no node is given. Returns how many were deleted. */
  async deleteReviews(executionId: string, node?: { node_name: string; run_index: number }): Promise<number> {
    const rows = node
      ? await this.db.query('DELETE FROM reviews WHERE execution_id = ? AND node_name = ? AND run_index = ? RETURNING execution_id', [
          executionId,
          node.node_name,
          node.run_index,
        ])
      : await this.db.query('DELETE FROM reviews WHERE execution_id = ? RETURNING execution_id', [executionId]);
    await this.refreshReviewState(executionId);
    return rows.length;
  }

  private async refreshReviewState(executionId: string): Promise<void> {
    const verdicts = (await this.db.query<{ verdict: string | null }>('SELECT verdict FROM reviews WHERE execution_id = ?', [executionId])).map((r) => r.verdict);
    const marked = new Set(verdicts.filter((v): v is ReviewVerdict => v === 'good' || v === 'bad'));
    const state: ReviewState | null = !verdicts.length ? null : marked.size === 2 ? 'mixed' : marked.size === 1 ? [...marked][0]! : 'noted';
    await this.db.query('UPDATE executions SET review_state = ?, updated_at = ? WHERE execution_id = ?', [state, Date.now(), executionId]);
  }

  async savePayload(p: WebhookPayload): Promise<void> {
    const j = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
    await this.db.query(
      `INSERT INTO webhook_payloads
         (execution_id, workflow_id, node_name, node_type, method, webhook_url, headers_json, query_json, params_json, body_json, binary_json, truncated, correlation_id, ts, captured_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (execution_id) DO UPDATE SET
         workflow_id = excluded.workflow_id, node_name = excluded.node_name, node_type = excluded.node_type,
         method = excluded.method, webhook_url = excluded.webhook_url, headers_json = excluded.headers_json,
         query_json = excluded.query_json, params_json = excluded.params_json, body_json = excluded.body_json,
         binary_json = excluded.binary_json, truncated = excluded.truncated, correlation_id = excluded.correlation_id, ts = excluded.ts, captured_at = excluded.captured_at
       RETURNING execution_id`,
      [
        p.execution_id, p.workflow_id, p.node_name, p.node_type, p.method, p.webhook_url,
        j(p.headers), j(p.query), j(p.params), j(p.body), j(p.binary), p.truncated ? 1 : 0, p.correlation_id ?? null, p.ts, p.captured_at,
      ]
    );
    // An id read from the request only fills a gap: one sent on ingest or inherited from a retried run wins.
    const cid = p.correlation_id ?? null;
    if (cid) {
      await this.db.query(
        "UPDATE executions SET correlation_id = ?, correlation_source = 'webhook' WHERE execution_id = ? AND (correlation_source IS NULL OR correlation_source = 'webhook')",
        [cid, p.execution_id]
      );
    } else {
      await this.db.query("UPDATE executions SET correlation_id = NULL, correlation_source = NULL WHERE execution_id = ? AND correlation_source = 'webhook'", [p.execution_id]);
    }
    await this.resolveCorrelation(p.execution_id);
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
      correlation_id: (r.correlation_id as string | null) ?? null,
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
