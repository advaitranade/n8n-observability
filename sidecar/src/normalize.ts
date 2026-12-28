import { STATUSES, type ExecutionStatus, type TelemetryEvent } from './types.js';

export class ValidationError extends Error {
  statusCode = 400;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function str(v: unknown, max = 2000): string | null {
  if (v === undefined || v === null) {
    return null;
  }
  const s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null;
  if (s === null) {
    return null;
  }
  const t = s.trim();
  return t === '' ? null : t.slice(0, max);
}

function num(v: unknown): number | null {
  if (v === undefined || v === null || v === '') {
    return null;
  }
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < 0) {
    return null;
  }
  return Math.round(n);
}

/** Parses epoch seconds, epoch ms or ISO strings into epoch ms. */
export function parseTime(v: unknown): number | null {
  if (v === undefined || v === null || v === '') {
    return null;
  }
  if (typeof v === 'number' || (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()))) {
    const n = Number(v);
    if (!Number.isFinite(n)) {
      return null;
    }
    // Heuristic: values below 1e11 are seconds (1e11 s is the year 5138).
    return Math.round(n < 1e11 ? n * 1000 : n);
  }
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

const STATUS_ALIASES: Record<string, ExecutionStatus> = {
  ok: 'success',
  succeeded: 'success',
  successful: 'success',
  completed: 'success',
  done: 'success',
  failed: 'error',
  failure: 'error',
  fail: 'error',
  errored: 'error',
  cancelled: 'canceled',
  new: 'running',
};

export function normalizeStatus(v: unknown, fallback: ExecutionStatus = 'unknown'): ExecutionStatus {
  const s = str(v)?.toLowerCase();
  if (!s) {
    return fallback;
  }
  if ((STATUSES as readonly string[]).includes(s)) {
    return s as ExecutionStatus;
  }
  return STATUS_ALIASES[s] ?? 'unknown';
}

export function normalizeTag(v: unknown): string | null {
  const s = str(v, 64);
  if (!s) {
    return null;
  }
  return s
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, '_')
    .replace(/^_+|_+$/g, '') || null;
}

/**
 * Reduces an error message to a stable "signature" so that errors differing only by IDs, numbers,
 * timestamps, URLs or quoted values group together (e.g. "Item 42 not found" ~ "Item 7 not found").
 */
export function errorSignature(message: string | null | undefined): string | null {
  if (!message) {
    return null;
  }
  const firstLine = message.split(/\r?\n/)[0] ?? message;
  const sig = firstLine
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(z|[+-]\d{2}:?\d{2})?\b/gi, '<time>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(/"[^"]*"/g, '"<str>"')
    .replace(/'[^']*'/g, "'<str>'")
    // identifier-like tokens mixing letters and digits (order D-412, user_8f3a, INV2024) -> <id>
    .replace(/(?<![\w<-])(?=[\w-]*\d)(?=[\w-]*[a-z])[a-z0-9][\w-]*(?![\w>])/gi, '<id>')
    .replace(/\b\d+(\.\d+)?\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
  return sig.slice(0, 300) || null;
}

function metadataToJson(v: unknown): string | null {
  if (v === undefined || v === null || v === '') {
    return null;
  }
  let value = v;
  if (typeof v === 'string') {
    try {
      value = JSON.parse(v);
    } catch {
      value = { raw: v };
    }
  }
  const json = JSON.stringify(value);
  if (json.length > 64_000) {
    throw new ValidationError('metadata_json exceeds 64KB');
  }
  return json;
}

/**
 * Accepts the n8n Error Trigger output (either the item `{execution, workflow}` or an array of such
 * items, or the `{trigger, workflow}` variant emitted when a trigger node fails), plus optional flat
 * overrides (`workflow_id`, `execution_id`, `failed_node`, `error_message`, ...).
 */
export function normalizeErrorPayload(body: unknown, now = Date.now()): TelemetryEvent {
  const item = Array.isArray(body) ? body[0] : body;
  if (!isObj(item)) {
    throw new ValidationError('Body must be an object (or array) with Error Trigger data');
  }
  const json = isObj(item.json) ? item.json : item; // tolerate n8n item wrappers {json: {...}}
  const execution = isObj(json.execution) ? json.execution : {};
  const trigger = isObj(json.trigger) ? json.trigger : {};
  const workflow = isObj(json.workflow) ? json.workflow : {};
  const err = isObj(execution.error) ? execution.error : isObj(trigger.error) ? trigger.error : {};
  const errNode = isObj(err.node) ? err.node : {};

  const error_message =
    str(json.error_message, 4000) ??
    str(err.message, 4000) ??
    str(err.description, 4000) ??
    (Object.keys(err).length ? 'Unknown error' : null);

  const workflow_id = str(json.workflow_id, 128) ?? str(workflow.id, 128);
  const workflow_name = str(json.workflow_name, 512) ?? str(workflow.name, 512);
  if (!workflow_id && !workflow_name) {
    throw new ValidationError('Missing workflow.id / workflow_id');
  }

  const started_at = parseTime(json.started_at);
  const finished_at = parseTime(json.finished_at) ?? now;

  return {
    source: 'error',
    execution_id: str(json.execution_id, 128) ?? str(execution.id, 128),
    workflow_id,
    workflow_name,
    status: 'error',
    outcome_tag: normalizeTag(json.outcome_tag) ?? 'error',
    failed_node: str(json.failed_node, 512) ?? str(execution.lastNodeExecuted, 512) ?? str(errNode.name, 512),
    error_message,
    error_stack: str(json.error_stack, 16000) ?? str(err.stack, 16000),
    error_signature: errorSignature(error_message),
    duration_ms: num(json.duration_ms) ?? (started_at ? Math.max(0, finished_at - started_at) : null),
    token_count: num(json.token_count),
    mode: str(json.mode, 64) ?? str(execution.mode, 64) ?? str(trigger.mode, 64),
    execution_url: str(json.execution_url, 2048) ?? str(execution.url, 2048),
    retry_of: str(json.retry_of, 128) ?? str(execution.retryOf, 128),
    metadata_json: metadataToJson(json.metadata_json ?? json.metadata),
    started_at,
    finished_at,
    ts: finished_at,
  };
}

export interface RunNormalizeOptions {
  highTokenThreshold: number;
}

/** Normalizes an end-of-workflow custom telemetry payload. */
export function normalizeRunPayload(body: unknown, opts: RunNormalizeOptions, now = Date.now()): TelemetryEvent {
  if (!isObj(body)) {
    throw new ValidationError('Body must be a JSON object');
  }
  const execution_id = str(body.execution_id, 128);
  if (!execution_id) {
    throw new ValidationError('execution_id is required');
  }
  const workflow_id = str(body.workflow_id, 128);
  const workflow_name = str(body.workflow_name, 512);
  if (!workflow_id && !workflow_name) {
    throw new ValidationError('workflow_id or workflow_name is required');
  }

  const error_message = str(body.error_message, 4000);
  const failed_node = str(body.failed_node, 512);
  const status = normalizeStatus(body.status, error_message || failed_node ? 'error' : 'success');
  const token_count = num(body.token_count);
  const started_at = parseTime(body.started_at);
  const finished_at = parseTime(body.finished_at) ?? now;

  let outcome_tag = normalizeTag(body.outcome_tag);
  if (!outcome_tag) {
    if (status === 'error') {
      outcome_tag = 'error';
    } else if (token_count !== null && token_count > opts.highTokenThreshold) {
      outcome_tag = 'high_tokens';
    } else {
      outcome_tag = 'ok';
    }
  }

  return {
    source: 'run',
    execution_id,
    workflow_id,
    workflow_name,
    status,
    outcome_tag,
    failed_node,
    error_message,
    error_stack: null,
    error_signature: errorSignature(error_message),
    duration_ms: num(body.duration_ms) ?? (started_at ? Math.max(0, finished_at - started_at) : null),
    token_count,
    mode: str(body.mode, 64),
    execution_url: str(body.execution_url, 2048),
    retry_of: null,
    metadata_json: metadataToJson(body.metadata_json ?? body.metadata),
    started_at,
    finished_at,
    ts: finished_at,
  };
}

/**
 * Builds an "enrich" event from n8n execution metadata (GET /api/v1/executions/:id). Returns null while
 * the execution is still running, so callers can retry later.
 */
export function normalizeN8nExecution(raw: unknown, now = Date.now()): TelemetryEvent | null {
  if (!isObj(raw) || raw.id === undefined || raw.id === null) {
    return null;
  }
  const status = normalizeStatus(raw.status, raw.finished === true ? 'success' : 'unknown');
  if (status === 'running' || status === 'waiting' || status === 'unknown') {
    return null;
  }
  const started_at = parseTime(raw.startedAt);
  const finished_at = parseTime(raw.stoppedAt);
  return {
    source: 'enrich',
    execution_id: str(raw.id, 128),
    workflow_id: str(raw.workflowId, 128),
    workflow_name: null,
    status,
    outcome_tag: status === 'error' || status === 'crashed' ? 'error' : null,
    failed_node: null,
    error_message: null,
    error_stack: null,
    error_signature: null,
    duration_ms: started_at !== null && finished_at !== null ? Math.max(0, finished_at - started_at) : null,
    token_count: null,
    mode: str(raw.mode, 64),
    execution_url: null,
    retry_of: str(raw.retryOf, 128),
    metadata_json: null,
    started_at,
    finished_at,
    ts: finished_at ?? started_at ?? now,
  };
}
