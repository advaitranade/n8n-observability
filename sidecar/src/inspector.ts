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

export interface InspectOptions {
  maxItemsPerNode: number;
  maxItemBytes?: number;
  n8nUrl: string | null;
  workflow?: Obj | null;
}

const LANGCHAIN_TYPE = /langchain|openai|anthropic|gemini|mistral|ollama|groq|llm|lmchat/i;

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
  estimated: boolean;
}

function findTokens(root: unknown): Tokens | null {
  return deepFind<Tokens>(root, (k, v) => {
    if (!isObj(v)) {
      return null;
    }
    if (k === 'tokenUsage' || k === 'tokenUsageEstimate' || k === 'usage' || k === 'usage_metadata') {
      const prompt = num(v.promptTokens ?? v.prompt_tokens ?? v.input_tokens ?? v.inputTokens);
      const completion = num(v.completionTokens ?? v.completion_tokens ?? v.output_tokens ?? v.outputTokens);
      let total = num(v.totalTokens ?? v.total_tokens);
      if (total === null && (prompt !== null || completion !== null)) {
        total = (prompt ?? 0) + (completion ?? 0);
      }
      if (prompt === null && completion === null && total === null) {
        return null;
      }
      return { prompt, completion, total, estimated: k === 'tokenUsageEstimate' };
    }
    return null;
  });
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
  });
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

function extractLlm(type: string | null, input: unknown, output: unknown, wfNode: Obj | undefined, hasAiConnections: boolean): LlmInfo | null {
  const isAi = hasAiConnections || (type !== null && LANGCHAIN_TYPE.test(type));
  if (!isAi) {
    return null;
  }
  const tokens = findTokens(output) ?? findTokens(input);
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
    estimated: tokens?.estimated ?? false,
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
        llm: extractLlm(type, input, output, wfNode, hasAi),
        _order: num(run.executionIndex) ?? Number.MAX_SAFE_INTEGER,
      });
    });
  }

  nodes.sort((a, b) => (a.start_time ?? Infinity) - (b.start_time ?? Infinity) || a._order - b._order);

  const llmNodes = nodes.filter((n) => n.llm && (n.llm.total_tokens !== null || n.llm.prompt_tokens !== null));
  const sum = (f: (l: LlmInfo) => number | null) => llmNodes.reduce((acc, n) => acc + (f(n.llm!) ?? 0), 0);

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
    llm_summary: {
      calls: nodes.filter((n) => n.llm).length,
      prompt_tokens: sum((l) => l.prompt_tokens),
      completion_tokens: sum((l) => l.completion_tokens),
      total_tokens: sum((l) => l.total_tokens),
    },
    n8n_url: opts.n8nUrl,
  };
}
