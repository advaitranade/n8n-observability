/**
 * Tool calls of AI agents, saved from the original run so a replay can answer a model's tool calls with the
 * responses the real tools gave, and never run a tool.
 *
 * n8n records each tool call as a run of the tool's node (connection ai_tool): its arguments in inputOverride
 * and its response, or error, in data. It does not record the tool definitions it sent the model, so those are
 * rebuilt from the workflow: the node's description, its $fromAI() fields, a sub-workflow tool's input schema,
 * and failing those the argument names seen in the run.
 *
 * Arguments and responses are saved masked (as prompts are). Each original argument value, and each email
 * address inside a text argument, is also saved as a keyed hash (HMAC-SHA256) so a replay's arguments can be
 * compared with the originals without keeping them: two different addresses give the same mask but different
 * hashes. The key stays on the server.
 */
import { createHmac, createHash, randomBytes } from 'node:crypto';
import { maskText } from './privacy.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export type ToolKind = 'read' | 'write';

export interface ToolDefinition {
  /** The name the model sees (n8n's: the node name with other characters as "_", at most 64). */
  name: string;
  node_name: string;
  node_type: string | null;
  description: string;
  input_schema: Obj;
  /** n8n: from the node's own settings ($fromAI fields, a sub-workflow's inputs). rebuilt: from the arguments seen. */
  schema_source: 'n8n' | 'rebuilt';
  /** What the automatic label says; an override per tool wins (see effective kind). */
  kind: ToolKind;
  /** Why it is labelled so. */
  kind_reason: string;
}

export interface SavedToolCall {
  seq: number;
  tool_name: string;
  node_name: string;
  /** Masked arguments, as saved. */
  arguments: unknown;
  /** Keyed hash of each original argument value, by JSON path (e.g. "$.to"). */
  arg_hashes: Record<string, string>;
  /** Keyed hashes of the email addresses inside each original text argument, by JSON path. */
  email_hashes: Record<string, string[]>;
  /** Masked response, or null when the tool failed. */
  response: unknown;
  error: string | null;
  /** The arguments or the response were cut at the size limit. */
  truncated: boolean;
  /** The response was a person's approval or rejection (n8n's human review tools). */
  approval: 'approved' | 'rejected' | null;
  /** Which key made the hashes: a call hashed with another key cannot be verified. */
  key_id: string;
}

/** One run of an agent: the tools it had, and the calls it made, in order. */
export interface AgentToolData {
  agent_node: string;
  agent_run: number;
  /** When the agent run started and ended (ms), to find the run a model step belongs to. */
  agent_start: number | null;
  agent_end: number | null;
  /** The agent's model nodes. */
  model_nodes: string[];
  tools: ToolDefinition[];
  /** Schema of n8n's "format_final_json_response" tool, when the agent has a structured output parser. */
  output_schema: Obj | null;
  calls: SavedToolCall[];
}

/** n8n's tool name for a node (packages/workflow/src/tool-helpers.ts). */
export function toolNameOf(nodeName: string): string {
  let name = nodeName.replace(/[^a-zA-Z0-9_-]+/g, '_');
  if (name.length > 64) {
    name = name.slice(0, 64);
    name = name.replace(/[_-]+$/, '') || name;
  }
  return name;
}

/** The tool n8n adds when an agent has a structured output parser: calling it gives the final answer. */
export const FINAL_ANSWER_TOOL = 'format_final_json_response';

/**
 * The saved agent run an AI step belongs to: the agent node's own run, or, for one of its model nodes, the
 * agent run it happened in (the only one, or by time).
 */
export function agentRunFor<T extends Pick<AgentToolData, 'agent_node' | 'agent_run' | 'agent_start' | 'agent_end' | 'model_nodes'>>(
  runs: T[],
  step: { node_name: string; run_index: number; start_time: number | null }
): T | null {
  const own = runs.find((r) => r.agent_node === step.node_name && r.agent_run === step.run_index);
  if (own) {
    return own;
  }
  const mine = runs.filter((r) => r.model_nodes.includes(step.node_name));
  if (mine.length <= 1) {
    return mine[0] ?? null;
  }
  if (step.start_time === null) {
    return null;
  }
  const t = step.start_time;
  const byEnd = [...mine].sort((a, b) => (a.agent_end ?? Infinity) - (b.agent_end ?? Infinity));
  return byEnd.find((r) => t <= (r.agent_end ?? Infinity)) ?? null;
}

// ------------------------------------------------------------------------------------------ the hash key

export interface HashKey {
  key: Buffer;
  /** A short id of the key (not the key): saved with each call's hashes. */
  id: string;
}

const HASH_KEY_META = 'tool_hash_key';

/** A key from its hex form (a new random one when there is none). */
export function hashKeyOf(hex?: string | null): HashKey {
  const key = hex && /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : randomBytes(32);
  return { key, id: createHash('sha256').update(key).digest('hex').slice(0, 12) };
}

/**
 * The key for the argument hashes, kept in the sidecar's database (sidecar_meta) and made on first use. It is
 * never logged and no API returns it.
 */
export async function loadHashKey(meta: { getMeta(k: string): Promise<string | null>; setMeta(k: string, v: string): Promise<void> }): Promise<HashKey> {
  const saved = await meta.getMeta(HASH_KEY_META);
  if (saved && /^[0-9a-f]{64}$/i.test(saved)) {
    return hashKeyOf(saved);
  }
  const k = hashKeyOf(null);
  await meta.setMeta(HASH_KEY_META, k.key.toString('hex'));
  return k;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

/** The form a value is hashed in: strings trimmed, an email address in lower case, anything else as JSON. */
function canonical(v: unknown): string {
  if (typeof v === 'string') {
    const t = v.trim();
    return /^[^\s@]+@[^\s@]+$/.test(t) ? t.toLowerCase() : t;
  }
  return JSON.stringify(v);
}

export const hashValue = (k: HashKey, v: unknown) => createHmac('sha256', k.key).update(canonical(v)).digest('hex');

/** Leaf values by JSON path: "$.to", "$.items[0].id". An empty object or array is a leaf. */
export function leaves(v: unknown, p = '$', out = new Map<string, unknown>()): Map<string, unknown> {
  if (Array.isArray(v) && v.length) {
    v.forEach((x, i) => leaves(x, `${p}[${i}]`, out));
  } else if (isObj(v) && Object.keys(v).length) {
    for (const [k, x] of Object.entries(v)) {
      leaves(x, `${p}.${k}`, out);
    }
  } else {
    out.set(p, v);
  }
  return out;
}

export const emailsIn = (text: string): string[] => [...new Set((text.match(EMAIL) ?? []).map((e) => e.toLowerCase()))].sort();

/** Hashes of each argument value, and of the email addresses inside text values. */
export function hashArguments(k: HashKey, args: unknown): { arg_hashes: Record<string, string>; email_hashes: Record<string, string[]> } {
  const arg_hashes: Record<string, string> = {};
  const email_hashes: Record<string, string[]> = {};
  for (const [p, v] of leaves(args)) {
    arg_hashes[p] = hashValue(k, v);
    if (typeof v === 'string') {
      const emails = emailsIn(v);
      if (emails.length) {
        email_hashes[p] = emails.map((e) => hashValue(k, e)).sort();
      }
    }
  }
  return { arg_hashes, email_hashes };
}

// ------------------------------------------------------------------------------------------ masking and size

/** Masks a JSON value as saved prompts are masked, and cuts it at maxBytes (the cut is marked). */
export function maskValue(v: unknown, maskFields: string[], maxBytes: number): { value: unknown; truncated: boolean } {
  if (v === undefined || v === null) {
    return { value: null, truncated: false };
  }
  const text = typeof v === 'string' ? v : JSON.stringify(v, null, 1);
  const masked = maskText(text, maskFields) ?? '';
  let value: unknown = masked;
  if (typeof v !== 'string') {
    try {
      value = JSON.parse(masked);
    } catch {
      value = masked;
    }
  }
  const size = Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value));
  if (size <= maxBytes) {
    return { value, truncated: false };
  }
  const flat = typeof value === 'string' ? value : JSON.stringify(value);
  return { value: `${Buffer.from(flat).subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '')}… [cut at ${maxBytes} of ${size} bytes]`, truncated: true };
}

// ------------------------------------------------------------------------------------------ read or write

const WRITE_TYPES =
  /gmail|email|smtp|outlook|slack|discord|telegram|whatsapp|twilio|teams|mattermost|salesforce|hubspot|netsuite|pipedrive|zoho|dynamics|freshdesk|zendesk|jira|asana|trello|notion|airtable|googlesheets|sheets|stripe|shopify|docusign|docuseal|sendgrid|mailchimp|mailgun|postgres|mysql|mongo|supabase|redis|dataTable|hitl/i;
const WRITE_OPERATION = /^(send|reply|create|update|upsert|delete|remove|post|insert|add|append|patch|move|archive|cancel|approve|submit|publish|share|invite|draft|set|write|clear|execute)/i;
const READ_OPERATION = /^(get|getall|get_all|list|read|search|find|lookup|fetch|query|retrieve|download|count|check)/i;

/** Whether a tool sends or changes something, from its node type and operation. */
export function autoKind(node: Obj | undefined): { kind: ToolKind; reason: string } {
  const type = str(node?.type) ?? '';
  const p = isObj(node?.parameters) ? node.parameters : {};
  const op = str(p.operation) ?? '';
  const method = (str(p.method) ?? 'GET').toUpperCase();
  if (/toolWorkflow|executeWorkflow/i.test(type)) {
    return { kind: 'write', reason: 'a sub-workflow: what it does is not visible, so it counts as sending or changing something' };
  }
  if (/httpRequest/i.test(type)) {
    return method === 'GET' || method === 'HEAD' ? { kind: 'read', reason: `an HTTP ${method} request` } : { kind: 'write', reason: `an HTTP ${method} request` };
  }
  if (/hitl/i.test(type)) {
    return { kind: 'write', reason: 'a human review step that sends a message and gates another tool' };
  }
  if (op && READ_OPERATION.test(op)) {
    return { kind: 'read', reason: `operation "${op}"` };
  }
  if (op && WRITE_OPERATION.test(op)) {
    return { kind: 'write', reason: `operation "${op}"` };
  }
  if (WRITE_TYPES.test(type)) {
    return { kind: 'write', reason: `a ${type.split('.').pop()} node${op ? ` (operation "${op}")` : ''}` };
  }
  return { kind: 'read', reason: 'nothing in its settings sends or changes data' };
}

// ------------------------------------------------------------------------------------------ definitions

const FROM_AI = /\$fromAI\(\s*(['"`])((?:(?!\1).)+)\1(?:\s*,\s*(['"`])((?:(?!\3).)*)\3)?(?:\s*,\s*(['"`])(\w+)\5)?/g;
const JSON_TYPES = new Set(['string', 'number', 'boolean', 'json', 'object', 'array', 'integer']);

function fromAiFields(v: unknown, out: Map<string, { description: string; type: string }>, depth = 0): void {
  if (depth > 12) {
    return;
  }
  if (typeof v === 'string') {
    for (const m of v.matchAll(FROM_AI)) {
      const type = (m[6] ?? 'string').toLowerCase();
      out.set(m[2]!, { description: m[4] ?? '', type: JSON_TYPES.has(type) ? (type === 'json' ? 'object' : type) : 'string' });
    }
  } else if (Array.isArray(v)) {
    v.forEach((x) => fromAiFields(x, out, depth + 1));
  } else if (isObj(v)) {
    Object.values(v).forEach((x) => fromAiFields(x, out, depth + 1));
  }
}

/** A JSON schema from an example value (as n8n's structured output parser makes one from "fromJson"). */
export function schemaFromExample(v: unknown): Obj {
  if (Array.isArray(v)) {
    return { type: 'array', items: v.length ? schemaFromExample(v[0]) : {} };
  }
  if (isObj(v)) {
    return { type: 'object', properties: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, schemaFromExample(x)])) };
  }
  return { type: typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'boolean' : 'string' };
}

const typeOf = (v: unknown): string => (Array.isArray(v) ? 'array' : v === null ? 'string' : typeof v === 'object' ? 'object' : typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'boolean' : 'string');

function schemaOf(node: Obj | undefined, seenArgs: unknown[]): { schema: Obj; source: 'n8n' | 'rebuilt' } {
  const p = isObj(node?.parameters) ? node.parameters : {};
  const fields = new Map<string, { description: string; type: string }>();
  fromAiFields(p, fields);
  // a sub-workflow tool's declared inputs
  const inputs = isObj(p.workflowInputs) ? arr(p.workflowInputs.schema) : [];
  for (const f of inputs.filter(isObj)) {
    const id = str(f.id) ?? str(f.displayName);
    if (id && !fields.has(id)) {
      fields.set(id, { description: str(f.displayName) ?? '', type: JSON_TYPES.has(String(f.type)) ? String(f.type) : 'string' });
    }
  }
  if (fields.size) {
    const properties: Record<string, Obj> = Object.fromEntries([...fields].map(([k, f]) => [k, { type: f.type, ...(f.description ? { description: f.description } : {}) }]));
    // arguments n8n adds itself (a human review tool's "tool" and "toolParameters"), as seen in the run
    for (const a of seenArgs.filter(isObj)) {
      for (const [k, v] of Object.entries(a)) {
        properties[k] ??= schemaFromExample(v);
      }
    }
    return { schema: { type: 'object', properties, required: [...fields.keys()] }, source: 'n8n' };
  }
  const example = str(p.jsonSchemaExample) ?? str(p.inputSchema);
  if (example && p.specifyInputSchema === true) {
    try {
      const parsed: unknown = JSON.parse(example);
      if (isObj(parsed)) {
        return { schema: parsed.type === 'object' ? parsed : { type: 'object', properties: Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, { type: typeOf(v) }])) }, source: 'n8n' };
      }
    } catch {
      // not JSON: rebuilt below
    }
  }
  const props: Record<string, Obj> = {};
  for (const a of seenArgs.filter(isObj)) {
    for (const [k, v] of Object.entries(a)) {
      props[k] ??= { type: typeOf(v) };
    }
  }
  if (!Object.keys(props).length) {
    props.input = { type: 'string' };
  }
  return { schema: { type: 'object', properties: props, required: Object.keys(props) }, source: 'rebuilt' };
}

/**
 * A human review tool (n8n's "…HitlTool") runs the tools connected into it once a person approves. The model picks
 * one by name in "tool" and gives its arguments in "toolParameters", so those are limited to the gated tools, as in
 * n8n; a schema rebuilt from the run alone would leave "tool" free text, and a model could make up a name.
 */
function withGatedTools(schema: Obj, description: string, gated: Array<{ name: string; node: Obj | undefined; args: unknown[] }>): { schema: Obj; description: string } {
  if (!gated.length) {
    return { schema, description };
  }
  const properties: Obj = { ...(isObj(schema.properties) ? schema.properties : {}) };
  properties.tool = { type: 'string', enum: gated.map((g) => g.name), description: 'The tool to run once a person approves the call' };
  if (gated.length === 1) {
    properties.toolParameters = { ...schemaOf(gated[0]!.node, gated[0]!.args).schema, description: `The arguments for ${gated[0]!.name}` };
  }
  const required = [...new Set([...arr(schema.required).filter((x): x is string => typeof x === 'string'), 'tool', 'toolParameters'])];
  const list = gated.map((g) => `- ${g.name}: ${descriptionOf(g.node, g.name)}`).join('\n');
  return { schema: { ...schema, type: 'object', properties, required }, description: `${description}\n\nAsks a person to approve first, then runs one of these tools:\n${list}` };
}

function descriptionOf(node: Obj | undefined, name: string): string {
  const p = isObj(node?.parameters) ? node.parameters : {};
  const d = str(p.toolDescription) ?? str(p.description);
  if (d && !d.startsWith('=')) {
    return d.trim();
  }
  const type = str(node?.type)?.split('.').pop() ?? 'tool';
  return `The n8n tool "${name}" (${type}${str(p.operation) ? `, ${p.operation}` : ''}${str(p.resource) ? ` ${p.resource}` : ''}).`;
}

// ------------------------------------------------------------------------------------------ reading a run

interface RunEntry {
  node: string;
  index: number;
  start: number | null;
  end: number | null;
  order: number;
  run: Obj;
}

/** The ai_* links of a workflow: from (sub-node) → to (agent or chain). */
function aiLinks(workflow: Obj | null): Array<{ from: string; to: string; type: string }> {
  const out: Array<{ from: string; to: string; type: string }> = [];
  const connections = isObj(workflow?.connections) ? workflow.connections : {};
  for (const [from, byType] of Object.entries(connections)) {
    if (!isObj(byType)) {
      continue;
    }
    for (const [type, branches] of Object.entries(byType)) {
      for (const c of arr(branches).flatMap(arr)) {
        if (type.startsWith('ai_') && isObj(c) && typeof c.node === 'string') {
          out.push({ from, to: c.node, type });
        }
      }
    }
  }
  return out;
}

/** Arguments of a tool call as n8n recorded them (the ai_tool input item's json). */
function argumentsOf(run: Obj): unknown {
  const items = isObj(run.inputOverride) ? arr(arr(run.inputOverride.ai_tool)[0]) : [];
  const first = items[0];
  return isObj(first) && 'json' in first ? first.json : null;
}

/** The response of a tool call, or its error. */
function responseOf(run: Obj): { response: unknown; error: string | null } {
  if (isObj(run.error)) {
    return { response: null, error: str(run.error.message) ?? 'The tool failed' };
  }
  const items = isObj(run.data) ? arr(arr(run.data.ai_tool)[0]) : [];
  const json = items.map((i) => (isObj(i) ? i.json : null)).filter((j) => j !== null && j !== undefined);
  if (json.length === 1 && isObj(json[0])) {
    const only = json[0];
    if (Object.keys(only).length === 1 && typeof only.error === 'string') {
      return { response: null, error: only.error };
    }
    // n8n wraps most tool answers as { response: ... }
    return { response: Object.keys(only).length === 1 && 'response' in only ? only.response : only, error: null };
  }
  return { response: json.length ? json : null, error: null };
}

function approvalOf(node: Obj | undefined, response: unknown): 'approved' | 'rejected' | null {
  const type = str(node?.type) ?? '';
  const r = isObj(response) && isObj(response.data) ? response.data : response;
  if (isObj(r) && typeof r.approved === 'boolean') {
    return r.approved ? 'approved' : 'rejected';
  }
  return /hitl/i.test(type) && isObj(r) ? 'approved' : null;
}

export interface ExtractOptions {
  maskFields: string[];
  maxBytes: number;
  key: HashKey;
}

/**
 * The tool calls of every agent run in an execution that had tools, in order. An agent is a node with a model
 * and tools attached (a tool wrapped by a human review tool belongs to that tool, not the agent). Each call is
 * given to the agent run that ended next after it: an agent that waited for a person is recorded as starting
 * when it resumed, after its calls.
 */
export function extractToolCalls(execution: Obj, workflow: Obj | null, opts: ExtractOptions): AgentToolData[] {
  const data = isObj(execution.data) ? execution.data : {};
  const resultData = isObj(data.resultData) ? data.resultData : data;
  const runData = isObj(resultData.runData) ? resultData.runData : {};
  const wf = isObj(execution.workflowData) ? execution.workflowData : workflow;
  const wfNodes = new Map<string, Obj>(arr(wf?.nodes).filter(isObj).filter((n) => typeof n.name === 'string').map((n) => [n.name as string, n]));
  const links = aiLinks(wf);
  const entries = (node: string): RunEntry[] =>
    arr(runData[node])
      .map((r, index) => {
        const run = isObj(r) ? r : {};
        const start = num(run.startTime);
        const took = num(run.executionTime);
        return { node, index, start, end: start !== null && took !== null ? start + took : null, order: num(run.executionIndex) ?? Number.MAX_SAFE_INTEGER, run };
      })
      .filter((e) => isObj(e.run));

  const withModel = new Set(links.filter((l) => l.type === 'ai_languageModel').map((l) => l.to));
  const agents = [...new Set(links.filter((l) => l.type === 'ai_tool' && withModel.has(l.to)).map((l) => l.to))];
  const out: AgentToolData[] = [];
  for (const agent of agents) {
    const toolNodes = links.filter((l) => l.type === 'ai_tool' && l.to === agent).map((l) => l.from);
    const agentRuns = entries(agent);
    if (!agentRuns.length) {
      continue;
    }
    const calls = toolNodes.flatMap(entries).sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || a.order - b.order);
    const parser = links.find((l) => l.type === 'ai_outputParser' && l.to === agent)?.from;
    const parserParams = parser && isObj(wfNodes.get(parser)?.parameters) ? (wfNodes.get(parser)!.parameters as Obj) : null;
    // n8n's final-answer tool takes { output: <the parser's schema> }
    let outputSchema: Obj | null = null;
    if (parser) {
      let inner: Obj = {};
      try {
        if (parserParams?.schemaType === 'manual' && str(parserParams.inputSchema)) {
          const parsed: unknown = JSON.parse(String(parserParams.inputSchema));
          inner = isObj(parsed) ? parsed : {};
        } else if (str(parserParams?.jsonSchemaExample)) {
          inner = schemaFromExample(JSON.parse(String(parserParams!.jsonSchemaExample)));
        }
      } catch {
        inner = {};
      }
      outputSchema = { type: 'object', properties: { output: inner }, required: ['output'] };
    }
    const byEnd = [...agentRuns].sort((x, y) => (x.end ?? Infinity) - (y.end ?? Infinity));
    for (const a of agentRuns) {
      const prevEnd = byEnd[byEnd.indexOf(a) - 1]?.end ?? -Infinity;
      const mine = agentRuns.length === 1 ? calls : calls.filter((c) => c.start !== null && c.start > prevEnd && (a.end === null || c.start <= a.end));
      const tools: ToolDefinition[] = toolNodes.map((n) => {
        const node = wfNodes.get(n);
        const seen = calls.filter((c) => c.node === n).map((c) => argumentsOf(c.run));
        const own = schemaOf(node, seen);
        const k = autoKind(node);
        // a human review tool: the tools connected into it, which it runs after approval
        const gated = /hitl/i.test(str(node?.type) ?? '')
          ? links.filter((l) => l.type === 'ai_tool' && l.to === n).map((l) => ({ name: toolNameOf(l.from), node: wfNodes.get(l.from), args: seen.filter(isObj).map((a) => a.toolParameters).filter((x) => x !== undefined) }))
          : [];
        const { schema, description } = withGatedTools(own.schema, descriptionOf(node, toolNameOf(n)), gated);
        return { name: toolNameOf(n), node_name: n, node_type: str(node?.type), description, input_schema: schema, schema_source: own.source, kind: k.kind, kind_reason: k.reason };
      });
      out.push({
        agent_node: agent,
        agent_run: a.index,
        agent_start: a.start,
        agent_end: a.end,
        model_nodes: links.filter((l) => l.type === 'ai_languageModel' && l.to === agent).map((l) => l.from),
        tools,
        output_schema: outputSchema,
        calls: mine.map((c, seq) => {
          const rawArgs = argumentsOf(c.run);
          const { response, error } = responseOf(c.run);
          const args = maskValue(rawArgs, opts.maskFields, opts.maxBytes);
          const resp = maskValue(response, opts.maskFields, opts.maxBytes);
          return {
            seq,
            tool_name: toolNameOf(c.node),
            node_name: c.node,
            arguments: args.value,
            ...hashArguments(opts.key, rawArgs),
            response: resp.value,
            error: error === null ? null : maskText(error, opts.maskFields),
            truncated: args.truncated || resp.truncated,
            approval: error === null ? approvalOf(wfNodes.get(c.node), response) : null,
            key_id: opts.key.id,
          };
        }),
      });
    }
  }
  return out;
}
