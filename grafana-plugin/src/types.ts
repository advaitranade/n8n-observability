export type ViewMode = 'executions' | 'groups';

export interface InspectorOptions {
  /** URL of the telemetry sidecar as reachable from the *browser*. Supports dashboard variables. */
  sidecarUrl: string;
  /** Optional sidecar READ_TOKEN. Note: visible to anyone who can edit the dashboard. */
  readToken: string;
  /** Optional override for "Open in n8n" links (otherwise the sidecar's N8N_PUBLIC_URL is used). */
  n8nPublicUrl: string;
  /** Initial view. */
  defaultView: ViewMode;
  /** Comma separated workflow ids/names; supports dashboard variables such as $workflow. */
  workflowFilter: string;
  /** Comma separated statuses preselected in the status filter. */
  defaultStatus: string;
  pageSize: number;
  showStats: boolean;
  /** Auto refresh interval in seconds, 0 = follow dashboard refresh only. */
  autoRefreshSeconds: number;
}

export type ExecutionStatus = 'success' | 'error' | 'running' | 'waiting' | 'canceled' | 'crashed' | 'unknown';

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
  n8n_url: string | null;
}

export interface ExecutionList {
  total: number;
  items: ExecutionRow[];
}

export interface Stats {
  total: number;
  total_tokens: number;
  avg_duration_ms: number | null;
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
  error_groups: ErrorGroup[];
}

export interface ItemsBlock {
  connection: string;
  index: number;
  items: unknown[];
  total: number;
  truncated: boolean;
}

export interface LlmInfo {
  model: string | null;
  prompt: string | null;
  response: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  estimated: boolean;
}

export interface InspectedNode {
  name: string;
  type: string | null;
  run_index: number;
  start_time: number | null;
  execution_time_ms: number | null;
  status: string;
  error: { message: string; description: string | null } | null;
  input: ItemsBlock[];
  output: ItemsBlock[];
  llm: LlmInfo | null;
}

export interface Inspection {
  execution: {
    id: string;
    workflow_id: string | null;
    workflow_name: string | null;
    status: string;
    mode: string | null;
    started_at: string | null;
    stopped_at: string | null;
    duration_ms: number | null;
    retry_of: string | null;
    last_node_executed: string | null;
    error: { message: string; node: string | null } | null;
  };
  nodes: InspectedNode[];
  llm_summary: { calls: number; prompt_tokens: number; completion_tokens: number; total_tokens: number };
  n8n_url: string | null;
}

export interface ExecutionQuery {
  from?: number;
  to?: number;
  status?: string[];
  workflow?: string[];
  outcome_tag?: string[];
  error_signature?: string;
  /** Exact failed node; null selects executions without one. */
  failed_node?: string | null;
  /** Exact affected item, from ErrorGroup.top_items[].item. */
  error_item?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

/** Redacted webhook request that started an execution, stored by the sidecar (GET /api/executions/:id/webhook). */
export interface WebhookPayload {
  execution_id: string;
  workflow_id: string | null;
  node_name: string | null;
  node_type: string | null;
  method: string | null;
  webhook_url: string | null;
  headers: unknown;
  query: unknown;
  params: unknown;
  body: unknown;
  binary: unknown;
  truncated: boolean;
  ts: number;
  captured_at: number;
}

/** One error group from GET /api/stats. Fields after last_seen are absent on older sidecars. */
export interface ErrorGroup {
  error_signature: string;
  /** Groups are per signature and failed node; null when the failures have no node. Absent on older sidecars. */
  failed_node?: string | null;
  sample_message: string | null;
  count: number;
  workflow_count: number;
  last_seen: number;
  first_seen?: number;
  /** Most failures of this group within one minute. */
  peak_per_minute?: number;
  /** Distinct items named in the messages; null when none names one. */
  distinct_items?: number | null;
  /** Up to 5 most affected items. */
  top_items?: Array<{ item: string; count: number }>;
  /** Failures whose message names no item. */
  unidentified_count?: number;
  /** Item figures are a lower bound (too many distinct messages to read them all). */
  items_sampled?: boolean;
}
