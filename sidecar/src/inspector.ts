/**
 * Turns the raw n8n execution payload (GET /api/v1/executions/:id?includeData=true) into a compact,
 * UI-friendly structure: nodes in chronological order with input/output items and extracted LLM data.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export interface ItemsBlock {
  connection: string; // "main", "ai_languageModel", ...
  index: number; // input/output index (branch)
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
  /** Reasoning tokens when the provider reports them (already part of completion_tokens). */
  reasoning_tokens: number | null;
  /** True when n8n estimated the counts from the visible text because the provider reported no usage. */
  tokens_estimated: boolean;
  /** @deprecated same as tokens_estimated */
  estimated: boolean;
  /**
   * Set on an AI step (agent, chain) whose model sub-node reports the same call's tokens: names that node.
   * The step's own count is then left out of llm_summary so the call isn't counted twice.
   */
  tokens_counted_on: string | null;
}

export interface LlmSummary {
  calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** Sum of the reported reasoning tokens; null when no call reported any. */
  reasoning_tokens: number | null;
  /** True when any part of the totals is an n8n estimate. */
  tokens_estimated: boolean;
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
  /** A reranker's call (e.g. Reranker Cohere): its model and searches, or null for other nodes. */
  rerank?: RerankInfo | null;
}

export interface RerankInfo {
  model: string | null;
  /**
   * Searches billed for the call: one per 100 documents, as Cohere counts them (a document over about 500 tokens
   * may count as more). null when the documents were not recorded.
   */
  searches: number | null;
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
  llm_summary: LlmSummary;
  n8n_url: string | null;
}

export interface InspectOptions {
  maxItemsPerNode: number;
  maxItemBytes?: number;
  n8nUrl: string | null;
  workflow?: Obj | null;
}

const LANGCHAIN_TYPE = /langchain|openai|anthropic|gemini|mistral|ollama|groq|llm|lmchat/i;
const RERANKER_TYPE = /reranker/i;
/** Models n8n's reranker nodes use when the workflow leaves the setting at its default (n8n then omits it). */
const RERANKER_DEFAULT_MODEL: Record<string, string> = { '@n8n/n8n-nodes-langchain.rerankercohere': 'rerank-v3.5' };

/** A reranker run: n8n records each call's input as { query, documents } on the ai_reranker connection. */
function extractRerank(type: string | null, run: Obj, wfNode: Obj | undefined): RerankInfo | null {
  const input = isObj(run.inputOverride) ? run.inputOverride : null;
  if (!(type !== null && RERANKER_TYPE.test(type)) && !(input && 'ai_reranker' in input)) {
    return null;
  }
  const model = modelFromParams(wfNode) ?? (type ? (RERANKER_DEFAULT_MODEL[type.toLowerCase()] ?? null) : null);
  const items = input ? Object.values(input).flatMap(arr).flatMap(arr) : [];
  let searches: number | null = items.length ? 0 : null;
  for (const item of items) {
    const docs = isObj(item) && isObj(item.json) ? item.json.documents : undefined;
    if (!Array.isArray(docs) || searches === null) {
      searches = null;
      continue;
    }
    searches += Math.max(1, Math.ceil(docs.length / 100));
  }
  return { model, searches };
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

/** Keeps item JSON, replaces binary payloads by their metadata and caps oversized items. */
function sanitizeItem(item: unknown, maxBytes: number): unknown {
  if (!isObj(item)) {
    return item;
  }
  const out: Obj = {};
  out.json = item.json ?? null;
  if (isObj(item.binary)) {
    const bin: Obj = {};
    for (const [k, v] of Object.entries(item.binary)) {
      if (isObj(v)) {
        bin[k] = { fileName: v.fileName ?? null, mimeType: v.mimeType ?? null, fileSize: v.fileSize ?? null };
      }
    }
    out.binary = bin;
  }
  if (item.error !== undefined) {
    out.error = item.error;
  }
  const json = JSON.stringify(out);
  if (json.length > maxBytes) {
    return { json: { _truncated: true, _bytes: json.length, preview: json.slice(0, 2000) } };
  }
  return out;
}

function toBlocks(connections: unknown, maxItems: number, maxBytes: number): ItemsBlock[] {
  if (!isObj(connections)) {
    return [];
  }
  const blocks: ItemsBlock[] = [];
  for (const [connection, branches] of Object.entries(connections)) {
    arr(branches).forEach((branch, index) => {
      const items = arr(branch);
      blocks.push({
        connection,
        index,
        items: items.slice(0, maxItems).map((i) => sanitizeItem(i, maxBytes)),
        total: items.length,
        truncated: items.length > maxItems,
      });
    });
  }
  return blocks;
}

/** Depth-limited search for the first value satisfying `pick`. */
function deepFind<T>(root: unknown, pick: (key: string, value: unknown) => T | null, depth = 7): T | null {
  const seen = new Set<unknown>();
  const walk = (v: unknown, d: number): T | null => {
    if (d < 0 || v === null || typeof v !== 'object' || seen.has(v)) {
      return null;
    }
    seen.add(v);
    if (Array.isArray(v)) {
      for (const x of v.slice(0, 50)) {
        const r = walk(x, d - 1);
        if (r !== null) {
          return r;
        }
      }
      return null;
    }
    for (const [k, val] of Object.entries(v as Obj)) {
      const r = pick(k, val);
      if (r !== null) {
        return r;
      }
    }
    for (const val of Object.values(v as Obj)) {
      const r = walk(val, d - 1);
      if (r !== null) {
        return r;
      }
    }
    return null;
  };
  return walk(root, depth);
}

interface Tokens {
  prompt: number | null;
  completion: number | null;
  total: number | null;
  reasoning: number | null;
  estimated: boolean;
}

/** Usage objects with counts the provider reported, and n8n's own estimate (used when the provider reports none). */
const REPORTED_USAGE_KEYS = ['tokenUsage', 'usage', 'usage_metadata'];
const ESTIMATED_USAGE_KEYS = ['tokenUsageEstimate'];

function reasoningOf(v: Obj): number | null {
  const details = [v.completion_tokens_details, v.output_tokens_details, v.completionTokensDetails, v.outputTokenDetails, v.output_token_details];
  for (const d of details) {
    if (isObj(d)) {
      const r = num(d.reasoning_tokens ?? d.reasoningTokens ?? d.reasoning);
      if (r !== null) {
        return r;
      }
    }
  }
  return num(v.reasoningTokens ?? v.reasoning_tokens);
}

function usageOf(v: Obj, estimated: boolean): Tokens | null {
  const prompt = num(v.promptTokens ?? v.prompt_tokens ?? v.input_tokens ?? v.inputTokens);
  const completion = num(v.completionTokens ?? v.completion_tokens ?? v.output_tokens ?? v.outputTokens);
  let total = num(v.totalTokens ?? v.total_tokens);
  if (total === null && (prompt !== null || completion !== null)) {
    total = (prompt ?? 0) + (completion ?? 0);
  }
  if (prompt === null && completion === null && total === null) {
    return null;
  }
  return { prompt, completion, total, reasoning: reasoningOf(v), estimated };
}

function findUsage(root: unknown, keys: string[], estimated: boolean): Tokens | null {
  return deepFind<Tokens>(root, (k, v) => (keys.includes(k) && isObj(v) ? usageOf(v, estimated) : null));
}

/** Token counts n8n records on an AI step (agent, chain) in its run metadata: tracing["llm.tokens.*"]. */
function tracingTokens(tracing: Obj | null): Tokens | null {
  if (!tracing) {
    return null;
  }
  const prompt = num(tracing['llm.tokens.in']);
  const completion = num(tracing['llm.tokens.out']);
  let total = num(tracing['llm.tokens.total']);
  if (total === null && (prompt !== null || completion !== null)) {
    total = (prompt ?? 0) + (completion ?? 0);
  }
  if (prompt === null && completion === null && total === null) {
    return null;
  }
  return { prompt, completion, total, reasoning: num(tracing['llm.tokens.reasoning']), estimated: tracing['llm.tokens.estimated'] === true };
}

/**
 * The provider's reported usage when it is there, otherwise n8n's estimate. A model node whose metadata says
 * the provider reported no usage (tracing["n8n.llm.usage_reported"] = false) is an estimate whatever the key.
 */
function findTokens(input: unknown, output: unknown, tracing: Obj | null): Tokens | null {
  const t =
    findUsage(output, REPORTED_USAGE_KEYS, false) ??
    findUsage(input, REPORTED_USAGE_KEYS, false) ??
    findUsage(output, ESTIMATED_USAGE_KEYS, true) ??
    findUsage(input, ESTIMATED_USAGE_KEYS, true) ??
    tracingTokens(tracing);
  if (t && tracing?.['n8n.llm.usage_reported'] === false) {
    t.estimated = true;
  }
  return t;
}

function messageText(m: unknown): string | null {
  if (typeof m === 'string') {
    return m;
  }
  if (isObj(m)) {
    // Plain {role, content} or LangChain-serialized {type:'constructor', id:[..., 'HumanMessage'], kwargs:{content}}
    const lcId = Array.isArray(m.id) ? str(m.id[m.id.length - 1]) : null;
    const role = str(m.role) ?? lcId ?? (m.type !== 'constructor' ? str(m.type) : null);
    const content = m.content ?? (isObj(m.kwargs) ? m.kwargs.content : undefined) ?? m.text;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map((c) => (isObj(c) ? (str(c.text) ?? '') : String(c))).join('')
          : null;
    if (text === null) {
      return null;
    }
    return role ? `[${role}] ${text}` : text;
  }
  return null;
}

function findPrompt(input: unknown): string | null {
  return deepFind<string>(input, (k, v) => {
    if ((k === 'messages' || k === 'prompts') && Array.isArray(v)) {
      const parts = v.map(messageText).filter((x): x is string => x !== null);
      return parts.length ? parts.join('\n\n') : null;
    }
    if (['prompt', 'chatInput', 'input', 'query', 'question'].includes(k)) {
      return str(v);
    }
    return null;
  });
}

function findResponse(output: unknown): string | null {
  return deepFind<string>(output, (k, v) => {
    if (k === 'generations' && Array.isArray(v)) {
      const texts = v
        .flat(2)
        .map((g) => (isObj(g) ? (str(g.text) ?? (isObj(g.message) ? messageText(g.message) : null)) : null))
        .filter((x): x is string => x !== null);
      return texts.length ? texts.join('\n\n') : null;
    }
    if (k === 'choices' && Array.isArray(v)) {
      const c = v[0];
      return isObj(c) ? (isObj(c.message) ? messageText(c.message) : str(c.text)) : null;
    }
    if (k === 'content' && Array.isArray(v)) {
      return messageText({ content: v });
    }
    if (['output', 'text', 'response', 'answer', 'completion'].includes(k)) {
      return str(v);
    }
    return null;
  }) ?? structuredOutput(output);
}

/**
 * An agent's structured answer (with an output parser its "output" is a list or an object, not text), as JSON:
 * the same form an agent replay's final answer takes, so the two can be compared.
 */
function structuredOutput(output: unknown): string | null {
  return deepFind<string>(output, (k, v) => (k === 'output' && v !== null && typeof v === 'object' && (!Array.isArray(v) || v.length > 0) ? JSON.stringify(v) : null));
}

function modelFromParams(node: Obj | undefined): string | null {
  const p = node && isObj(node.parameters) ? node.parameters : null;
  if (!p) {
    return null;
  }
  const m = p.model ?? p.modelId ?? p.modelName;
  if (typeof m === 'string') {
    return m.startsWith('=') ? null : m;
  }
  if (isObj(m)) {
    return str(m.cachedResultName) ?? str(m.value);
  }
  return null;
}

function extractLlm(
  type: string | null,
  input: unknown,
  output: unknown,
  wfNode: Obj | undefined,
  hasAiConnections: boolean,
  tracing: Obj | null
): LlmInfo | null {
  const isAi = hasAiConnections || (type !== null && LANGCHAIN_TYPE.test(type));
  if (!isAi) {
    return null;
  }
  const tokens = findTokens(input, output, tracing);
  const prompt = findPrompt(input);
  const response = findResponse(output);
  if (!tokens && !prompt && !response) {
    return null;
  }
  const model =
    modelFromParams(wfNode) ??
    deepFind<string>(input, (k, v) => (k === 'model' || k === 'model_name' || k === 'modelName' ? str(v) : null));
  return {
    model,
    prompt,
    response,
    prompt_tokens: tokens?.prompt ?? null,
    completion_tokens: tokens?.completion ?? null,
    total_tokens: tokens?.total ?? null,
    reasoning_tokens: tokens?.reasoning ?? null,
    tokens_estimated: tokens?.estimated ?? false,
    estimated: tokens?.estimated ?? false,
    tokens_counted_on: null,
  };
}

function errorOf(e: unknown): { message: string; description: string | null } | null {
  if (!isObj(e)) {
    return null;
  }
  return { message: str(e.message) ?? 'Unknown error', description: str(e.description) };
}

export function inspectExecution(raw: Obj, opts: InspectOptions): Inspection {
  const maxBytes = opts.maxItemBytes ?? 100_000;
  const data = isObj(raw.data) ? raw.data : {};
  const resultData = isObj(data.resultData) ? data.resultData : data;
  const runData = isObj(resultData.runData) ? resultData.runData : {};
  const workflowData = isObj(raw.workflowData) ? raw.workflowData : (opts.workflow ?? null);
  const wfNodes = new Map<string, Obj>();
  for (const n of arr(workflowData?.nodes)) {
    if (isObj(n) && typeof n.name === 'string') {
      wfNodes.set(n.name, n);
    }
  }

  const getOutput = (node: string, run: number, output: number): unknown[] => {
    const r = arr(runData[node])[run];
    if (!isObj(r) || !isObj(r.data)) {
      return [];
    }
    return arr(arr(r.data.main)[output]);
  };

  const nodes: Array<InspectedNode & { _order: number }> = [];
  for (const [name, runs] of Object.entries(runData)) {
    arr(runs).forEach((run, runIndex) => {
      if (!isObj(run)) {
        return;
      }
      const wfNode = wfNodes.get(name);
      const type = str(wfNode?.type);

      // Input: AI sub-nodes carry an explicit inputOverride; otherwise reconstruct from the parent's output.
      let input: ItemsBlock[];
      if (isObj(run.inputOverride)) {
        input = toBlocks(run.inputOverride, opts.maxItemsPerNode, maxBytes);
      } else {
        input = arr(run.source)
          .map((src, idx): ItemsBlock | null => {
            if (!isObj(src) || typeof src.previousNode !== 'string') {
              return null;
            }
            const items = getOutput(src.previousNode, num(src.previousNodeRun) ?? 0, num(src.previousNodeOutput) ?? 0);
            return {
              connection: 'main',
              index: idx,
              items: items.slice(0, opts.maxItemsPerNode).map((i) => sanitizeItem(i, maxBytes)),
              total: items.length,
              truncated: items.length > opts.maxItemsPerNode,
            };
          })
          .filter((b): b is ItemsBlock => b !== null);
      }
      const output = toBlocks(run.data, opts.maxItemsPerNode, maxBytes);
      const error = errorOf(run.error);
      const hasAi = [...input, ...output].some((b) => b.connection.startsWith('ai_'));

      nodes.push({
        name,
        type,
        run_index: runIndex,
        start_time: num(run.startTime),
        execution_time_ms: num(run.executionTime),
        status: str(run.executionStatus) ?? (error ? 'error' : 'success'),
        error,
        input,
        output,
        llm: extractLlm(type, input, output, wfNode, hasAi, isObj(run.metadata) && isObj(run.metadata.tracing) ? run.metadata.tracing : null),
        rerank: extractRerank(type, run, wfNode),
        _order: num(run.executionIndex) ?? Number.MAX_SAFE_INTEGER,
      });
    });
  }

  nodes.sort((a, b) => (a.start_time ?? Infinity) - (b.start_time ?? Infinity) || a._order - b._order);

  markCountedOnSubNodes(nodes, workflowData);

  const started = str(raw.startedAt);
  const stopped = str(raw.stoppedAt);
  const topErr = isObj(resultData.error) ? resultData.error : null;
  const topErrNode = topErr && isObj(topErr.node) ? str(topErr.node.name) : null;

  return {
    execution: {
      id: String(raw.id ?? ''),
      workflow_id: str(raw.workflowId) ?? (raw.workflowId !== undefined ? String(raw.workflowId) : null),
      workflow_name: str(workflowData?.name),
      status: str(raw.status) ?? (raw.finished === true ? 'success' : topErr ? 'error' : 'unknown'),
      mode: str(raw.mode),
      started_at: started,
      stopped_at: stopped,
      duration_ms: started && stopped ? Math.max(0, Date.parse(stopped) - Date.parse(started)) : null,
      retry_of: raw.retryOf !== null && raw.retryOf !== undefined ? String(raw.retryOf) : null,
      last_node_executed: str(resultData.lastNodeExecuted),
      error: topErr ? { message: str(topErr.message) ?? 'Unknown error', node: topErrNode ?? str(resultData.lastNodeExecuted) } : null,
    },
    nodes: nodes.map(({ _order, ...n }) => n),
    llm_summary: summarizeLlm(nodes),
    n8n_url: opts.n8nUrl,
  };
}

const hasTokens = (l: LlmInfo | null): l is LlmInfo => l !== null && (l.total_tokens !== null || l.prompt_tokens !== null || l.completion_tokens !== null);

/**
 * An AI step (agent, chain) and its model sub-node both report the tokens of the same call. Keeps the model
 * node's count (one per call, with the provider's usage when reported) and marks the step's count as already
 * counted there. Sub-nodes come from the workflow's ai_* connections; without the workflow, any model node
 * that reported tokens is taken to hold them.
 */
function markCountedOnSubNodes(nodes: InspectedNode[], workflow: Obj | null): void {
  const subNodesOf = new Map<string, string[]>();
  const connections = isObj(workflow?.connections) ? workflow.connections : null;
  if (connections) {
    for (const [from, byType] of Object.entries(connections)) {
      if (!isObj(byType)) {
        continue;
      }
      for (const [type, branches] of Object.entries(byType)) {
        if (!type.startsWith('ai_')) {
          continue;
        }
        for (const c of arr(branches).flatMap(arr)) {
          if (isObj(c) && typeof c.node === 'string') {
            subNodesOf.set(c.node, [...(subNodesOf.get(c.node) ?? []), from]);
          }
        }
      }
    }
  }
  const withLlm = new Set(nodes.filter((n) => n.llm).map((n) => n.name));
  const withTokens = new Set(nodes.filter((n) => hasTokens(n.llm)).map((n) => n.name));
  const modelNodes = nodes.filter((n) => hasTokens(n.llm) && n.output.some((b) => b.connection === 'ai_languageModel')).map((n) => n.name);
  for (const n of nodes) {
    // a sub-node (its output goes to another AI node) holds its own count
    if (!n.llm || n.output.some((b) => b.connection.startsWith('ai_'))) {
      continue;
    }
    const subs = (connections ? (subNodesOf.get(n.name) ?? []) : modelNodes).filter((s) => s !== n.name);
    // a step with tokens defers to a sub-node with tokens; a step without any is the same call as its model node
    const holder = subs.find((s) => withTokens.has(s)) ?? (hasTokens(n.llm) ? undefined : subs.find((s) => withLlm.has(s)));
    if (holder) {
      n.llm.tokens_counted_on = holder;
    } else if (hasTokens(n.llm)) {
      // only the step has counts: its model node's runs without any are the same calls
      for (const sub of nodes) {
        const l = sub.llm;
        if (l && subs.includes(sub.name) && !withTokens.has(sub.name)) {
          l.tokens_counted_on = n.name;
        }
      }
    }
  }
}

function summarizeLlm(nodes: InspectedNode[]): LlmSummary {
  const calls = nodes.filter((n) => n.llm && n.llm.tokens_counted_on === null);
  const counted = calls.map((n) => n.llm!).filter(hasTokens);
  const sum = (f: (l: LlmInfo) => number | null) => counted.reduce((acc, l) => acc + (f(l) ?? 0), 0);
  const withReasoning = counted.filter((l) => l.reasoning_tokens !== null);
  return {
    calls: calls.length,
    prompt_tokens: sum((l) => l.prompt_tokens),
    completion_tokens: sum((l) => l.completion_tokens),
    total_tokens: sum((l) => l.total_tokens),
    reasoning_tokens: withReasoning.length ? sum((l) => l.reasoning_tokens) : null,
    tokens_estimated: counted.some((l) => l.tokens_estimated),
  };
}

/** True when at least one LLM call (counted once) reported or estimated tokens. */
export function hasTokenUsage(inspection: Pick<Inspection, 'nodes'>): boolean {
  return inspection.nodes.some((n) => hasTokens(n.llm) && n.llm.tokens_counted_on === null);
}

/**
 * Whether a run's saved token_count (sent by the workflow) comes from n8n's estimates, judged from the calls
 * in its execution data: all estimated → true, none → false; when both kinds are there, the count must match
 * the total or a single call. null when it can't be told.
 */
export function tokenCountEstimated(count: number, inspection: Pick<Inspection, 'nodes' | 'llm_summary'>): boolean | null {
  const counted = inspection.nodes.map((n) => n.llm).filter((l): l is LlmInfo => hasTokens(l) && l.tokens_counted_on === null);
  if (!counted.length) {
    return null;
  }
  if (counted.every((l) => l.tokens_estimated)) {
    return true;
  }
  if (!counted.some((l) => l.tokens_estimated)) {
    return false;
  }
  if (count === inspection.llm_summary.total_tokens) {
    return true;
  }
  const reported = counted.filter((l) => !l.tokens_estimated);
  if (reported.some((l) => l.total_tokens === count) || reported.reduce((a, l) => a + (l.total_tokens ?? 0), 0) === count) {
    return false;
  }
  if (counted.some((l) => l.tokens_estimated && l.total_tokens === count)) {
    return true;
  }
  return null;
}
