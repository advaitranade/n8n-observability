/**
 * Agent replays: a model gets the original agent's tools, and each tool call it makes is answered with the
 * response saved from the original run. No tool ever runs: the only calls are reads of n8n's API and the
 * Telescope Replay webhook, and the webhook workflow has no tool nodes.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { matchToolCall, runAgentReplay, type AgentAnswer, type AgentCallRequest } from '../src/agentReplay.js';
import { loadConfig, type Config } from '../src/config.js';
import { postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { createN8nClient } from '../src/n8n.js';
import { agentInput } from '../src/replay.js';
import { agentRunFor, extractToolCalls, hashKeyOf, toolNameOf, type SavedToolCall } from '../src/tools.js';

const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1', 'signature_backup_v2', 'daily_workflow_totals', 'reviews', 'error_group_state', 'trace_nodes', 'replays', 'comparisons', 'comparison_ratings', 'run_model_tokens', 'agent_tool_runs', 'tool_kinds'];

type Obj = Record<string, any>;
const T0 = 1_766_300_000_000;
const WEBHOOK = 'http://n8n:5678/webhook/telescope-replay';

// ------------------------------------------------------------------------------------------ a run with tools

const workflow: Obj = {
  id: 'wf_tools',
  name: 'Renewal follow-up',
  nodes: [
    { name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: {} },
    { name: 'AI Agent', type: '@n8n/n8n-nodes-langchain.agent', parameters: {} },
    { name: 'OpenAI Chat Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: { model: { __rl: true, mode: 'list', value: 'gpt-4o-mini' } } },
    {
      name: 'Lookup Customer',
      type: 'n8n-nodes-base.httpRequestTool',
      parameters: { method: 'GET', url: "=https://crm.example/customers/{{ $fromAI('customer_id', 'The customer id', 'string') }}", toolDescription: 'Look up a customer by id' },
    },
    {
      name: 'Send Email',
      type: 'n8n-nodes-base.gmailTool',
      parameters: { operation: 'send', sendTo: "={{ $fromAI('to', 'Recipient', 'string') }}", subject: "={{ $fromAI('subject', '', 'string') }}", message: "={{ $fromAI('message', '', 'string') }}" },
    },
  ],
  connections: {
    Webhook: { main: [[{ node: 'AI Agent', type: 'main', index: 0 }]] },
    'OpenAI Chat Model': { ai_languageModel: [[{ node: 'AI Agent', type: 'ai_languageModel', index: 0 }]] },
    'Lookup Customer': { ai_tool: [[{ node: 'AI Agent', type: 'ai_tool', index: 0 }]] },
    'Send Email': { ai_tool: [[{ node: 'AI Agent', type: 'ai_tool', index: 0 }]] },
  },
};

const modelRun = (start: number, index: number) => ({
  startTime: start,
  executionTime: 800,
  executionIndex: index,
  executionStatus: 'success',
  source: [{ previousNode: 'AI Agent', previousNodeRun: 0 }],
  inputOverride: { ai_languageModel: [[{ json: { messages: ['System: You write renewal follow-ups\nHuman: Follow up with customer C-42'], options: { model: 'gpt-4o-mini' } } }]] },
  data: { ai_languageModel: [[{ json: { response: { generations: [[{ text: '' }]] }, tokenUsage: { completionTokens: 10, promptTokens: 100, totalTokens: 110 } } }]] },
});

const toolRun = (start: number, index: number, args: Obj, response: Obj) => ({
  startTime: start,
  executionTime: 40,
  executionIndex: index,
  executionStatus: 'success',
  source: [{ previousNode: 'AI Agent', previousNodeRun: 0 }],
  inputOverride: { ai_tool: [[{ json: args }]] },
  data: { ai_tool: [[{ json: { response } }]] },
});

const SAVED_EMAIL = { to: 'ann@acme.com', subject: 'Your renewal', message: 'Hi Ann, your Pro plan renews on 1 March.' };
const execution: Obj = {
  id: '2001',
  finished: true,
  mode: 'webhook',
  status: 'success',
  startedAt: new Date(T0).toISOString(),
  stoppedAt: new Date(T0 + 9000).toISOString(),
  workflowId: 'wf_tools',
  data: {
    resultData: {
      runData: {
        Webhook: [{ startTime: T0, executionTime: 1, executionIndex: 0, executionStatus: 'success', source: [], data: { main: [[{ json: { customer: 'C-42' } }]] } }],
        'AI Agent': [{ startTime: T0 + 10, executionTime: 8000, executionIndex: 1, executionStatus: 'success', source: [{ previousNode: 'Webhook' }], data: { main: [[{ json: { output: 'Sent the renewal note.' } }]] } }],
        'OpenAI Chat Model': [modelRun(T0 + 50, 2), modelRun(T0 + 3000, 4), modelRun(T0 + 6000, 6)],
        'Lookup Customer': [toolRun(T0 + 2000, 3, { customer_id: 'C-42' }, { name: 'Ann', email: 'ann@acme.com', plan: 'Pro' })],
        'Send Email': [toolRun(T0 + 5000, 5, SAVED_EMAIL, { id: 'msg-1', labelIds: ['SENT'] })],
      },
    },
  },
};

const key = hashKeyOf('ab'.repeat(32));
const saved = () => extractToolCalls(execution, workflow, { maskFields: [], maxBytes: 16384, key })[0]!;

// ------------------------------------------------------------------------------------------ saving

describe('saving the tool calls of an agent run', () => {
  it('keeps each call in order with its masked arguments and response, and keyed hashes of the original values', () => {
    const runs = extractToolCalls(execution, workflow, { maskFields: [], maxBytes: 16384, key });
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    expect(run).toMatchObject({ agent_node: 'AI Agent', agent_run: 0, model_nodes: ['OpenAI Chat Model'], output_schema: null });
    expect(run.tools.map((t) => [t.name, t.kind, t.schema_source])).toEqual([
      ['Lookup_Customer', 'read', 'n8n'],
      ['Send_Email', 'write', 'n8n'],
    ]);
    expect(run.tools[0]).toMatchObject({ description: 'Look up a customer by id', input_schema: { type: 'object', properties: { customer_id: { type: 'string', description: 'The customer id' } }, required: ['customer_id'] } });
    expect(run.calls.map((c) => [c.seq, c.tool_name])).toEqual([
      [0, 'Lookup_Customer'],
      [1, 'Send_Email'],
    ]);
    // masked as prompts are; the address itself is only in the hashes
    expect(run.calls[1]!.arguments).toEqual({ to: '[email]', subject: 'Your renewal', message: 'Hi Ann, your Pro plan renews on 1 March.' });
    expect(run.calls[0]!.response).toEqual({ name: 'Ann', email: '[email]', plan: 'Pro' });
    expect(Object.keys(run.calls[1]!.arg_hashes).sort()).toEqual(['$.message', '$.subject', '$.to']);
    expect(JSON.stringify(runs)).not.toContain('ann@acme.com');
    expect(JSON.stringify(runs)).not.toContain(key.key.toString('hex'));
  });

  it("uses n8n's tool names, cuts what is over the size limit, and finds the agent run of a model step", () => {
    expect(toolNameOf("Call 'Send-Email'")).toBe('Call_Send-Email_');
    expect(toolNameOf('x'.repeat(70))).toHaveLength(64);
    const big = structuredClone(execution);
    big.data.resultData.runData['Lookup Customer'][0].data.ai_tool[0][0].json.response = { notes: 'y'.repeat(5000) };
    const run = extractToolCalls(big, workflow, { maskFields: [], maxBytes: 300, key })[0]!;
    expect(run.calls[0]).toMatchObject({ truncated: true, response: expect.stringMatching(/cut at 300 of \d+ bytes/) });
    expect(agentRunFor([run], { node_name: 'OpenAI Chat Model', run_index: 2, start_time: T0 + 6000 })).toBe(run);
    expect(agentRunFor([run], { node_name: 'AI Agent', run_index: 0, start_time: null })).toBe(run);
    expect(agentRunFor([run], { node_name: 'Other', run_index: 0, start_time: null })).toBeNull();
  });

  it('labels a human approval, and a sub-workflow tool as a write tool', () => {
    const wf = structuredClone(workflow);
    wf.nodes.push({ name: 'Approve', type: 'n8n-nodes-base.gmailHitlTool', parameters: { subject: "={{ $fromAI('Subject', '', 'string') }}" } });
    wf.nodes.push({ name: 'Run Sub', type: '@n8n/n8n-nodes-langchain.toolWorkflow', parameters: { workflowInputs: { schema: [{ id: 'input', type: 'string' }] } } });
    wf.connections.Approve = { ai_tool: [[{ node: 'AI Agent', type: 'ai_tool', index: 0 }]] };
    wf.connections['Run Sub'] = { ai_tool: [[{ node: 'Approve', type: 'ai_tool', index: 0 }]] };
    const ex = structuredClone(execution);
    ex.data.resultData.runData.Approve = [
      { ...toolRun(T0 + 4000, 7, { Subject: 'Please approve', tool: 'Run_Sub', toolParameters: { input: 'draft' } }, {}), data: { ai_tool: [[{ json: { data: { approved: true, respondedAt: 'x' } } }]] } },
    ];
    const run = extractToolCalls(ex, wf, { maskFields: [], maxBytes: 16384, key })[0]!;
    // the wrapped sub-workflow belongs to the approval tool, not the agent
    expect(run.tools.map((t) => t.name)).toEqual(['Lookup_Customer', 'Send_Email', 'Approve']);
    expect(run.tools[2]).toMatchObject({ kind: 'write', input_schema: { properties: { Subject: { type: 'string' }, tool: { type: 'string' }, toolParameters: { type: 'object' } } } });
    // the model can only pick a gated tool, as in n8n (not a made-up name), with that tool's arguments and description
    expect(run.tools[2]!.input_schema).toMatchObject({ properties: { tool: { enum: ['Run_Sub'] }, toolParameters: { properties: { input: { type: 'string' } } } }, required: expect.arrayContaining(['tool', 'toolParameters']) });
    expect(run.tools[2]!.description).toMatch(/approve first.*\n- Run_Sub: /s);
    expect(run.calls.find((c) => c.tool_name === 'Approve')).toMatchObject({ approval: 'approved', response: { data: { approved: true } } });
  });
});

// ------------------------------------------------------------------------------------------ matching

describe("an agent replay's prompt", () => {
  it("starts from the agent's input: the original's later AI and tool turns are left out, memory turns kept", () => {
    const resumed = 'Human: Follow up with customer C-42\n\nAI: [{"name":"Send_Email","args":{"to":"ann@acme.com"},"type":"tool_call"}]\n\nTool: User rejected the tool call. STOP what you are doing.';
    expect(agentInput(resumed)).toEqual({ user_prompt: 'Follow up with customer C-42', dropped: 2 });
    const withMemory = 'Human: Who is C-42?\n\nAI: Ann at Acme.\n\nHuman: Follow up with her\n\nAI: calling Send_Email\n\nTool: sent';
    expect(agentInput(withMemory)).toEqual({ user_prompt: 'Human: Who is C-42?\n\nAI: Ann at Acme.\n\nHuman: Follow up with her', dropped: 2 });
    expect(agentInput('Follow up with customer C-42')).toEqual({ user_prompt: 'Follow up with customer C-42', dropped: 0 });
    expect(agentInput('Human: a\n\nAI: b\n\nHuman: c')).toEqual({ user_prompt: 'Human: a\n\nAI: b\n\nHuman: c', dropped: 0 });
  });
});

describe('matching a model tool call with a saved one', () => {
  const calls = () => saved().calls;
  const send = (args: Obj, used = new Set<number>([0])) => matchToolCall(calls(), used, { name: 'Send_Email', arguments: args }, 'write', key);

  it('a different email body is not diverged: the saved response is given, and both drafts are shown', () => {
    const m = send({ ...SAVED_EMAIL, subject: 'Renewal reminder', message: 'Hello Ann, a reminder that your plan renews soon.' });
    expect(m).toMatchObject({ status: 'draft_differs', assumed: false, not_verified: [] });
    expect(m.call?.seq).toBe(1);
    expect(m.drafts).toEqual([
      { path: '$.message', replay: 'Hello Ann, a reminder that your plan renews soon.', original: SAVED_EMAIL.message },
      { path: '$.subject', replay: 'Renewal reminder', original: 'Your renewal' },
    ]);
    expect(send(SAVED_EMAIL)).toMatchObject({ status: 'matched', drafts: [] });
  });

  it('a different recipient is diverged', () => {
    const m = send({ ...SAVED_EMAIL, to: 'bob@acme.com' });
    expect(m).toMatchObject({ call: null, status: 'no_saved_response', reason: expect.stringMatching(/different to/) });
    // also a different address inside the text of a draft
    expect(send({ ...SAVED_EMAIL, message: 'Hi, your plan renews. Questions: billing@acme.com' })).toMatchObject({ call: null });
  });

  it('two different emails with the same mask do not match; the mask alone is accepted, labelled not verified', () => {
    // both mask to [email]; their hashes differ
    expect(send({ ...SAVED_EMAIL, to: 'ann@acme.org' }).call).toBeNull();
    expect(send({ ...SAVED_EMAIL, to: 'ANN@acme.com ' }).call?.seq).toBe(1);
    // a model that only saw the masked prompt can only say [email]
    expect(send({ ...SAVED_EMAIL, to: '[email]' })).toMatchObject({ status: 'matched', not_verified: ['$.to'] });
    // hashes made with another key cannot be checked: the mask is all there is, so it is not verified
    expect(matchToolCall(calls(), new Set([0]), { name: 'Send_Email', arguments: { ...SAVED_EMAIL, to: 'bob@acme.com' } }, 'write', hashKeyOf(null))).toMatchObject({ not_verified: expect.arrayContaining(['$.to']) });
  });

  it('changed arguments of a read tool are diverged; the same ones match in any order, each saved call once', () => {
    const m = matchToolCall(calls(), new Set(), { name: 'Lookup_Customer', arguments: { customer_id: 'C-99' } }, 'read', key);
    expect(m).toMatchObject({ call: null, status: 'no_saved_response', reason: expect.stringMatching(/customer_id/) });
    expect(matchToolCall(calls(), new Set(), { name: 'Lookup_Customer', arguments: { customer_id: 'C-42' } }, 'read', key).call?.seq).toBe(0);
    expect(matchToolCall(calls(), new Set([0]), { name: 'Lookup_Customer', arguments: { customer_id: 'C-42' } }, 'read', key)).toMatchObject({ call: null, reason: expect.stringMatching(/fewer times/) });
    expect(matchToolCall(calls(), new Set(), { name: 'Delete_All', arguments: {} }, 'write', key)).toMatchObject({ call: null, reason: expect.stringMatching(/never called/) });
  });

  it('labels a saved human approval of a changed draft "assumed"', () => {
    const approval: SavedToolCall = { ...calls()[1]!, approval: 'approved' };
    const m = matchToolCall([approval], new Set(), { name: 'Send_Email', arguments: { ...SAVED_EMAIL, message: 'Another draft' } }, 'write', key);
    expect(m).toMatchObject({ status: 'draft_differs', assumed: true });
    expect(matchToolCall([approval], new Set(), { name: 'Send_Email', arguments: SAVED_EMAIL }, 'write', key).assumed).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------ the loop

/** A scripted model: what it calls at each step, by how many tool results it has had. */
type Script = (results: number, req: AgentCallRequest) => { answer?: string; calls?: Array<{ name: string; arguments: Obj }> };

const lookup = { name: 'Lookup_Customer', arguments: { customer_id: 'C-42' } };
const email = (over: Obj = {}) => ({ name: 'Send_Email', arguments: { ...SAVED_EMAIL, ...over } });
const SCRIPTS: Record<string, Script> = {
  // the original path, in its own words
  default: (n) => (n === 0 ? { calls: [lookup] } : n === 1 ? { calls: [email({ message: `A new draft (${n})` })] } : { answer: 'Sent the renewal note.' }),
  'wrong-recipient': (n) => (n === 0 ? { calls: [lookup] } : n === 1 ? { calls: [email({ to: 'bob@acme.com' })] } : { answer: 'Sent to Bob.' }),
  'changed-args': (n) => (n === 0 ? { calls: [{ name: 'Lookup_Customer', arguments: { customer_id: 'C-99' } }] } : { answer: 'No such customer.' }),
  // both calls in one turn
  parallel: (n) => (n === 0 ? { calls: [lookup, email()] } : { answer: 'Done in one turn.' }),
  loops: () => ({ calls: [lookup] }),
};

/** The tool results in a request, in order: OpenAI tool messages, or Anthropic tool_result blocks. */
function resultsOf(req: AgentCallRequest): string[] {
  return req.messages.flatMap((m: Obj) =>
    req.provider === 'openai' ? (m.role === 'tool' ? [m.content] : []) : Array.isArray(m.content) ? m.content.filter((b: Obj) => b.type === 'tool_result').map((b: Obj) => b.content) : []
  );
}

function fakeModel(version: number | null = 2) {
  let id = 0;
  return vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe(WEBHOOK);
    const req = JSON.parse(String(init!.body)) as AgentCallRequest & { user_prompt?: string };
    if (!req.messages) {
      return Response.json({ answer: `${req.model} plain`, model: req.model, input_tokens: 5, output_tokens: 1, error: null });
    }
    const script = SCRIPTS[req.model] ?? SCRIPTS.default!;
    const step = script(resultsOf(req).length, req);
    return Response.json({
      ...(version === null ? {} : { template_version: version }),
      answer: step.answer ?? null,
      tool_calls: (step.calls ?? []).map((c) => ({ id: `call_${++id}`, name: c.name, arguments: req.provider === 'openai' ? JSON.stringify(c.arguments) : c.arguments })),
      model: req.model,
      input_tokens: 100,
      output_tokens: 10,
      error: null,
    });
  });
}

describe('the agent replay loop', () => {
  const run = (model: string, provider: 'openai' | 'anthropic' = 'openai', fetchImpl = fakeModel(), max = 4) => {
    const s = saved();
    const call = async (req: AgentCallRequest): Promise<AgentAnswer> => {
      const res = await fetchImpl(WEBHOOK, { method: 'POST', body: JSON.stringify(req) });
      const o = (await res.json()) as Obj;
      return { ...o, tool_calls: (o.tool_calls ?? []).map((c: Obj) => ({ ...c, arguments: typeof c.arguments === 'string' ? JSON.parse(c.arguments) : c.arguments })), template_version: o.template_version ?? null } as AgentAnswer;
    };
    return {
      fetchImpl,
      result: runAgentReplay({ call, provider, model, system_prompt: 'You write renewal follow-ups', user_prompt: 'Follow up with C-42', tools: s.tools, kindOf: (t) => t.kind, saved: s.calls, output_schema: null, key, maskFields: [], max_calls: max, max_output_tokens: 500 }),
    };
  };

  it('answers each tool call with the saved response, the same for every model', async () => {
    const a = await run('model-a').result;
    const b = await run('model-b', 'anthropic').result;
    expect(a).toMatchObject({ status: 'answered', answer: 'Sent the renewal note.', model_calls: 3, input_tokens: 300, output_tokens: 30 });
    expect(a.tool_calls.map((c) => [c.tool_name, c.status, c.would_have_called])).toEqual([
      ['Lookup_Customer', 'matched', false],
      ['Send_Email', 'draft_differs', true],
    ]);
    expect(a.tool_calls[1]).toMatchObject({ original_seq: 1, original_arguments: { to: '[email]' }, arguments: { to: '[email]', message: 'A new draft (1)' } });
    expect(a.responses_given).toEqual(['{"name":"Ann","email":"[email]","plan":"Pro"}', '{"id":"msg-1","labelIds":["SENT"]}']);
    expect(b.responses_given).toEqual(a.responses_given);
  });

  it('a call with no saved response gets "no saved response" and marks the replay diverged', async () => {
    const { result, fetchImpl } = run('changed-args');
    const r = await result;
    expect(r).toMatchObject({ status: 'diverged', answer: 'No such customer.' });
    expect(r.tool_calls[0]).toMatchObject({ status: 'no_saved_response', arguments: { customer_id: 'C-99' } });
    const second = JSON.parse(String(fetchImpl.mock.calls[1]![1]!.body));
    expect(resultsOf(second)[0]).toMatch(/^no saved response/);
    expect((await run('wrong-recipient').result).status).toBe('diverged');
  });

  it('handles several tool calls in one model turn, for OpenAI and Anthropic', async () => {
    const o = run('parallel', 'openai');
    expect(await o.result).toMatchObject({ status: 'answered', model_calls: 2 });
    const oSecond = JSON.parse(String(o.fetchImpl.mock.calls[1]![1]!.body));
    expect(oSecond.messages.slice(2).map((m: Obj) => m.role)).toEqual(['assistant', 'tool', 'tool']);
    expect(oSecond.messages[2].tool_calls).toHaveLength(2);
    expect(oSecond.tools[0]).toMatchObject({ type: 'function', function: { name: 'Lookup_Customer' } });

    const an = run('parallel', 'anthropic');
    expect(await an.result).toMatchObject({ status: 'answered', model_calls: 2 });
    const aSecond = JSON.parse(String(an.fetchImpl.mock.calls[1]![1]!.body));
    expect(aSecond.messages.map((m: Obj) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(aSecond.messages[1].content.map((b: Obj) => b.type)).toEqual(['tool_use', 'tool_use']);
    expect(aSecond.messages[2].content.map((b: Obj) => [b.type, b.tool_use_id])).toEqual([
      ['tool_result', aSecond.messages[1].content[0].id],
      ['tool_result', aSecond.messages[1].content[1].id],
    ]);
    expect(aSecond.tools[0]).toEqual({ name: 'Lookup_Customer', description: 'Look up a customer by id', input_schema: expect.any(Object) });
  });

  it('stops at its call limit, and refuses an older Replay workflow that cannot pass tools', async () => {
    expect(await run('loops', 'openai', fakeModel(), 3).result).toMatchObject({ status: 'limit', model_calls: 3, error: expect.stringMatching(/Stopped at 3 model calls/) });
    expect(await run('model-a', 'openai', fakeModel(null)).result).toMatchObject({ status: 'error', model_calls: 1, error: expect.stringMatching(/re-import n8n-templates\/telescope-replay.json/) });
  });

  it('takes the final answer from n8n\'s structured output tool', async () => {
    const s = saved();
    const r = await runAgentReplay({
      call: async (req) => {
        expect(req.tools.map((t: Obj) => t.function.name)).toContain('format_final_json_response');
        return { answer: null, tool_calls: [{ id: 'c1', name: 'format_final_json_response', arguments: { output: { sent: true } } }], model: 'm', input_tokens: 1, output_tokens: 1, error: null, template_version: 2 };
      },
      provider: 'openai', model: 'm', system_prompt: '', user_prompt: 'x', tools: s.tools, kindOf: (t) => t.kind, saved: s.calls,
      output_schema: { type: 'object', properties: { output: { type: 'object' } } }, key, maskFields: [], max_calls: 4, max_output_tokens: 10,
    });
    expect(r).toMatchObject({ status: 'answered', answer: '{"sent":true}', model_calls: 1 });
  });
});

// ------------------------------------------------------------------------------------------ the template

describe('the Telescope Replay template (version 2)', () => {
  const template = JSON.parse(readFileSync(new URL('../../n8n-templates/telescope-replay.json', import.meta.url), 'utf8')) as Obj;
  const byName = (n: string) => template.nodes.find((x: Obj) => x.name === n);
  const code = (name: string, input: Obj, ref: Obj = {}) =>
    new Function('$input', '$', byName(name).parameters.jsCode)({ first: () => ({ json: input }) }, () => ({ first: () => ({ json: ref }) }))[0].json;

  it('has no tool node and no way to run one: only the webhook, code, one switch and the two model APIs', () => {
    const types = template.nodes.map((n: Obj) => n.type);
    expect(new Set(types)).toEqual(new Set(['n8n-nodes-base.webhook', 'n8n-nodes-base.code', 'n8n-nodes-base.switch', 'n8n-nodes-base.httpRequest', 'n8n-nodes-base.respondToWebhook']));
    expect(JSON.stringify(template)).not.toMatch(/ai_tool|Tool"|executeWorkflow|toolWorkflow/);
    const urls = template.nodes.filter((n: Obj) => n.type === 'n8n-nodes-base.httpRequest').map((n: Obj) => n.parameters.url);
    expect(urls.sort()).toEqual(['https://api.anthropic.com/v1/messages', 'https://api.openai.com/v1/chat/completions']);
  });

  it('passes messages and function tools to the model and returns its tool calls, never provider-side tools', () => {
    const messages = [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }];
    const tools = [{ type: 'function', function: { name: 'Lookup_Customer', description: 'd', parameters: { type: 'object' } } }];
    const req = code('Check the request', { body: { provider: 'openai', model: 'gpt-x', messages, tools, max_output_tokens: 50 } });
    expect(req).toMatchObject({ error: null, request_body: { model: 'gpt-x', messages, tools, max_completion_tokens: 50 } });
    expect(code('Check the request', { body: { provider: 'anthropic', model: 'c', messages: [{ role: 'user', content: 'U' }], tools: [{ type: 'web_search_20250305', name: 'web_search' }] } }).error).toMatch(/no provider-side tools/);
    expect(code('Check the request', { body: { provider: 'openai', model: 'g', messages, tools: [{ type: 'code_interpreter' }] } }).error).toMatch(/only function tools/);

    const oa = code('OpenAI answer', { model: 'gpt-x', choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Lookup_Customer', arguments: '{"customer_id":"C-42"}' } }] } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }, req);
    expect(oa).toMatchObject({ answer: null, tool_calls: [{ id: 'c1', name: 'Lookup_Customer', arguments: '{"customer_id":"C-42"}' }], error: null });
    const an = code('Anthropic answer', { model: 'c', content: [{ type: 'text', text: 'Looking' }, { type: 'tool_use', id: 't1', name: 'Lookup_Customer', input: { customer_id: 'C-42' } }], usage: { input_tokens: 1, output_tokens: 1 } }, req);
    expect(an).toMatchObject({ answer: 'Looking', tool_calls: [{ id: 't1', name: 'Lookup_Customer', arguments: { customer_id: 'C-42' } }] });
    expect(byName('Answer the sidecar').parameters.responseBody).toMatch(/template_version: 2/);
  });
});

// ------------------------------------------------------------------------------------------ the API

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`agent replays through the API on ${d.name}`, () => {
    let app: FastifyInstance | undefined;
    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    const READ = { 'x-read-token': 'r' };
    const ON: Partial<Config> = { readToken: 'r', replayWebhookUrl: WEBHOOK, replayWebhookToken: 't', replayMaxCalls: 60, replayMaxToolSteps: 10 };

    // the run n8n returns; a test may swap it
    let runOf2001: Obj = execution;
    afterEach(() => {
      runOf2001 = execution;
    });
    async function start(overrides: Partial<Config> = ON) {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      const store = new SqlStore(driver);
      await store.init();
      const n8nFetch = vi.fn<typeof fetch>(async (input, init) => {
        // reads only: n8n is never asked to run or change anything
        expect(init?.method ?? 'GET').toBe('GET');
        const url = String(input);
        if (url.includes('/executions/2001')) {
          return Response.json(runOf2001);
        }
        if (url.includes('/workflows/wf_tools')) {
          return Response.json(workflow);
        }
        return Response.json({ message: 'Not Found' }, { status: 404 });
      });
      const replayFetch = fakeModel();
      const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', enrichDelayMs: 1, missedRunPollMs: 0, tracesEnabled: false, ...overrides };
      app = await buildApp({ config, store, n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: n8nFetch }), logger: false, replayFetch });
      await app.inject({ method: 'POST', url: '/ingest/run', payload: { execution_id: '2001', workflow_id: 'wf_tools', workflow_name: 'Renewal follow-up', status: 'success' } });
      // the run is read once after it finishes, and its tool calls saved
      for (let i = 0; i < 200 && (await store.agentToolRuns('2001')).length === 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(await store.agentToolRuns('2001')).toHaveLength(1);
      return { app, store, replayFetch, n8nFetch };
    }

    const post = (a: FastifyInstance, url: string, payload: Obj) => a.inject({ method: 'POST', url, headers: READ, payload });
    const step = { execution_id: '2001', node_name: 'AI Agent', run_index: 0 };

    async function finished(a: FastifyInstance, id: string): Promise<Obj> {
      for (let i = 0; i < 200; i++) {
        const c = (await a.inject({ url: `/api/comparisons/${id}`, headers: READ })).json();
        if (c.status !== 'running') {
          return c;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('comparison did not finish');
    }

    it('replays an agent with its saved tool responses; only the Replay webhook is called, and no key or hash is returned', async () => {
      const { app: a, store, replayFetch, n8nFetch } = await start();
      const src = (await a.inject({ url: '/api/executions/2001/replay-source?node_name=AI%20Agent&run_index=0', headers: READ })).json();
      expect(src.tool_data).toMatchObject({ agent_node: 'AI Agent', estimated_calls: 4, calls: [{ tool_name: 'Lookup_Customer' }, { tool_name: 'Send_Email', arguments: { to: '[email]' } }] });
      expect(src.notes.join(' ')).toMatch(/An agent replay.*No tool is run/);

      const res = await post(a, '/api/replay', { ...step, model: 'gpt-4o-mini' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toMatchObject({ answer: 'Sent the renewal note.', tool_mode: 'agent', input_tokens: 300, agent: { status: 'answered', model_calls: 3, max_calls: 4, saved_calls: 2 } });
      expect(body.agent.tool_calls[1]).toMatchObject({ tool_name: 'Send_Email', would_have_called: true, status: 'draft_differs', drafts: [expect.objectContaining({ path: '$.message' })] });
      expect(replayFetch).toHaveBeenCalledTimes(3);
      expect(replayFetch.mock.calls.every((c) => String(c[0]) === WEBHOOK)).toBe(true);
      expect(n8nFetch.mock.calls.every((c) => /\/api\/v1\/(executions|workflows)\//.test(String(c[0])))).toBe(true);

      const hex = await store.getMeta('tool_hash_key');
      expect(hex).toMatch(/^[0-9a-f]{64}$/);
      const everything = [JSON.stringify(src), JSON.stringify(body), (await a.inject({ url: '/api/executions/2001/replays', headers: READ })).body, (await a.inject({ url: '/api/workflows/wf_tools/tools', headers: READ })).body].join('');
      expect(everything).not.toContain(hex);
      expect(everything).not.toMatch(/arg_hashes|email_hashes|ann@acme\.com/);
    });

    it('marks runs with saved tool calls to be read again, and keeps what was saved until they are', async () => {
      const { store } = await start();
      expect((await store.needingToolCalls(100)).map((r) => r.execution_id)).not.toContain('2001');
      expect(await store.rereadToolCalls()).toBe(1);
      expect((await store.needingToolCalls(100)).map((r) => r.execution_id)).toContain('2001');
      expect(await store.agentToolRuns('2001')).toHaveLength(1);
    });

    it("starts from the agent's input when the agent resumed after an approval, not from the conversation so far", async () => {
      // n8n's agent run starts when it resumes, so the first model call after it already has the original's tool turns
      const later = (start: number, index: number) => {
        const r = modelRun(start, index);
        r.inputOverride.ai_languageModel[0]![0]!.json.messages = [
          'System: You write renewal follow-ups\nHuman: Follow up with customer C-42\nAI: [{"name":"Send_Email","type":"tool_call"}]\nTool: User rejected the tool call. STOP what you are doing.',
        ];
        return r;
      };
      const runData = execution.data.resultData.runData;
      runOf2001 = {
        ...execution,
        data: { resultData: { runData: { ...runData, 'AI Agent': [{ ...runData['AI Agent'][0], startTime: T0 + 5500, executionTime: 2500 }], 'OpenAI Chat Model': [modelRun(T0 + 50, 2), modelRun(T0 + 3000, 4), later(T0 + 6000, 6)] } } },
      };
      const { app: a } = await start();
      const src = (await a.inject({ url: '/api/executions/2001/replay-source?node_name=AI%20Agent&run_index=0', headers: READ })).json();
      expect(src.tool_data).toMatchObject({ calls: [{ tool_name: 'Lookup_Customer' }, { tool_name: 'Send_Email' }] });
      expect(src.system_prompt).toBe('You write renewal follow-ups');
      expect(src.user_prompt).toBe('Follow up with customer C-42');
      expect(src.notes.join(' ')).toMatch(/starts from the agent's input.*\(2\)/);
    });

    it('compares models with the original model as the baseline: identical responses, a different recipient diverged and left out of the score', async () => {
      const { app: a, store } = await start();
      await store.saveReview({ execution_id: '2001', node_name: 'AI Agent', run_index: 0, verdict: 'good', answer: 'Sent the renewal note.', corrected_answer: null, note: null, prompt: null, model: 'gpt-4o-mini', workflow_id: 'wf_tools', workflow_name: 'Renewal follow-up' } as never);
      const variants = [
        { provider: 'anthropic', model: 'claude-haiku-5-5' },
        { provider: 'openai', model: 'wrong-recipient' },
      ];
      const plan = (await post(a, '/api/comparisons/plan', { cases: [step], variants })).json();
      // (2 saved tool calls + 2) x 3 variants, the original model first
      expect(plan).toMatchObject({ calls: 12, baseline: true, estimated: true, cases: [expect.objectContaining({ tool_mode: 'agent', saved_tool_calls: 2, calls_per_variant: 4 })] });
      expect(plan.variants.map((v: Obj) => v.label)).toEqual(['Original model', 'A', 'B']);
      expect((await post(a, '/api/comparisons/plan', { cases: [step], variants, baseline: false })).json()).toMatchObject({ calls: 8, baseline: false });

      expect((await post(a, '/api/comparisons', { cases: [step], variants, confirm_calls: 8 })).json()).toMatchObject({ error: 'confirm_calls', calls: 12 });
      const res = await post(a, '/api/comparisons', { cases: [step], variants, confirm_calls: 12 });
      expect(res.statusCode).toBe(202);
      const cmp = await finished(a, res.json().id);
      expect(cmp).toMatchObject({ status: 'done', calls_planned: 12, calls_done: 9 });
      const byVariant = (i: number) => cmp.replays.find((r: Obj) => r.variant_index === i);
      expect(byVariant(0)).toMatchObject({ model: 'gpt-4o-mini', agent: { status: 'answered' } });
      expect(byVariant(1)).toMatchObject({ model: 'claude-haiku-5-5', agent: { status: 'answered' } });
      expect(byVariant(2)).toMatchObject({ agent: { status: 'diverged' } });
      // every model that took the original path was given exactly the same tool results
      expect(byVariant(1).agent.responses_hash).toBe(byVariant(0).agent.responses_hash);

      const score = (await a.inject({ url: `/api/comparisons/${cmp.id}/score`, headers: READ })).json();
      const [base, haiku, wrong] = score.variants;
      expect(base).toMatchObject({ baseline: true, vs_baseline: null, agent: 1, diverged: 0, exact: { hits: 1, n: 1 } });
      expect(haiku).toMatchObject({ vs_baseline: { hits: 1, n: 1 }, vs_original: { hits: 1, n: 1 }, exact: { hits: 1, n: 1 } });
      expect(wrong).toMatchObject({ diverged: 1, exact: { n: 0 }, vs_baseline: { n: 0 }, vs_original: { n: 0 } });

      // blind rating: the diverged answer is not in it; each answer shows what it would have sent
      const blind = (await a.inject({ url: `/api/comparisons/${cmp.id}/blind`, headers: READ })).json();
      expect(blind.items[0].answers).toHaveLength(3);
      expect(blind.items[0].answers.every((x: Obj) => x.would_send.length === 1 && x.would_send[0].tool_name === 'Send_Email')).toBe(true);

      // every model call is counted in the cost
      const cost = (await a.inject({ url: `/api/comparisons/${cmp.id}/cost`, headers: READ })).json();
      expect(cost.variants.map((v: Obj) => v.lines.reduce((n: number, l: Obj) => n + l.calls, 0))).toEqual([3, 3, 3]);
    });

    it('lets you relabel a tool read or write', async () => {
      const { app: a } = await start();
      const tools = (await a.inject({ url: '/api/workflows/wf_tools/tools', headers: READ })).json().items;
      expect(tools.map((t: Obj) => [t.name, t.kind, t.kind_source])).toEqual([
        ['Lookup_Customer', 'read', 'auto'],
        ['Send_Email', 'write', 'auto'],
      ]);
      const put = await a.inject({ method: 'PUT', url: '/api/workflows/wf_tools/tools/Send_Email/kind', headers: READ, payload: { kind: 'read' } });
      expect(put.json()).toEqual({ name: 'Send_Email', kind: 'read', kind_source: 'yours' });
      const body = (await post(a, '/api/replay', { ...step, model: 'gpt-4o-mini' })).json();
      // a read tool's text must match: the new draft has no saved response
      expect(body.agent.tool_calls[1]).toMatchObject({ would_have_called: false, kind: 'read', status: 'no_saved_response' });
      await a.inject({ method: 'PUT', url: '/api/workflows/wf_tools/tools/Send_Email/kind', headers: READ, payload: { kind: null } });
      expect((await a.inject({ url: '/api/workflows/wf_tools/tools', headers: READ })).json().items[1]).toMatchObject({ kind: 'write', kind_source: 'auto' });
      expect((await a.inject({ method: 'PUT', url: '/api/workflows/wf_tools/tools/Send_Email/kind', payload: { kind: 'read' } })).statusCode).toBe(401);
    });
  });
}
