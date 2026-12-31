import { UNKNOWN_MODEL, type ModelTokens } from './cost.js';
import { errorSignature, normalizeStatus } from './normalize.js';
import type { AttrValue, Attributes, OtlpSpan } from './otlp.js';
import type { ExecutionRow, ExecutionStatus, TelemetryEvent, TraceNode, TraceSummary } from './types.js';

/**
 * Turns n8n's OpenTelemetry spans into runs. n8n (3.7.6, modules/otel) sends one `workflow.execute` span per
 * run segment and one `node.execute` span per node run; both carry the execution identity (n8n.execution.id,
 * n8n.workflow.id, n8n.workflow.name). Attribute names used here are listed in n8n's otel.constants.ts and
 * the OpenTelemetry GenAI conventions (gen_ai.*).
 */

export const WORKFLOW_SPAN = 'workflow.execute';
export const NODE_SPAN = 'node.execute';

const A = {
  executionId: 'n8n.execution.id',
  workflowId: 'n8n.workflow.id',
  workflowName: 'n8n.workflow.name',
  workflowVersionId: 'n8n.workflow.version_id',
  mode: 'n8n.execution.mode',
  status: 'n8n.execution.status',
  isRetry: 'n8n.execution.is_retry',
  retryOf: 'n8n.execution.retry_of',
  errorType: 'n8n.execution.error_type',
  crashDetector: 'n8n.execution.crash.detector',
  reconstructed: 'n8n.execution.reconstructed',
  continuation: 'n8n.continuation.reason',
  nodeName: 'n8n.node.name',
  nodeType: 'n8n.node.type',
  itemsIn: 'n8n.node.items.input',
  itemsOut: 'n8n.node.items.output',
  termination: 'n8n.node.termination_reason',
  usageReported: 'n8n.llm.usage_reported',
  instanceRole: 'n8n.instance.role',
  operation: 'gen_ai.operation.name',
  provider: 'gen_ai.provider.name',
  requestModel: 'gen_ai.request.model',
  responseModel: 'gen_ai.response.model',
  inputTokens: 'gen_ai.usage.input_tokens',
  outputTokens: 'gen_ai.usage.output_tokens',
  // OpenTelemetry exception event (span.recordException)
  exceptionType: 'exception.type',
  exceptionMessage: 'exception.message',
  exceptionStack: 'exception.stacktrace',
} as const;

const text = (v: AttrValue | undefined, max = 2000): string | null => {
  if (typeof v === 'string') {
    const t = v.trim();
    return t ? t.slice(0, max) : null;
  }
  return typeof v === 'number' || typeof v === 'boolean' ? String(v) : null;
};
const count = (v: AttrValue | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
const flag = (v: AttrValue | undefined): boolean | null => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : null);

function exceptionOf(span: OtlpSpan): { type: string | null; message: string | null; stack: string | null } | null {
  const ev = [...span.events].reverse().find((e) => e.name === 'exception');
  if (!ev) {
    return null;
  }
  return {
    type: text(ev.attributes[A.exceptionType], 200),
    message: text(ev.attributes[A.exceptionMessage], 4000),
    stack: text(ev.attributes[A.exceptionStack], 16000),
  };
}

export const executionIdOf = (span: OtlpSpan): string | null => text(span.attributes[A.executionId], 128);

/** The execution mode a run's workflow spans report (n8n.execution.mode), or null. */
export const traceModeOf = (workflowSpans: OtlpSpan[]): string | null =>
  workflowSpans.map((s) => text(s.attributes[A.mode], 64)).find((m) => m !== null) ?? null;

/** A node run, ready to be saved. */
export function traceNodeOf(span: OtlpSpan, parentNode: string | null): TraceNode | null {
  const execution_id = executionIdOf(span);
  const node_name = text(span.attributes[A.nodeName], 512);
  if (!execution_id || !node_name || !span.spanId) {
    return null;
  }
  const a = span.attributes;
  const ex = span.statusCode === 2 ? exceptionOf(span) : null;
  return {
    execution_id,
    span_id: span.spanId,
    trace_id: span.traceId,
    node_name,
    node_type: text(a[A.nodeType], 256),
    parent_node: parentNode,
    status: span.statusCode === 2 ? 'error' : span.statusCode === 1 ? 'ok' : 'unset',
    items_in: count(a[A.itemsIn]),
    items_out: count(a[A.itemsOut]),
    operation: text(a[A.operation], 64),
    provider: text(a[A.provider], 128),
    model: text(a[A.responseModel], 200) ?? text(a[A.requestModel], 200),
    input_tokens: count(a[A.inputTokens]),
    output_tokens: count(a[A.outputTokens]),
    usage_reported: flag(a[A.usageReported]),
    error_type: ex?.type ?? null,
    error_message: ex?.message ?? (span.statusCode === 2 ? text(span.statusMessage, 4000) : null),
    termination_reason: text(a[A.termination], 64),
    started_at: span.startMs,
    duration_ms: span.startMs !== null && span.endMs !== null ? Math.max(0, span.endMs - span.startMs) : null,
  };
}

/** Workflow id and name of a run, from any of its spans (node spans carry them too). */
export interface TraceIdentity {
  workflow_id: string | null;
  workflow_name: string | null;
}

/** The spans of one request, by execution id: workflow spans (one per segment) and node runs. */
export interface TraceBatch {
  workflowSpans: Map<string, OtlpSpan[]>;
  nodes: TraceNode[];
  identity: Map<string, TraceIdentity>;
  /** Spans without an execution id, or of another kind (start markers, test traces, agent internals). */
  ignored: number;
}

export function groupSpans(spans: OtlpSpan[]): TraceBatch {
  const workflowSpans = new Map<string, OtlpSpan[]>();
  const nodes: TraceNode[] = [];
  const identity = new Map<string, TraceIdentity>();
  let ignored = 0;
  // A tool or chat model span is a child of its AI Agent's span: name the parent node.
  const nodeNameBySpan = new Map<string, string>();
  for (const s of spans) {
    const name = text(s.attributes[A.nodeName], 512);
    if (s.name === NODE_SPAN && name) {
      nodeNameBySpan.set(s.spanId, name);
    }
  }
  for (const s of spans) {
    const id = executionIdOf(s);
    if (!id) {
      ignored++;
      continue;
    }
    if (s.name === WORKFLOW_SPAN || s.name === NODE_SPAN) {
      const known = identity.get(id);
      identity.set(id, {
        workflow_id: known?.workflow_id ?? text(s.attributes[A.workflowId], 128),
        workflow_name: known?.workflow_name ?? text(s.attributes[A.workflowName], 512),
      });
    }
    if (s.name === WORKFLOW_SPAN) {
      const list = workflowSpans.get(id) ?? [];
      list.push(s);
      workflowSpans.set(id, list);
    } else if (s.name === NODE_SPAN) {
      const node = traceNodeOf(s, s.parentSpanId ? (nodeNameBySpan.get(s.parentSpanId) ?? null) : null);
      if (node) {
        nodes.push(node);
      } else {
        ignored++;
      }
    } else {
      ignored++;
    }
  }
  return { workflowSpans, nodes, identity, ignored };
}

/**
 * Tokens of a run from its node spans: the sum of the model calls (gen_ai.operation.name = chat), or, when no
 * call span was sent, the totals n8n puts on AI Agent spans. Null when any call reported no usage, so the
 * sidecar can count the run from its execution data instead.
 */
/** Input and output tokens per model from a run's node spans (the same calls as traceTokens counts). */
export function traceModelTokens(nodes: TraceNode[]): ModelTokens[] {
  const pick = (op: string) => nodes.filter((n) => n.operation === op && (n.input_tokens !== null || n.output_tokens !== null || n.usage_reported === false));
  const calls = pick('chat').length ? pick('chat') : pick('invoke_agent');
  const by = new Map<string, ModelTokens>();
  for (const n of calls) {
    const model = n.model?.trim() || UNKNOWN_MODEL;
    const m = by.get(model) ?? { model, input_tokens: null, output_tokens: null, calls: 0, estimated: false };
    m.input_tokens = n.input_tokens === null ? m.input_tokens : (m.input_tokens ?? 0) + n.input_tokens;
    m.output_tokens = n.output_tokens === null ? m.output_tokens : (m.output_tokens ?? 0) + n.output_tokens;
    m.calls++;
    m.estimated ||= n.usage_reported === false;
    by.set(model, m);
  }
  return [...by.values()];
}

export function traceTokens(nodes: TraceNode[]): number | null {
  const pick = (op: string) => nodes.filter((n) => n.operation === op && (n.input_tokens !== null || n.output_tokens !== null || n.usage_reported === false));
  const calls = pick('chat').length ? pick('chat') : pick('invoke_agent');
  if (!calls.length || calls.some((n) => n.usage_reported === false || n.input_tokens === null || n.output_tokens === null)) {
    return null;
  }
  return calls.reduce((sum, n) => sum + (n.input_tokens ?? 0) + (n.output_tokens ?? 0), 0);
}

/** The node the run failed at: the last node span that ended with its own error (not ended by a crash or cancel). */
export function failedNodeOf(nodes: TraceNode[]): TraceNode | null {
  const failed = nodes.filter((n) => n.status === 'error' && !n.termination_reason);
  failed.sort((a, b) => (a.started_at ?? 0) + (a.duration_ms ?? 0) - ((b.started_at ?? 0) + (b.duration_ms ?? 0)));
  return failed.at(-1) ?? null;
}

const FINISHED: ExecutionStatus[] = ['success', 'error', 'crashed', 'canceled'];

export interface TraceEventOptions {
  highTokenThreshold: number;
  now?: number;
}

/**
 * The run event for one execution of a request. `spans` are its workflow spans in this request (none when only
 * node spans came), `nodes` all node runs saved for it so far, `known` the stored row.
 */
export function traceEvent(
  executionId: string,
  spans: OtlpSpan[],
  nodes: TraceNode[],
  known: Pick<ExecutionRow, 'status' | 'workflow_id' | 'workflow_name'> | null,
  opts: TraceEventOptions,
  identity?: TraceIdentity
): TelemetryEvent {
  const now = opts.now ?? Date.now();
  // The latest segment decides the status; the first one (not a resume) gives the start time.
  const ordered = [...spans].sort((a, b) => (a.endMs ?? 0) - (b.endMs ?? 0));
  const last = ordered.at(-1) ?? null;
  const first = ordered.find((s) => !s.links.some((l) => l[A.continuation] !== undefined)) ?? null;
  const a: Attributes = last?.attributes ?? {};
  const anyAttr = (key: string): AttrValue | undefined => ordered.map((s) => s.attributes[key]).find((v) => v !== undefined && v !== null && v !== '');

  let status: ExecutionStatus;
  if (last) {
    status = normalizeStatus(a[A.status], last.statusCode === 2 ? 'error' : 'success');
  } else {
    status = known?.status ?? 'running';
  }
  const failedStatus = status === 'error' || status === 'crashed';
  const failed = failedStatus ? failedNodeOf(nodes) : null;
  const wfError = last && last.statusCode === 2 ? exceptionOf(last) : null;
  const error_message = failedStatus ? (failed?.error_message ?? wfError?.message ?? text(last?.statusMessage, 4000)) : null;
  const tokens = traceTokens(nodes);

  const finished = last && FINISHED.includes(status) ? last.endMs : null;
  const started_at = first?.startMs ?? null;
  // A resumed run's last segment starts at the resume: its duration then comes from the n8n API (enrichment).
  const duration_ms = first && last && first === ordered[0] && finished !== null && started_at !== null ? Math.max(0, finished - started_at) : null;

  let outcome_tag: string | null = null;
  if (last) {
    if (failedStatus) outcome_tag = 'error';
    else if (status === 'success') outcome_tag = tokens !== null && tokens > opts.highTokenThreshold ? 'high_tokens' : 'ok';
  }

  const summary: TraceSummary | null = last
    ? {
        trace_id: last.traceId || null,
        error_type: failedStatus ? (text(a[A.errorType], 200) ?? wfError?.type ?? null) : null,
        crash_detector: text(a[A.crashDetector], 64),
        reconstructed: flag(a[A.reconstructed]),
        is_retry: flag(a[A.isRetry]),
        workflow_version_id: text(anyAttr(A.workflowVersionId), 128),
        instance_role: text(last.resource[A.instanceRole], 32),
      }
    : null;

  return {
    source: 'trace',
    execution_id: executionId,
    workflow_id: text(anyAttr(A.workflowId), 128) ?? identity?.workflow_id ?? known?.workflow_id ?? null,
    workflow_name: text(anyAttr(A.workflowName), 512) ?? identity?.workflow_name ?? known?.workflow_name ?? null,
    status,
    outcome_tag,
    outcome_tag_source: outcome_tag ? 'derived' : null,
    failed_node: failed?.node_name ?? null,
    error_message,
    error_description: null,
    error_code: null,
    error_stack: failedStatus ? (wfError?.stack ?? null) : null,
    error_signature: errorSignature(error_message),
    duration_ms,
    token_count: tokens,
    token_count_estimated: tokens === null ? null : false,
    mode: text(anyAttr(A.mode), 64),
    execution_url: null,
    retry_of: text(anyAttr(A.retryOf), 128),
    correlation_id: null,
    metadata_json: null,
    started_at,
    finished_at: finished,
    ts: finished ?? started_at ?? nodes.reduce<number | null>((min, n) => (n.started_at !== null && (min === null || n.started_at < min) ? n.started_at : min), null) ?? now,
    trace_json: summary ? JSON.stringify(summary) : null,
  };
}
