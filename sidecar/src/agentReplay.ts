/**
 * Agent replay: a model is given the original agent's tool definitions, and each tool call it makes is
 * answered with the response the real tool gave in the original run. No tool ever runs: the sidecar runs the
 * loop, the Telescope Replay workflow only passes the messages and tool definitions to the model's API.
 *
 * Matching a call with a saved one:
 *  - the same tool; a read tool's calls in any order, a write tool's (sends or changes something) in order;
 *  - every argument the same (compared by keyed hash). A write tool's free text (subject, body, notes) may
 *    differ: the saved response is returned and both drafts are shown; a different recipient or record is not
 *    a match. A value the model gives only masked ("[email]") is accepted and labelled "not verified".
 * A call with no saved response is never made up: the model is told "no saved response" and the replay is
 * marked diverged.
 */
import { MASKS } from './privacy.js';
import {
  FINAL_ANSWER_TOOL,
  emailsIn,
  hashValue,
  leaves,
  maskValue,
  type HashKey,
  type SavedToolCall,
  type ToolDefinition,
  type ToolKind,
} from './tools.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export const NO_SAVED_RESPONSE = 'no saved response: the original run made no such call, so a replay cannot answer it (no tool is ever run)';

export type CallStatus = 'matched' | 'draft_differs' | 'no_saved_response' | 'final_answer';

export interface ReplayToolCall {
  /** Which model call asked for it (1 = the first). */
  step: number;
  tool_name: string;
  /** The model's arguments (masked when saved). */
  arguments: unknown;
  status: CallStatus;
  kind: ToolKind | null;
  /** The original call answered with, and its arguments (masked). */
  original_seq: number | null;
  original_arguments: unknown;
  /** Why there was no saved response. */
  reason: string | null;
  /** A write tool: the call is shown as "would have called"; it never ran. */
  would_have_called: boolean;
  /** The saved response was a person's approval or rejection of the original draft, not of this one. */
  assumed: boolean;
  /** Arguments accepted on their mask alone (e.g. "recipient not verified"). */
  not_verified: string[];
  /** A write tool's text that differs: this replay's and the original, side by side. */
  drafts: Array<{ path: string; replay: string; original: string }>;
}

export interface MatchResult {
  call: SavedToolCall | null;
  status: CallStatus;
  reason: string | null;
  not_verified: string[];
  drafts: Array<{ path: string; replay: string; original: string }>;
  assumed: boolean;
}

/** Argument names whose value is free text a model words its own way. */
const TEXT_FIELD = /(^|[._-])(subject|body|message|text|content|html|notes?|comment|description|draft|input|prompt|summary|reply|title|caption|markdown)$/i;
const lastKey = (p: string) => p.replace(/\[\d+\]$/g, '').split('.').pop() ?? p;
export const isTextPath = (p: string) => TEXT_FIELD.test(lastKey(p));
const MASK_TOKEN = new RegExp([MASKS.email, MASKS.phone, MASKS.card, MASKS.secret].map((m) => m.replace(/[[\]]/g, '\\$&')).join('|'));
const hasMask = (v: unknown) => typeof v === 'string' && MASK_TOKEN.test(v);
const asText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

/** Compares a model's arguments with a saved call's. */
function compare(saved: SavedToolCall, args: unknown, kind: ToolKind, key: HashKey, maskFields: string[]): MatchResult {
  const result: MatchResult = { call: saved, status: 'matched', reason: null, not_verified: [], drafts: [], assumed: false };
  const mine = leaves(args);
  const theirs = saved.arguments === null ? new Map<string, unknown>() : leaves(saved.arguments);
  const hashed = saved.key_id === key.id;
  const paths = [...new Set([...Object.keys(saved.arg_hashes), ...mine.keys()])].sort();
  const fail = (reason: string): MatchResult => ({ ...result, call: null, status: 'no_saved_response', reason });
  for (const p of paths) {
    const has = mine.has(p);
    const had = p in saved.arg_hashes;
    const text = kind === 'write' && isTextPath(p);
    if (!has || !had) {
      if (text) {
        result.drafts.push({ path: p, replay: has ? asText(mine.get(p)) : '', original: had ? asText(theirs.get(p) ?? '') : '' });
        continue;
      }
      return fail(has ? `argument ${p} was not in the original call` : `argument ${p} of the original call is missing`);
    }
    const v = mine.get(p);
    if (hashed && hashValue(key, v) === saved.arg_hashes[p]) {
      continue;
    }
    // only the mask is known (the prompt it saw was masked): the same mask is accepted, not verified
    const maskedMine = maskValue(v, maskFields, Number.MAX_SAFE_INTEGER).value;
    if (hasMask(v) || !hashed) {
      if (JSON.stringify(maskedMine) === JSON.stringify(theirs.get(p))) {
        result.not_verified.push(p);
        continue;
      }
    }
    if (!text) {
      return fail(`a different ${lastKey(p)} (${p}) than the original call`);
    }
    // a draft's text may differ, its recipients may not
    const emails = emailsIn(asText(v));
    const before = saved.email_hashes[p] ?? [];
    if (emails.length || before.length) {
      const now = emails.map((e) => hashValue(key, e)).sort();
      if (!hashed || (hasMask(v) && now.length < before.length)) {
        result.not_verified.push(p);
      } else if (JSON.stringify(now) !== JSON.stringify(before)) {
        return fail(`a different recipient in ${lastKey(p)} (${p}) than the original call`);
      }
    }
    result.drafts.push({ path: p, replay: asText(maskedMine), original: asText(theirs.get(p) ?? '') });
  }
  if (result.drafts.length) {
    result.status = 'draft_differs';
  }
  result.assumed = saved.approval !== null && (result.drafts.length > 0 || result.not_verified.length > 0);
  return result;
}

/** The saved call that answers a model's call, or why there is none. `used` holds the saved calls already given. */
export function matchToolCall(
  saved: SavedToolCall[],
  used: Set<number>,
  call: { name: string; arguments: unknown },
  kind: ToolKind,
  key: HashKey,
  maskFields: string[] = []
): MatchResult {
  const left = saved.filter((c) => c.tool_name === call.name && !used.has(c.seq)).sort((a, b) => a.seq - b.seq);
  const none = (reason: string): MatchResult => ({ call: null, status: 'no_saved_response', reason, not_verified: [], drafts: [], assumed: false });
  if (!left.length) {
    return none(saved.some((c) => c.tool_name === call.name) ? `the original run called ${call.name} fewer times` : `the original run never called ${call.name}`);
  }
  if (kind === 'write') {
    // actions keep their order: the next call of this tool
    return compare(left[0]!, call.arguments, kind, key, maskFields);
  }
  let first: MatchResult | null = null;
  for (const c of left) {
    const r = compare(c, call.arguments, kind, key, maskFields);
    if (r.call) {
      return r;
    }
    first ??= r;
  }
  return first!;
}

/** The text a saved call's response is given to the model as: the same bytes for every model. */
export function responseText(c: SavedToolCall): string {
  if (c.error !== null) {
    return JSON.stringify({ error: c.error });
  }
  return typeof c.response === 'string' ? c.response : JSON.stringify(c.response ?? null);
}

// ------------------------------------------------------------------------------------------ the model calls

export type Provider = 'openai' | 'anthropic';

/** What the sidecar sends the Telescope Replay webhook (version 2): provider-shaped messages and tools. */
export interface AgentCallRequest {
  version: 2;
  provider: Provider;
  model: string;
  max_output_tokens: number;
  system_prompt: string;
  messages: Obj[];
  tools: Obj[];
}

export interface ModelToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface AgentAnswer {
  answer: string | null;
  tool_calls: ModelToolCall[];
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  error: string | null;
  /** 2 for the template that passes tools through; older templates give none. */
  template_version: number | null;
}

function toolsFor(provider: Provider, tools: Array<{ name: string; description: string; input_schema: Obj }>): Obj[] {
  return provider === 'openai'
    ? tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }))
    : tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
}

function assistantTurn(provider: Provider, a: AgentAnswer): Obj {
  if (provider === 'openai') {
    return {
      role: 'assistant',
      content: a.answer ?? null,
      tool_calls: a.tool_calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}) } })),
    };
  }
  return {
    role: 'assistant',
    content: [...(a.answer ? [{ type: 'text', text: a.answer }] : []), ...a.tool_calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: isObj(c.arguments) ? c.arguments : {} }))],
  };
}

/** The tool results of one model turn: one message each (OpenAI), or one message with all of them (Anthropic). */
function resultTurns(provider: Provider, results: Array<{ id: string; text: string; error: boolean }>): Obj[] {
  if (provider === 'openai') {
    return results.map((r) => ({ role: 'tool', tool_call_id: r.id, content: r.text }));
  }
  return [{ role: 'user', content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.text, ...(r.error ? { is_error: true } : {}) })) }];
}

export interface AgentReplayInput {
  call: (req: AgentCallRequest) => Promise<AgentAnswer>;
  provider: Provider;
  model: string;
  system_prompt: string;
  user_prompt: string;
  tools: ToolDefinition[];
  /** The label each tool counts as (automatic, or your override). */
  kindOf: (tool: ToolDefinition) => ToolKind;
  saved: SavedToolCall[];
  output_schema: Obj | null;
  key: HashKey;
  maskFields: string[];
  /** Most model calls this replay may make. */
  max_calls: number;
  max_output_tokens: number;
}

export type AgentReplayStatus = 'answered' | 'diverged' | 'limit' | 'error';

export interface AgentReplayResult {
  status: AgentReplayStatus;
  answer: string | null;
  error: string | null;
  answer_model: string | null;
  model_calls: number;
  input_tokens: number | null;
  output_tokens: number | null;
  tool_calls: ReplayToolCall[];
  /** The exact text each tool result was given as, in order (the same for every model given the same calls). */
  responses_given: string[];
}

const add = (a: number | null, b: number | null) => (b === null ? a : (a ?? 0) + b);

/** Runs one agent replay: model calls, each tool call answered from the saved responses, until an answer or the limit. */
export async function runAgentReplay(p: AgentReplayInput): Promise<AgentReplayResult> {
  const defs = [...p.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }))];
  if (p.output_schema) {
    defs.push({ name: FINAL_ANSWER_TOOL, description: 'Use this tool to give your final answer, in the required format.', input_schema: p.output_schema });
  }
  const byName = new Map(p.tools.map((t) => [t.name, t]));
  const messages: Obj[] = p.provider === 'openai' ? [...(p.system_prompt ? [{ role: 'system', content: p.system_prompt }] : []), { role: 'user', content: p.user_prompt }] : [{ role: 'user', content: p.user_prompt }];
  const out: AgentReplayResult = { status: 'answered', answer: null, error: null, answer_model: null, model_calls: 0, input_tokens: null, output_tokens: null, tool_calls: [], responses_given: [] };
  const used = new Set<number>();
  let diverged = false;
  while (out.model_calls < p.max_calls) {
    const a = await p.call({ version: 2, provider: p.provider, model: p.model, max_output_tokens: p.max_output_tokens, system_prompt: p.system_prompt, messages, tools: toolsFor(p.provider, defs) });
    out.model_calls++;
    out.input_tokens = add(out.input_tokens, a.input_tokens);
    out.output_tokens = add(out.output_tokens, a.output_tokens);
    out.answer_model = a.model ?? out.answer_model;
    if (a.error !== null) {
      return { ...out, status: 'error', error: a.error };
    }
    if (a.template_version === null || a.template_version < 2) {
      return {
        ...out,
        status: 'error',
        error: 'The Telescope Replay workflow in n8n is an older version that cannot pass tools: re-import n8n-templates/telescope-replay.json to replay agents with their saved tool responses.',
      };
    }
    if (!a.tool_calls.length) {
      out.answer = a.answer;
      return { ...out, status: diverged ? 'diverged' : 'answered' };
    }
    const final = a.tool_calls.find((c) => c.name === FINAL_ANSWER_TOOL);
    const results: Array<{ id: string; text: string; error: boolean }> = [];
    for (const c of a.tool_calls) {
      const shown = maskValue(c.arguments, p.maskFields, 64 * 1024).value;
      if (c.name === FINAL_ANSWER_TOOL) {
        out.tool_calls.push({ step: out.model_calls, tool_name: c.name, arguments: shown, status: 'final_answer', kind: null, original_seq: null, original_arguments: null, reason: null, would_have_called: false, assumed: false, not_verified: [], drafts: [] });
        continue;
      }
      const def = byName.get(c.name);
      const kind = def ? p.kindOf(def) : null;
      const m = def ? matchToolCall(p.saved, used, c, kind!, p.key, p.maskFields) : { call: null, status: 'no_saved_response' as const, reason: `${c.name} is not a tool of this agent`, not_verified: [], drafts: [], assumed: false };
      if (m.call) {
        used.add(m.call.seq);
      } else {
        diverged = true;
      }
      const text = m.call ? responseText(m.call) : NO_SAVED_RESPONSE;
      results.push({ id: c.id, text, error: !m.call || m.call.error !== null });
      out.responses_given.push(text);
      out.tool_calls.push({
        step: out.model_calls,
        tool_name: c.name,
        arguments: shown,
        status: m.status,
        kind,
        original_seq: m.call?.seq ?? null,
        original_arguments: m.call?.arguments ?? null,
        reason: m.reason,
        would_have_called: kind === 'write',
        assumed: m.assumed,
        not_verified: m.not_verified,
        drafts: m.drafts,
      });
    }
    if (final) {
      const args = final.arguments;
      out.answer = isObj(args) && 'output' in args ? JSON.stringify(args.output) : typeof args === 'string' ? args : JSON.stringify(args);
      return { ...out, status: diverged ? 'diverged' : 'answered' };
    }
    messages.push(assistantTurn(p.provider, a), ...resultTurns(p.provider, results));
  }
  return { ...out, status: 'limit', error: `Stopped at ${p.max_calls} model calls without a final answer (the limit for this replay).` };
}

/** Model calls a replay of this agent run may make: its original tool calls + 2, at most maxSteps. */
export const estimateCalls = (savedCalls: number, maxSteps: number) => Math.max(1, Math.min(savedCalls + 2, maxSteps));
