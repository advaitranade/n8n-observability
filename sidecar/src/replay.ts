/**
 * Replay: one AI step's prompt sent again to a model, through the Telescope Replay workflow in n8n. That
 * workflow is a webhook and one model call. An agent's tool definitions are passed to the model, but no tool is
 * ever run: the sidecar answers each tool call from the responses saved from the original run (agentReplay.ts).
 * A replay never runs the original workflow and never sends anything. API keys stay in n8n's credentials.
 */
import type { AgentCallRequest, ModelToolCall } from './agentReplay.js';
import type { SavedToolCall, ToolDefinition, ToolKind } from './tools.js';
import type { Inspection, InspectedNode } from './inspector.js';
import type { Review } from './types.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

export const REPLAY_PROVIDERS = ['openai', 'anthropic'] as const;
export type ReplayProvider = (typeof REPLAY_PROVIDERS)[number];

/** Where a replay's prompt came from: n8n's own copy of the run, or the masked copy saved with a review. */
export type ReplaySourceKind = 'n8n' | 'masked_copy';

export interface ReplaySource {
  execution_id: string;
  node_name: string;
  run_index: number;
  workflow_id: string | null;
  workflow_name: string | null;
  source: ReplaySourceKind;
  provider: ReplayProvider | null;
  model: string | null;
  system_prompt: string;
  user_prompt: string;
  original_answer: string | null;
  /** Tools the original AI step could call (names, or "tools" when only the answer shows a tool call). */
  original_tools: string[];
  notes: string[];
  /** When the step started (ms; null for a masked copy): finds the agent run it belongs to. */
  start_time: number | null;
  /** The tool calls saved from the original run, when there are any (set by the app). */
  tool_data?: ReplayToolData | null;
}

/** What a replay will answer tool calls with: the original run's saved calls (masked; never the hashes). */
export interface ReplayToolData {
  agent_node: string;
  agent_run: number;
  tools: Array<Omit<ToolDefinition, 'input_schema'> & { input_schema: Record<string, unknown>; effective_kind: ToolKind; kind_source: 'auto' | 'yours' }>;
  calls: Array<Pick<SavedToolCall, 'seq' | 'tool_name' | 'arguments' | 'response' | 'error' | 'approval' | 'truncated'>>;
  final_answer_tool: boolean;
  /** Model calls a replay of this step may make: its saved tool calls + 2, at most REPLAY_MAX_TOOL_STEPS. */
  estimated_calls: number;
}

export interface ReplayCall {
  provider: ReplayProvider;
  model: string;
  system_prompt: string;
  user_prompt: string;
  max_output_tokens: number;
}

export interface ReplayAnswer {
  answer: string | null;
  /** Tool calls the model asked for (version 2 of the template; never run by it). */
  tool_calls: ModelToolCall[];
  /** The template's version: 2 passes tools through; null for the first version. */
  template_version: number | null;
  /** The model the provider says answered, when it says. */
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  duration_ms: number;
  error: string | null;
}

export const MASKED_COPY_NOTE =
  'n8n no longer has this run, so this replay uses the masked copy saved with your review: masked values were sent as masks, not the original text.';

export const toolsNote = (tools: string[]): string =>
  `The original answer could use tools (${tools.join(', ')}); this replay called the model with no tools, so its answer may differ for that reason.`;

/** Roles in LangChain/n8n message lists: objects with role/type/id, or strings such as "System: ...\nHuman: ...". */
type Role = 'system' | 'user' | 'assistant' | 'tool';
interface Message {
  role: Role;
  text: string;
}

function roleOf(label: string): Role {
  if (/system/i.test(label)) {
    return 'system';
  }
  if (/tool|function/i.test(label)) {
    return 'tool';
  }
  if (/^(ai|assistant)|AIMessage/i.test(label)) {
    return 'assistant';
  }
  return 'user';
}

const LABEL = /^(?:\[(SystemMessage|HumanMessage|AIMessage|ToolMessage|FunctionMessage|system|human|user|ai|assistant|tool)\]|(System|Human|AI|Assistant|User|Tool|Function):)[ \t]?/gim;

/** Splits text labelled the way n8n stores chat prompts ("System: ...", "Human: ...", or "[system] ..."). */
export function splitLabelled(text: string): Message[] {
  const marks = [...text.matchAll(LABEL)];
  if (!marks.length || marks[0]!.index !== 0) {
    // text before the first label (or no label at all) is the user's
    const head = marks.length ? text.slice(0, marks[0]!.index) : text;
    const rest = marks.length ? splitLabelled(text.slice(marks[0]!.index)) : [];
    return [...(head.trim() ? [{ role: 'user' as Role, text: head.trim() }] : []), ...rest];
  }
  return marks.map((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1]!.index : text.length;
    return { role: roleOf(m[1] ?? m[2] ?? ''), text: text.slice(m.index! + m[0].length, end).trim() };
  });
}

function contentText(content: unknown): string | null {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts = content.map((c) => (typeof c === 'string' ? c : isObj(c) ? (str(c.text) ?? '') : '')).filter(Boolean);
    return parts.length ? parts.join('') : null;
  }
  return null;
}

function messagesOf(list: unknown[]): Message[] {
  const out: Message[] = [];
  for (const m of list) {
    if (typeof m === 'string') {
      out.push(...splitLabelled(m));
      continue;
    }
    if (!isObj(m)) {
      continue;
    }
    const lcId = Array.isArray(m.id) ? str(m.id[m.id.length - 1]) : null;
    const label = str(m.role) ?? lcId ?? (m.type !== 'constructor' ? str(m.type) : null) ?? (isObj(m.kwargs) ? str(m.kwargs.role) : null) ?? 'user';
    const text = contentText(m.content ?? (isObj(m.kwargs) ? m.kwargs.content : undefined) ?? m.text);
    if (text !== null) {
      out.push({ role: roleOf(label), text });
    }
  }
  return out;
}

/** The first `messages`/`prompts` list found in a node's input items. */
function findMessages(root: unknown, depth = 8): Message[] | null {
  const seen = new Set<unknown>();
  const walk = (v: unknown, d: number): Message[] | null => {
    if (d < 0 || v === null || typeof v !== 'object' || seen.has(v)) {
      return null;
    }
    seen.add(v);
    if (Array.isArray(v)) {
      for (const x of v.slice(0, 50)) {
        const r = walk(x, d - 1);
        if (r) {
          return r;
        }
      }
      return null;
    }
    for (const [k, val] of Object.entries(v as Obj)) {
      if ((k === 'messages' || k === 'prompts') && Array.isArray(val)) {
        const msgs = messagesOf(val);
        if (msgs.length) {
          return msgs;
        }
      }
    }
    for (const val of Object.values(v as Obj)) {
      const r = walk(val, d - 1);
      if (r) {
        return r;
      }
    }
    return null;
  };
  return walk(root, depth);
}

/** System prompt, and everything else as the user prompt (labelled when it is a conversation). */
export function promptsOf(messages: Message[]): { system_prompt: string; user_prompt: string } {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.text);
  const rest = messages.filter((m) => m.role !== 'system');
  const conversation = rest.length > 1 || rest.some((m) => m.role !== 'user');
  const label: Record<Role, string> = { system: 'System', user: 'Human', assistant: 'AI', tool: 'Tool' };
  return {
    system_prompt: system.join('\n\n'),
    user_prompt: conversation ? rest.map((m) => `${label[m.role]}: ${m.text}`).join('\n\n') : (rest[0]?.text ?? ''),
  };
}

/**
 * The agent's input, for an agent replay: the prompt up to its last Human message. A model call later in the run
 * (the agent resumed after an approval, or looped) carries the original's AI and tool turns after it; an agent
 * replay makes its own turns, so those are left out. Memory turns before the last Human message are kept.
 */
export function agentInput(userPrompt: string): { user_prompt: string; dropped: number } {
  const messages = splitLabelled(userPrompt);
  let last = -1;
  messages.forEach((m, i) => {
    if (m.role === 'user') {
      last = i;
    }
  });
  const dropped = last < 0 ? 0 : messages.length - 1 - last;
  if (dropped === 0) {
    return { user_prompt: userPrompt, dropped: 0 };
  }
  return { user_prompt: promptsOf(messages.slice(0, last + 1)).user_prompt, dropped };
}

export function providerOf(nodeType: string | null | undefined, model: string | null | undefined): ReplayProvider | null {
  if (nodeType && /anthropic/i.test(nodeType)) {
    return 'anthropic';
  }
  if (nodeType && /openai/i.test(nodeType)) {
    return 'openai';
  }
  if (model && /^claude/i.test(model)) {
    return 'anthropic';
  }
  if (model && /^(gpt|o\d|chatgpt|text-davinci)/i.test(model)) {
    return 'openai';
  }
  return null;
}

/** `connections` as target node -> [{from, type}] for the ai_* links. */
function aiLinks(workflow: Obj | null): Array<{ from: string; to: string; type: string }> {
  const out: Array<{ from: string; to: string; type: string }> = [];
  const connections = isObj(workflow?.connections) ? workflow.connections : {};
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
          out.push({ from, to: c.node, type });
        }
      }
    }
  }
  return out;
}

/** Whether an answer shows a tool call (OpenAI tool_calls, an agent's intermediateSteps, Anthropic tool_use). */
function showsToolCall(root: unknown, depth = 8): boolean {
  const seen = new Set<unknown>();
  const walk = (v: unknown, d: number): boolean => {
    if (d < 0 || v === null || typeof v !== 'object' || seen.has(v)) {
      return false;
    }
    seen.add(v);
    if (Array.isArray(v)) {
      return v.slice(0, 50).some((x) => walk(x, d - 1));
    }
    const o = v as Obj;
    if ((Array.isArray(o.tool_calls) && o.tool_calls.length > 0) || (Array.isArray(o.intermediateSteps) && o.intermediateSteps.length > 0)) {
      return true;
    }
    if (o.type === 'tool_use') {
      return true;
    }
    return Object.values(o).some((x) => walk(x, d - 1));
  };
  return walk(root, depth);
}

/**
 * The prompt, model and tools of one AI step, from n8n's copy of the run. An agent's system and user
 * messages are read from its model node's input when the agent's own input has only the user's text.
 */
export function sourceFromInspection(inspection: Inspection, workflow: Obj | null, nodeName: string, runIndex: number): ReplaySource | null {
  const node = inspection.nodes.find((n) => n.name === nodeName && n.run_index === runIndex);
  if (!node?.llm) {
    return null;
  }
  const wfNodes = new Map<string, Obj>(arr(workflow?.nodes).filter(isObj).filter((n) => typeof n.name === 'string').map((n) => [n.name as string, n]));
  const links = aiLinks(workflow);
  // the agent or chain this step belongs to: itself, or the node its model output feeds
  const parent = links.find((l) => l.from === node.name && l.type === 'ai_languageModel')?.to ?? node.name;
  const modelNodeNames = links.filter((l) => l.to === parent && l.type === 'ai_languageModel').map((l) => l.from);
  const modelRun = (): InspectedNode | undefined => {
    if (node.name !== parent) {
      return undefined;
    }
    const runs = inspection.nodes.filter((n) => modelNodeNames.includes(n.name));
    // the first model call made during this run of the agent: it has the agent's system and user messages
    const from = node.start_time;
    const served = from === null ? undefined : runs.find((n) => n.start_time !== null && n.start_time >= from);
    return served ?? runs[0];
  };

  let messages = findMessages(node.input);
  const sub = messages ? undefined : modelRun();
  if (!messages && sub) {
    messages = findMessages(sub.input);
  }
  let { system_prompt, user_prompt } = messages ? promptsOf(messages) : { system_prompt: '', user_prompt: node.llm.prompt ?? '' };
  if (!system_prompt) {
    const opts = isObj(wfNodes.get(parent)?.parameters) ? (wfNodes.get(parent)!.parameters as Obj).options : null;
    const fromParams = isObj(opts) ? str(opts.systemMessage) : null;
    if (fromParams && !fromParams.startsWith('=')) {
      system_prompt = fromParams;
    }
  }
  if (!user_prompt && node.llm.prompt) {
    user_prompt = node.llm.prompt;
  }

  const model = node.llm.model ?? sub?.llm?.model ?? null;
  const modelType = sub?.type ?? (node.name !== parent ? node.type : (modelNodeNames.map((n) => str(wfNodes.get(n)?.type)).find(Boolean) ?? node.type));
  const connected = links.filter((l) => l.to === parent && l.type === 'ai_tool').map((l) => l.from);
  const tools = connected.length ? connected : showsToolCall(node.output) ? ['tools'] : [];

  const notes = tools.length ? [toolsNote(tools)] : [];
  return {
    execution_id: inspection.execution.id,
    node_name: nodeName,
    run_index: runIndex,
    workflow_id: inspection.execution.workflow_id,
    workflow_name: inspection.execution.workflow_name,
    source: 'n8n',
    provider: providerOf(modelType, model),
    model,
    system_prompt,
    user_prompt,
    original_answer: node.llm.response,
    original_tools: tools,
    notes,
    start_time: node.start_time,
  };
}

/** The masked copy saved with a review, when n8n no longer has the run. */
export function sourceFromReview(review: Review): ReplaySource {
  const { system_prompt, user_prompt } = review.prompt ? promptsOf(splitLabelled(review.prompt)) : { system_prompt: '', user_prompt: '' };
  return {
    execution_id: review.execution_id,
    node_name: review.node_name,
    run_index: review.run_index,
    workflow_id: review.workflow_id,
    workflow_name: review.workflow_name,
    source: 'masked_copy',
    provider: providerOf(null, review.model),
    model: review.model,
    system_prompt,
    user_prompt,
    original_answer: review.answer,
    original_tools: [],
    notes: [MASKED_COPY_NOTE],
    start_time: null,
  };
}

/** Calls the Telescope Replay webhook once. Network errors and error answers come back in `error`, never thrown. */
export async function callReplayWebhook(
  opts: { url: string; token: string; timeoutMs: number; fetchImpl?: typeof fetch },
  call: ReplayCall | AgentCallRequest
): Promise<ReplayAnswer> {
  const doFetch = opts.fetchImpl ?? fetch;
  const started = Date.now();
  const done = (a: Omit<ReplayAnswer, 'duration_ms'>): ReplayAnswer => ({ ...a, duration_ms: Date.now() - started });
  const failed = (error: string) => done({ answer: null, tool_calls: [], template_version: null, model: null, input_tokens: null, output_tokens: null, error });
  let res: Response;
  try {
    res = await doFetch(opts.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'X-Replay-Token': opts.token },
      body: JSON.stringify(call),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return failed(timedOut ? `No answer from the Replay webhook within ${Math.round(opts.timeoutMs / 1000)} s` : 'Cannot reach the Replay webhook (REPLAY_WEBHOOK_URL)');
  }
  const text = await res.text().catch(() => '');
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const b = Array.isArray(body) ? body[0] : body;
  const o = isObj(b) ? b : {};
  const error = str(o.error) ?? (isObj(o.error) ? (str(o.error.message) ?? 'The model returned an error') : null);
  if (!res.ok) {
    const why = res.status === 401 || res.status === 403 ? ': check REPLAY_WEBHOOK_TOKEN against the webhook\'s Header Auth credential' : res.status === 404 ? ': is the Telescope Replay workflow published?' : '';
    return failed(error ?? `The Replay webhook answered HTTP ${res.status}${why}`);
  }
  if (!isObj(b)) {
    return failed('The Replay webhook did not answer with JSON: is it the Telescope Replay template?');
  }
  const toolCalls: ModelToolCall[] = arr(o.tool_calls)
    .filter(isObj)
    .map((c, i) => {
      let args: unknown = c.arguments ?? {};
      if (typeof args === 'string') {
        try {
          args = args.trim() ? JSON.parse(args) : {};
        } catch {
          // not JSON: compared as given, so it matches nothing saved
        }
      }
      return { id: str(c.id) ?? `call_${i + 1}`, name: str(c.name) ?? '', arguments: args };
    })
    .filter((c) => c.name);
  const answered = typeof o.answer === 'string' || toolCalls.length > 0;
  return done({
    answer: typeof o.answer === 'string' ? o.answer : null,
    tool_calls: toolCalls,
    template_version: num(o.template_version),
    model: str(o.model),
    input_tokens: num(o.input_tokens),
    output_tokens: num(o.output_tokens),
    error: error ?? (answered ? null : 'The Replay webhook answered without an answer'),
  });
}
