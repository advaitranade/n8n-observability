export const STATUSES = ['success', 'error', 'running', 'waiting', 'canceled', 'crashed', 'unknown'] as const;
export type ExecutionStatus = (typeof STATUSES)[number];

export type EventSource = 'error' | 'run' | 'enrich';

/** A normalized telemetry event, ready to be upserted. */
export interface TelemetryEvent {
  source: EventSource;
  execution_id: string | null;
  workflow_id: string | null;
  workflow_name: string | null;
  status: ExecutionStatus;
  outcome_tag: string | null;
  failed_node: string | null;
  error_message: string | null;
  error_stack: string | null;
  error_signature: string | null;
  duration_ms: number | null;
  token_count: number | null;
  mode: string | null;
  execution_url: string | null;
  retry_of: string | null;
  metadata_json: string | null;
  started_at: number | null;
  finished_at: number | null;
  /** Event timestamp in epoch ms (used for time filtering). */
  ts: number;
}

/** A stored execution row as returned by the read API. */
export interface ExecutionRow {
  id: number;
  execution_id: string | null;
  workflow_id: string | null;
  workflow_name: string | null;
  status: ExecutionStatus;
  outcome_tag: string | null;
  failed_node: string | null;
  error_message: string | null;
  error_stack: string | null;
  error_signature: string | null;
  duration_ms: number | null;
  token_count: number | null;
  mode: string | null;
  execution_url: string | null;
  retry_of: string | null;
  metadata: unknown;
  has_error_event: boolean;
  has_run_event: boolean;
  started_at: number | null;
  finished_at: number | null;
  ts: number;
  created_at: number;
  updated_at: number;
}

export interface ExecutionFilters {
  from?: number;
  to?: number;
  status?: string[];
  workflow?: string[];
  outcome_tag?: string[];
  error_signature?: string;
  /** Exact failed node; null (or "") selects executions without one. */
  failed_node?: string | null;
  /** Affected item key from GET /api/stats error_groups[].top_items[].item (exact match). */
  error_item?: string;
  q?: string;
  limit: number;
  offset: number;
}

export interface Stats {
  total: number;
  by_status: Array<{ status: string; count: number }>;
  by_outcome: Array<{ outcome_tag: string; count: number }>;
  workflows: Array<{
    workflow_id: string | null;
    workflow_name: string | null;
    count: number;
    error_count: number;
    avg_duration_ms: number | null;
    total_tokens: number;
  }>;
  error_groups: Array<{
    error_signature: string;
    /** Groups are per signature and failed node; null when the failure has no node. */
    failed_node: string | null;
    sample_message: string | null;
    count: number;
    workflow_count: number;
    first_seen: number;
    last_seen: number;
    /** Most failures of this group within one clock minute. */
    peak_per_minute: number;
    /** Distinct items named in the error messages (see errorItem); null when no message names one. */
    distinct_items: number | null;
    /** Up to 5 most affected items, most failures first. */
    top_items: Array<{ item: string; count: number }>;
    /** Failures whose message names no item. */
    unidentified_count: number;
    /** True when the group had too many distinct messages to read them all; item figures are then a lower bound. */
    items_sampled: boolean;
  }>;
  total_tokens: number;
  avg_duration_ms: number | null;
}

/** Incoming webhook request that started an execution, captured for re-testing after n8n prunes it. */
export interface WebhookPayload {
  execution_id: string;
  workflow_id: string | null;
  node_name: string | null;
  node_type: string | null;
  /** HTTP method, from the webhook node's configuration (null when it cannot be determined). */
  method: string | null;
  webhook_url: string | null;
  headers: unknown;
  query: unknown;
  params: unknown;
  body: unknown;
  /** Metadata of binary uploads (file name, MIME type, size); the bytes themselves are never stored. */
  binary: unknown;
  /** True when the body was too large and only a preview was kept. */
  truncated: boolean;
  /** Execution start time (ms); used for retention, same as the summary rows. */
  ts: number;
  captured_at: number;
}
