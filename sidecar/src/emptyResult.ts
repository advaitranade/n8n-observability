import { nodesOf } from './workflows.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export const EMPTY_RESULT_TAG = 'empty_result';

/** One empty step of a successful run. */
export interface EmptyFinding {
  node: string;
  /** ai: an AI step answered nothing; result: the workflow's final result is empty. */
  check: 'ai' | 'result';
  reason: 'no items' | 'blank answer' | 'empty output' | 'did not run';
}

/** EMPTY_RESULT_WORKFLOWS entries: a workflow (id or name), optionally with its result node after "=". */
export interface ResultWorkflow {
  workflow: string;
  node: string | null;
}

export function parseResultWorkflows(value: string | undefined): ResultWorkflow[] {
  return (value ?? '')
    .split(',')
    .map((entry) => {
      const i = entry.indexOf('=');
      const workflow = (i === -1 ? entry : entry.slice(0, i)).trim();
      const node = i === -1 ? '' : entry.slice(i + 1).trim();
      return { workflow, node: node || null };
    })
    .filter((e) => e.workflow);
}

/**
 * Empty: null, blank text, [] or {}, and arrays or objects holding only empty values. 0 and false are values.
 */
export function isEmptyValue(v: unknown, depth = 0): boolean {
  if (v === null || v === undefined) {
    return true;
  }
  if (typeof v === 'string') {
    return v.trim() === '';
  }
  if (depth > 20) {
    return false;
  }
  if (Array.isArray(v)) {
    return v.every((x) => isEmptyValue(x, depth + 1));
  }
  if (isObj(v)) {
    return Object.values(v).every((x) => isEmptyValue(x, depth + 1));
  }
  return false; // numbers (0 included), booleans (false included)
}

/** An n8n item is empty when its json is empty and it carries no binary file. */
function isEmptyItem(item: unknown): boolean {
  if (!isObj(item)) {
    return isEmptyValue(item);
  }
  if (isObj(item.binary) && Object.keys(item.binary).length > 0) {
    return false;
  }
  return isEmptyValue('json' in item ? item.json : item);
}

/** Root AI nodes that answer with text (agents, chains, model nodes). Routers such as the text classifier are left out. */
const AI_STEP_TYPE =
  /^(?:@n8n\/n8n-nodes-langchain|n8n-nodes-base)\.(?:agent|chainLlm|chainRetrievalQa|chainSummarization|informationExtractor|openAi|anthropic|googleGemini|mistralAi|ollama|perplexity|deepSeek|groq|xAiGrok|openRouter)$/i;

export const isAiStepType = (type: unknown): boolean => typeof type === 'string' && AI_STEP_TYPE.test(type);

/** Fields AI nodes put their answer in, by node: agent `output`, chains `text`, OpenAI `message.content`... */
const ANSWER_KEYS = ['output', 'text', 'response', 'content', 'message', 'choices', 'answer', 'result'];

function unwrapAnswer(v: unknown, depth = 0): unknown {
  if (depth > 5) {
    return v;
  }
  if (isObj(v)) {
    for (const k of ['content', 'text', 'message']) {
      if (k in v) {
        return unwrapAnswer(v[k], depth + 1);
      }
    }
    return v;
  }
  // [{type:'text', text:''}], [{message:{content:''}}]: the text parts only; tool calls and other parts are an answer
  if (Array.isArray(v) && v.length && v.every((x) => isObj(x) && ('text' in x || 'content' in x || 'message' in x))) {
    return v.map((x) => unwrapAnswer(x, depth + 1));
  }
  return v;
}

export function answerOf(json: unknown): unknown {
  if (!isObj(json)) {
    return json;
  }
  for (const k of ANSWER_KEYS) {
    if (k in json) {
      return unwrapAnswer(json[k]);
    }
  }
  return json;
}

interface Run {
  startTime: number;
  executionIndex: number;
  error: boolean;
  /** Items of every main output. */
  items: unknown[];
  hasMain: boolean;
}

function runsOf(runData: Obj, node: string): Run[] {
  return arr(runData[node])
    .filter(isObj)
    .map((r) => {
      const data = isObj(r.data) ? r.data : {};
      const main = arr(data.main);
      return {
        startTime: Number(r.startTime ?? 0) || 0,
        executionIndex: Number(r.executionIndex ?? 0) || 0,
        error: r.error !== undefined && r.error !== null,
        items: main.flatMap((branch) => arr(branch)),
        hasMain: Array.isArray(data.main),
      };
    });
}

/** Main-connection successors of a node, in output then connection order. */
function successors(connections: Obj, node: string): string[] {
  const c = isObj(connections[node]) ? (connections[node] as Obj) : {};
  return arr(c.main).flatMap((branch) => arr(branch).filter(isObj).map((t) => String(t.node ?? '')).filter(Boolean));
}

/**
 * The last node on the path the run took: from the trigger, follow the first successor that ran, stepping over
 * telemetry nodes, until no successor ran. A step that output no items stops the path there, so it is the result.
 */
export function lastMainNode(runData: Obj, wf: unknown, telemetry: Set<string>): string | null {
  if (!isObj(wf) || !isObj(wf.connections)) {
    return null; // without the workflow's connections there is no path to follow
  }
  const connections = wf.connections;
  const ran = new Set(Object.keys(runData).filter((n) => runsOf(runData, n).length > 0 && !telemetry.has(n)));
  if (!ran.size) {
    return null;
  }
  const incoming = new Set<string>();
  for (const from of Object.keys(connections)) {
    if (ran.has(from)) {
      successors(connections, from).forEach((t) => incoming.add(t));
    }
  }
  const first = (n: string) => runsOf(runData, n)[0]!;
  const starts = [...ran].filter((n) => !incoming.has(n));
  const pool = starts.length ? starts : [...ran];
  let cur = pool.sort((a, b) => first(a).startTime - first(b).startTime || first(a).executionIndex - first(b).executionIndex)[0]!;
  const visited = new Set([cur]);
  // successors that ran, looking through telemetry nodes to whatever they lead to
  const next = (n: string, seen = new Set<string>()): string | undefined => {
    for (const s of successors(connections, n)) {
      if (seen.has(s)) {
        continue;
      }
      seen.add(s);
      if (telemetry.has(s)) {
        const through = next(s, seen);
        if (through) {
          return through;
        }
      } else if (ran.has(s) && !visited.has(s)) {
        return s;
      }
    }
    return undefined;
  };
  for (let step = 0; step < 1000; step++) {
    const n = next(cur);
    if (!n) {
      break;
    }
    visited.add(n);
    cur = n;
  }
  return cur;
}

export interface EmptyCheckOptions {
  /** Telemetry nodes of the workflow (never a result, never checked). */
  telemetry: Set<string>;
  /** undefined: the workflow is not listed, so its final result is not checked. null: listed, use the last main node. */
  resultNode?: string | null;
}

/**
 * Empty steps of a successful execution (GET /executions/:id?includeData=true). Every AI step is checked; the
 * final result only when `resultNode` is set (the workflow is listed in EMPTY_RESULT_WORKFLOWS).
 */
export function findEmptyResults(execution: Obj, wf: unknown, opts: EmptyCheckOptions): EmptyFinding[] {
  const data = isObj(execution.data) ? execution.data : {};
  const resultData = isObj(data.resultData) ? data.resultData : {};
  const runData = isObj(resultData.runData) ? resultData.runData : {};
  const types = new Map(nodesOf(wf).map((n) => [String(n.name ?? ''), n.type]));
  const findings: EmptyFinding[] = [];

  for (const node of Object.keys(runData)) {
    if (opts.telemetry.has(node) || !isAiStepType(types.get(node))) {
      continue;
    }
    const runs = runsOf(runData, node).filter((r) => !r.error && r.hasMain);
    if (runs.some((r) => r.items.length === 0)) {
      findings.push({ node, check: 'ai', reason: 'no items' });
    } else if (runs.some((r) => r.items.some((item) => isEmptyValue(answerOf(isObj(item) && 'json' in item ? item.json : item))))) {
      findings.push({ node, check: 'ai', reason: 'blank answer' });
    }
  }

  if (opts.resultNode !== undefined) {
    const node = opts.resultNode ?? lastMainNode(runData, wf, opts.telemetry);
    // a configured name that is not in this workflow (renamed, typo) is not a finding
    const known = node !== null && (types.has(node) || node in runData);
    if (node && known && !opts.telemetry.has(node)) {
      const runs = runsOf(runData, node).filter((r) => !r.error);
      const last = runs[runs.length - 1];
      if (!last) {
        findings.push({ node, check: 'result', reason: 'did not run' });
      } else if (last.items.length === 0) {
        findings.push({ node, check: 'result', reason: 'no items' });
      } else if (last.items.every(isEmptyItem)) {
        findings.push({ node, check: 'result', reason: 'empty output' });
      }
    }
  }
  return findings;
}
