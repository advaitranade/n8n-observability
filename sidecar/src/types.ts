export const STATUSES = ['success', 'error', 'running', 'waiting', 'canceled', 'crashed', 'unknown'] as const;
export type ExecutionStatus = (typeof STATUSES)[number];

export type EventSource = 'error' | 'run' | 'enrich' | 'trace';

/** workflow: the outcome tag was sent by the workflow; derived: the sidecar chose it (ok, error, high_tokens, empty_result). */
export type TagSource = 'workflow' | 'derived';

export type TokenCountSource = 'workflow' | 'derived' | 'trace' | 'none';

export type { EmptyFinding } from './emptyResult.js';
import type { EmptyFinding } from './emptyResult.js';
import type { AgentReplayStatus, ReplayToolCall } from './agentReplay.js';
import type { AgentToolData } from './tools.js';

/** The saved tool calls of one agent run (masked, with hashes of the original argument values). */
export interface StoredAgentRun extends AgentToolData {
  execution_id: string;
  workflow_id: string | null;
  created_at: number;
}

/** How an agent replay went: each tool call the model made, and what it was answered with. */
export interface AgentReplayDetails {
  status: AgentReplayStatus;
  model_calls: number;
  /** Model calls this replay was allowed (its estimate). */
  max_calls: number;
  /** Tool calls in the original run. */
  saved_calls: number;
  tool_calls: ReplayToolCall[];
  /** A hash of the tool results given, in order: equal for replays given identical responses. */
  responses_hash: string;
}

/** A normalized telemetry event, ready to be upserted. */
export interface TelemetryEvent {
  source: EventSource;
  execution_id: string | null;
  workflow_id: string | null;
  workflow_name: string | null;
  status: ExecutionStatus;
  outcome_tag: string | null;
  /** Who chose outcome_tag; null when there is none. */
  outcome_tag_source: TagSource | null;
  failed_node: string | null;
  error_message: string | null;
  /** n8n's longer explanation of the error (e.g. "The model `x` has been deprecated"), when it differs from the message. */
  error_description: string | null;
  /** n8n's error code (httpCode, or code such as ECONNREFUSED), or the error_code a workflow sent. */
  error_code: string | null;
  error_stack: string | null;
  error_signature: string | null;
  duration_ms: number | null;
  token_count: number | null;
  /** True when token_count comes from n8n's estimates rather than the provider's usage; null when not known. */
  token_count_estimated: boolean | null;
  mode: string | null;
  execution_url: string | null;
  retry_of: string | null;
  /** Business key of the run (order id…), supplied on ingest. */
  correlation_id: string | null;
  metadata_json: string | null;
  started_at: number | null;
  finished_at: number | null;
  /** Event timestamp in epoch ms (used for time filtering). */
  ts: number;
  /** Run facts read from n8n's OpenTelemetry trace (JSON of TraceSummary); trace events only. */
  trace_json?: string | null;
}

/** Run facts that only n8n's OpenTelemetry trace carries. */
export interface TraceSummary {
  trace_id: string | null;
  /** n8n's error class (n8n.execution.error_type), e.g. NodeApiError or WorkflowCrashedError. */
  error_type: string | null;
  /** What found a crash (n8n.execution.crash.detector). */
  crash_detector: string | null;
  /** True when n8n rebuilt the run's span after a crash (n8n.execution.reconstructed). */
  reconstructed: boolean | null;
  is_retry: boolean | null;
  workflow_version_id: string | null;
  /** main or worker (resource attribute n8n.instance.role). */
  instance_role: string | null;
}

/** One node run as seen in n8n's OpenTelemetry trace (node.execute span). */
export interface TraceNode {
  execution_id: string;
  span_id: string;
  trace_id: string;
  node_name: string;
  node_type: string | null;
  /** The node this one ran for, e.g. the AI Agent of a chat model or tool; null for main nodes. */
  parent_node: string | null;
  status: 'ok' | 'error' | 'unset';
  items_in: number | null;
  items_out: number | null;
  /** gen_ai.operation.name: chat, invoke_agent, execute_tool… */
  operation: string | null;
  provider: string | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  /** False when a model call reported no usage (n8n.llm.usage_reported). */
  usage_reported: boolean | null;
  error_type: string | null;
  error_message: string | null;
  /** Why n8n ended the span early (workflow_crashed, workflow_cancelled…). */
  termination_reason: string | null;
  started_at: number | null;
  duration_ms: number | null;
}

/** A stored execution row as returned by the read API. */
export interface ExecutionRow {
  id: number;
  execution_id: string | null;
  workflow_id: string | null;
  workflow_name: string | null;
  status: ExecutionStatus;
  outcome_tag: string | null;
  /** workflow (sent by the workflow) or derived (chosen by the sidecar); a derived tag can be replaced, a sent one is kept. */
  outcome_tag_source: TagSource | null;
  failed_node: string | null;
  error_message: string | null;
  /** n8n's longer explanation of the error (e.g. "The model `x` has been deprecated"), when it differs from the message. */
  error_description: string | null;
  /** n8n's error code (httpCode, or code such as ECONNREFUSED), or the error_code a workflow sent. */
  error_code: string | null;
  error_stack: string | null;
  error_signature: string | null;
  duration_ms: number | null;
  token_count: number | null;
  /** True when token_count comes from n8n's estimates rather than the provider's usage; null when not known. */
  token_count_estimated: boolean | null;
  /**
   * workflow: token_count was sent by the workflow (never replaced by the sidecar); derived: counted by the sidecar
   * from the execution data; none: the sidecar read the data and found no AI usage; null: not looked at yet.
   */
  token_count_source: TokenCountSource | null;
  /** Time spent waiting (Wait nodes, forms, approvals) within duration_ms; null until the run's data was read. */
  wait_ms: number | null;
  /** When the sidecar read the run's execution data from n8n (null: not yet). */
  data_read_at: number | null;
  /** Set while the run has reviews: such runs are kept until their reviews are deleted. */
  review_state: ReviewState | null;
  mode: string | null;
  execution_url: string | null;
  retry_of: string | null;
  /** Business key of the run (order id…) shared by every run for the same item. */
  correlation_id: string | null;
  /** ingest (sent with the event), retry (inherited from the original run) or webhook (read from the request). */
  correlation_source: 'ingest' | 'retry' | 'webhook' | null;
  /** Empty steps found when the sidecar read the successful run ([] when none), null when it was not checked. */
  empty_result: EmptyFinding[] | null;
  metadata: unknown;
  has_error_event: boolean;
  has_run_event: boolean;
  /** Seen in n8n's OpenTelemetry trace (POST /v1/traces). */
  has_trace_event: boolean;
  /** What n8n's trace said about the run; null when it was not traced. */
  trace: TraceSummary | null;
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
  /** Exact correlation id. */
  correlation_id?: string;
  /** Only runs with an empty result (empty steps found, or tagged empty_result). */
  empty_result?: boolean;
  /** true: only reviewed runs; false: only runs without a review. */
  reviewed?: boolean;
  /** Only runs with an AI answer marked good (or bad). */
  review_verdict?: ReviewVerdict;
  q?: string;
  limit: number;
  offset: number;
}

/** What the sidecar remembers per error group (signature and failed node), for alerts and "mark fixed". */
export interface ErrorGroupState {
  error_signature: string;
  failed_node: string | null;
  status: 'open' | 'fixed';
  first_seen: number;
  last_seen: number;
  fixed_at: number | null;
  /** Alert waiting to be sent: new (first failure of the group) or returned (failed after being marked fixed). */
  alert_kind: AlertKind | null;
  alert_due_at: number | null;
  alerted_at: number | null;
  alert_count: number;
  alert_attempts: number;
}

export type AlertKind = 'new' | 'returned';

/** A due alert, checked to still hold, with the latest failure of its group. */
export interface DueAlert {
  group: ErrorGroupState;
  kind: AlertKind;
  /** Failures of the group: since it was first seen (new) or since it was marked fixed (returned). */
  count: number;
  workflow_count: number;
  sample: ExecutionRow;
}

export type ReviewVerdict = 'good' | 'bad';
/** A run's reviews at a glance: good / bad (all marked answers agree), mixed, or noted (notes or corrections only). */
export type ReviewState = ReviewVerdict | 'mixed' | 'noted';

/** A person's review of one AI answer (one LLM call: a node's run) in a run. */
export interface Review {
  execution_id: string;
  node_name: string;
  run_index: number;
  verdict: ReviewVerdict | null;
  corrected_answer: string | null;
  note: string | null;
  /** The prompt and answer as they were when the review was saved, so they outlive n8n's execution data. */
  prompt: string | null;
  answer: string | null;
  model: string | null;
  workflow_id: string | null;
  workflow_name: string | null;
  created_at: number;
  updated_at: number;
}

/** One AI step sent again to a model through the Telescope Replay webhook. Prompts and answers are saved masked. */
export interface Replay {
  id: string;
  execution_id: string;
  node_name: string;
  run_index: number;
  workflow_id: string | null;
  workflow_name: string | null;
  /** n8n: the prompt came from n8n's copy of the run. masked_copy: from the masked copy saved with a review. */
  source: 'n8n' | 'masked_copy';
  provider: string;
  model: string;
  /** The model the provider says answered, when it differs or is more precise. */
  answer_model: string | null;
  system_prompt: string | null;
  user_prompt: string | null;
  /** The prompts were changed before the replay. */
  edited: boolean;
  answer: string | null;
  error: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  duration_ms: number | null;
  original_model: string | null;
  original_answer: string | null;
  /** Tools the original step could call; the replay called none. */
  original_tools: string[];
  /**
   * agent: replayed with the tools' saved responses; no_tool_data: the step could call tools but none were saved
   * (a run from before tool calls were saved), so the model was called once with no tools; null: no tools.
   */
  tool_mode: 'agent' | 'no_tool_data' | null;
  agent: AgentReplayDetails | null;
  /** Set when the replay is part of a comparison: which one, and which of its variants. */
  comparison_id: string | null;
  variant_index: number | null;
  created_at: number;
}

export type ReplayInput = Omit<Replay, 'id' | 'created_at' | 'comparison_id' | 'variant_index' | 'tool_mode' | 'agent'> & {
  comparison_id?: string | null;
  variant_index?: number | null;
  tool_mode?: Replay['tool_mode'];
  agent?: AgentReplayDetails | null;
};

/** One AI step of a run, as picked for a comparison. */
export interface ComparisonCase {
  execution_id: string;
  node_name: string;
  run_index: number;
}

/** A model, and optionally a system prompt that replaces each case's own (null keeps it). */
export interface ComparisonVariant {
  label: string;
  provider: string;
  model: string;
  system_prompt: string | null;
  /** The original model of each step (agent comparisons include it by default). */
  baseline?: boolean;
}

/** Saved AI steps replayed with 2 to 4 variants. Its replays hold the answers. */
export interface Comparison {
  id: string;
  name: string | null;
  /** running, done, or interrupted (the sidecar stopped before it finished). */
  status: 'running' | 'done' | 'interrupted';
  cases: ComparisonCase[];
  variants: ComparisonVariant[];
  calls_planned: number;
  calls_done: number;
  created_at: number;
  finished_at: number | null;
  /** The optional AI judge: running, done or interrupted, with the model and progress. */
  judge_status: 'running' | 'done' | 'interrupted' | null;
  judge_provider: string | null;
  judge_model: string | null;
  judge_planned: number;
  judge_done: number;
}

export type ReviewInput = Pick<Review, 'execution_id' | 'node_name' | 'run_index' | 'verdict' | 'corrected_answer' | 'note' | 'prompt' | 'answer' | 'model'>;

export interface Stats {
  total: number;
  /** Runs with an empty result: empty steps found, or tagged empty_result by the workflow. */
  empty_result_count: number;
  by_status: Array<{ status: string; count: number }>;
  by_outcome: Array<{ outcome_tag: string; count: number }>;
  workflows: Array<{
    workflow_id: string | null;
    workflow_name: string | null;
    count: number;
    error_count: number;
    avg_duration_ms: number | null;
    /** Average without time spent waiting. */
    avg_active_duration_ms: number | null;
    total_tokens: number;
    /** True when any run's token_count in total_tokens is an estimate. */
    total_tokens_estimated: boolean;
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
    /** Most failures of this group within any 60 seconds (a rolling window, not clock minutes). */
    peak_per_minute: number;
    /** Distinct items: the correlation id of each run, else the item named in its error message (see errorItem); null when there is none. */
    distinct_items: number | null;
    /** Up to 5 most affected items, most failures first. */
    top_items: Array<{ item: string; count: number; kind: 'correlation' | 'message' }>;
    /** Failures with neither a correlation id nor an item in the message. */
    unidentified_count: number;
    /** True when the group had too many distinct messages to read them all; item figures are then a lower bound. */
    items_sampled: boolean;
    /** open, or fixed (marked fixed by a person; it opens again, with an alert, when it fails after that). */
    state: ErrorGroupState['status'];
    /** When it was last marked fixed; kept when the group returns. */
    fixed_at: number | null;
  }>;
  total_tokens: number;
  /** Runs with a token_count; 0 means there is no token total to show. */
  token_count_runs: number;
  /** True when any run's token_count in total_tokens is an n8n estimate. */
  total_tokens_estimated: boolean;
  /** Average run time including waiting (as n8n Insights shows it). */
  avg_duration_ms: number | null;
  /** Average run time without time spent waiting (Wait nodes, forms, approvals). */
  avg_active_duration_ms: number | null;
  /** Runs with a duration whose waiting time is not known yet (their data was not read): counted as not waiting. */
  wait_unknown_runs: number;
  /** Runs that spent time waiting. */
  waiting_runs: number;
  /** Runs in the range left out of every figure above (manual test runs, sub-workflow runs); null with all_runs. */
  not_counted: { manual: number; sub_workflow: number } | null;
}

/** One workflow's totals for one UTC day (counted like n8n Insights). */
export interface DailyTotal {
  /** YYYY-MM-DD (UTC). */
  day: string;
  workflow_id: string | null;
  workflow_name: string | null;
  runs: number;
  failures: number;
  empty_results: number;
  /** Runs with a known duration (averages divide by this). */
  duration_runs: number;
  total_duration_ms: number;
  /** Time spent waiting within total_duration_ms. */
  total_wait_ms: number;
  avg_duration_ms: number | null;
  avg_active_duration_ms: number | null;
  tokens: number;
  tokens_estimated: boolean;
  /** detail: computed from the detailed rows; daily: saved daily totals (the detailed rows were pruned). */
  source: 'detail' | 'daily';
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
  /** Correlation id read from the request (CORRELATION_ID_PATHS). */
  correlation_id?: string | null;
  /** Execution start time (ms); used for retention, same as the summary rows. */
  ts: number;
  captured_at: number;
}
