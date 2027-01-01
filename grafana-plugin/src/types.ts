export type ViewMode = 'executions' | 'groups' | 'compare' | 'cost';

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
  /** workflow: sent by the workflow; derived: set by the sidecar. Absent on older sidecars. */
  outcome_tag_source?: 'workflow' | 'derived' | null;
  failed_node: string | null;
  error_message: string | null;
  /** n8n's longer explanation of the error, when it differs from the message. Absent on older sidecars. */
  error_description?: string | null;
  /** n8n's error code (httpCode, ECONNREFUSED, ...), part of the error group. Absent on older sidecars. */
  error_code?: string | null;
  error_stack: string | null;
  error_signature: string | null;
  duration_ms: number | null;
  token_count: number | null;
  /** true when token_count is an n8n estimate, false when reported; null/absent when not known (older sidecars). */
  token_count_estimated?: boolean | null;
  /** workflow (sent), derived (counted by the sidecar), trace (n8n's trace), none (no AI usage found). Absent on older sidecars. */
  token_count_source?: 'workflow' | 'derived' | 'trace' | 'none' | null;
  /** The run's cost from the prices file (list rows only); null when it has no tokens per model. */
  cost?: CostBrief | null;
  mode: string | null;
  execution_url: string | null;
  retry_of: string | null;
  /** Business key shared by every run for the same item (order id…). Absent on older sidecars. */
  correlation_id?: string | null;
  /** ingest (sent with the event), retry (inherited from the retried run) or webhook (read from the request). */
  correlation_source?: 'ingest' | 'retry' | 'webhook' | null;
  /** Empty steps found in the successful run ([] when none); null or absent when it was not checked. */
  empty_result?: EmptyFinding[] | null;
  /** Set while the run has reviews (kept until they are deleted). Absent on older sidecars. */
  review_state?: ReviewState | null;
  metadata: unknown;
  has_error_event: boolean;
  has_run_event: boolean;
  /** Seen in n8n's OpenTelemetry trace. Absent on older sidecars. */
  has_trace_event?: boolean;
  started_at: number | null;
  finished_at: number | null;
  ts: number;
  n8n_url: string | null;
}

export interface EmptyFinding {
  node: string;
  /** ai: an AI step answered nothing; result: the workflow's final result is empty. */
  check: 'ai' | 'result';
  reason: string;
}

export interface ExecutionList {
  total: number;
  items: ExecutionRow[];
}

export interface Stats {
  total: number;
  /** Runs with an empty result. Absent on older sidecars. */
  empty_result_count?: number;
  total_tokens: number;
  /** True when any run's count in total_tokens is an n8n estimate. Absent on older sidecars. */
  total_tokens_estimated?: boolean;
  /** Runs with a token count; 0: no total to show. Absent on older sidecars. */
  token_count_runs?: number;
  /** Includes time spent waiting, as n8n Insights shows it. */
  avg_duration_ms: number | null;
  /** Without time spent waiting (Wait nodes, forms, approvals). Absent on older sidecars. */
  avg_active_duration_ms?: number | null;
  /** Runs whose waiting time is not known yet (counted as not waiting). */
  wait_unknown_runs?: number;
  waiting_runs?: number;
  /** Runs left out of the figures, like n8n Insights does. Absent on older sidecars. */
  not_counted?: { manual: number; sub_workflow: number } | null;
  by_status: Array<{ status: string; count: number }>;
  by_outcome: Array<{ outcome_tag: string; count: number }>;
  workflows: Array<{
    workflow_id: string | null;
    workflow_name: string | null;
    count: number;
    error_count: number;
    avg_duration_ms: number | null;
    avg_active_duration_ms?: number | null;
    total_tokens: number;
    total_tokens_estimated?: boolean;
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
  /** Reported reasoning tokens (part of completion_tokens). Absent on older sidecars. */
  reasoning_tokens?: number | null;
  /** True when n8n estimated the counts from the visible text. */
  tokens_estimated?: boolean;
  /** Older sidecars only send this; same as tokens_estimated. */
  estimated: boolean;
  /** An AI step whose model sub-node holds the same call's tokens: that node's name. */
  tokens_counted_on?: string | null;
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
  llm_summary: {
    calls: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /** Absent on older sidecars. */
    reasoning_tokens?: number | null;
    /** True when any part of the totals is an n8n estimate. Absent on older sidecars. */
    tokens_estimated?: boolean;
  };
  n8n_url: string | null;
}

export type ReviewVerdict = 'good' | 'bad';
export type ReviewState = ReviewVerdict | 'mixed' | 'noted';

/** A person's review of one AI answer (GET /api/executions/:id/reviews). */
export interface Review {
  execution_id: string;
  node_name: string;
  run_index: number;
  verdict: ReviewVerdict | null;
  corrected_answer: string | null;
  note: string | null;
  /** The prompt and answer as they were when the review was first saved. */
  prompt: string | null;
  answer: string | null;
  model: string | null;
  workflow_id: string | null;
  workflow_name: string | null;
  created_at: number;
  updated_at: number;
}

/** Whether replay is set up on the sidecar (GET /api/replay/status). */
export interface ReplayStatus {
  enabled: boolean;
  /** Why it is off, e.g. "Replay is off: set REPLAY_WEBHOOK_URL on the sidecar." */
  reason: string | null;
  providers: string[];
  max_output_tokens: number;
}

/** The prompt of one AI step, ready to replay (GET /api/executions/:id/replay-source). */
export interface ReplaySource {
  execution_id: string;
  node_name: string;
  run_index: number;
  workflow_id: string | null;
  workflow_name: string | null;
  /** n8n: n8n's copy of the run. masked_copy: the masked copy saved with a review (n8n no longer has the run). */
  source: 'n8n' | 'masked_copy';
  provider: string | null;
  model: string | null;
  system_prompt: string;
  user_prompt: string;
  original_answer: string | null;
  /** Tools the original step could call; a replay calls none. */
  original_tools: string[];
  notes: string[];
}

/** One replay: the step's prompt sent again to a model, with no tools. Saved prompts and answers are masked. */
export interface Replay {
  id: string;
  execution_id: string;
  node_name: string;
  run_index: number;
  workflow_id: string | null;
  workflow_name: string | null;
  source: 'n8n' | 'masked_copy';
  provider: string;
  model: string;
  answer_model: string | null;
  system_prompt: string | null;
  user_prompt: string | null;
  edited: boolean;
  answer: string | null;
  error: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  duration_ms: number | null;
  original_model: string | null;
  original_answer: string | null;
  original_tools: string[];
  comparison_id?: string | null;
  variant_index?: number | null;
  created_at: number;
  /** Only on the answer to POST /api/replay. */
  notes?: string[];
}

/** One AI step of a run (an AI answer), as picked for a comparison. */
export interface ComparisonCase {
  execution_id: string;
  node_name: string;
  run_index: number;
}

/** A model, and optionally a system prompt that replaces each answer's own (null keeps it). */
export interface ComparisonVariant {
  label?: string;
  provider: string;
  model: string;
  system_prompt: string | null;
}

/** What a comparison would do (POST /api/comparisons/plan): nothing is called to make it. */
export interface ComparisonPlan {
  calls: number;
  max_calls: number;
  within_limit: boolean;
  enabled: boolean;
  reason: string | null;
  cases: Array<
    ComparisonCase & {
      available: boolean;
      source: 'n8n' | 'masked_copy' | null;
      workflow_name: string | null;
      model: string | null;
    }
  >;
  variants: Array<Required<ComparisonVariant>>;
}

/** How the sidecar reads n8n (GET /api/polling): warnings when runs may be deleted from n8n before they are read. */
export interface PollingStatus {
  enabled: boolean;
  n8n_configured: boolean;
  interval_ms: number;
  last_poll_at: number | null;
  backlog: number;
  n8n_oldest_run_at: number | null;
  n8n_keeps_ms: number | null;
  warnings: Array<{
    code: 'deleted_before_read' | 'short_retention' | 'behind' | 'rate_limited' | 'poll_failed';
    message: string;
    at: number;
  }>;
}

/** A cost in short. cost null: no model of it has a price set. */
export interface CostBrief {
  cost: number | null;
  /** Some priced tokens are n8n estimates: shown with "~". */
  estimated: boolean;
  /** Some costs use the earliest known price (the run is older than it): shown with "~". */
  price_estimated?: boolean;
  /** Every model has a price. */
  complete: boolean;
  currency: string;
  unpriced_models: string[];
}

export interface ModelPrice {
  model: string;
  /** null: that kind of token has no price. */
  input_per_million: number | null;
  output_per_million: number | null;
  /** Price of one search (rerank models). */
  per_search?: number | null;
  /** "file": your prices file; "auto": the automatic prices (LiteLLM). */
  source?: 'file' | 'auto';
  provider?: string | null;
  /** When this automatic price was first seen. */
  since?: string | null;
  /** When the source was last updated. */
  updated_at?: string | null;
  estimated?: boolean;
}

export interface CostLine {
  model: string;
  input_tokens: number | null;
  output_tokens: number | null;
  calls: number;
  estimated: boolean;
  /** Rerank searches; null when not known. */
  searches?: number | null;
  price: ModelPrice | null;
  cost: number | null;
  price_estimated?: boolean;
}

export interface CostSummary extends CostBrief {
  lines: CostLine[];
}

export interface PriceFileState {
  path: string | null;
  loaded: boolean;
  currency: string;
  error: string | null;
  prices: ModelPrice[];
  updated_at?: string | null;
  auto?: AutoPricesState | null;
}

export interface AutoPricesState {
  enabled: boolean;
  /** Used for models not in your file (not when your file is in another currency). */
  used: boolean;
  note: string | null;
  source: string;
  license: string;
  url: string;
  fetched_at: string | null;
  checked_at: string | null;
  model_count: number;
  /** Why the last download was not used; the last good prices are kept. */
  error: string | null;
  refreshing: boolean;
}

export interface PriceRefreshResult {
  ok: boolean;
  updated: boolean;
  error: string | null;
  changed: number;
  prices: PriceFileState;
}

export interface CostReport {
  prices: PriceFileState;
  total: CostBrief;
  workflows: Array<
    CostBrief & {
      workflow_id: string | null;
      workflow_name: string | null;
      runs: number;
      input_tokens: number;
      output_tokens: number;
    }
  >;
  models: CostLine[];
}

export interface ComparisonCost {
  variants: Array<CostSummary & { label: string; model: string }>;
  judge: CostSummary;
  total: CostBrief;
}

export interface Tally {
  hits: number;
  /** Examples the score rests on. */
  n: number;
}

/** A comparison scored against your reviews (GET /api/comparisons/:id/score). */
export interface ComparisonScore {
  cases: number;
  references: { total: number; corrected: number; good: number; without: number };
  variants: Array<{
    index: number;
    label: string;
    provider: string;
    model: string;
    own_system_prompt: boolean;
    exact: Tally;
    blind: Tally;
    judge: Tally & { unclear: number; errors: number };
  }>;
  original: { blind: Tally };
  best: { exact: string | null; blind: string | null; judge: string | null };
  blind: { to_rate: number; rated: number };
  judge: {
    status: 'running' | 'done' | 'interrupted' | null;
    provider: string | null;
    model: string | null;
    planned: number;
    done: number;
  };
  few_examples: number;
}

/** Answers to rate blind: shuffled, under opaque tokens, with no model names. */
export interface BlindItems {
  items: Array<{
    case: ComparisonCase;
    workflow_name: string | null;
    prompt: string | null;
    answers: Array<{ token: string; label: string; text: string; rating: 'good' | 'bad' | null }>;
  }>;
  to_rate: number;
  rated: number;
}

export interface JudgePlan {
  calls: number;
  max_calls: number;
  within_limit: boolean;
  without_reference: number;
  enabled: boolean;
  reason: string | null;
}

export interface Comparison {
  id: string;
  name: string | null;
  status: 'running' | 'done' | 'interrupted';
  cases: ComparisonCase[];
  variants: Array<Required<ComparisonVariant>>;
  calls_planned: number;
  calls_done: number;
  created_at: number;
  finished_at: number | null;
  /** On GET /api/comparisons/:id. */
  replays?: Replay[];
}

export interface ReplayRequest {
  execution_id: string;
  node_name: string;
  run_index: number;
  provider: string;
  model: string;
  system_prompt: string;
  user_prompt: string;
}

export interface ReviewInput {
  node_name: string;
  run_index: number;
  verdict: ReviewVerdict | null;
  corrected_answer: string | null;
  note: string | null;
  /** What the drawer showed; the sidecar uses n8n's own copy when n8n still has the run. */
  prompt?: string | null;
  answer?: string | null;
  model?: string | null;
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
  /** Exact correlation id. */
  correlation_id?: string;
  /** Only runs with an empty result. */
  empty_result?: boolean;
  /** true: reviewed runs only; false: runs without a review. */
  reviewed?: boolean;
  /** Runs with an answer marked good (or bad). */
  review_verdict?: ReviewVerdict;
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
  correlation_id?: string | null;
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
  /** Distinct items (correlation id of each run, else the id its message names); null when there is none. */
  distinct_items?: number | null;
  /** Up to 5 most affected items. `kind` tells a correlation id from an id found in the message (absent on older sidecars: message). */
  top_items?: Array<{ item: string; count: number; kind?: 'correlation' | 'message' }>;
  /** Failures whose message names no item. */
  unidentified_count?: number;
  /** Item figures are a lower bound (too many distinct messages to read them all). */
  items_sampled?: boolean;
  /** open, or fixed (marked fixed; it opens again, with an alert, when it fails after that). Absent on older sidecars. */
  state?: 'open' | 'fixed';
  fixed_at?: number | null;
}
