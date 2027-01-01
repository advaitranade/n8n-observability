/**
 * Replay: one AI step's prompt sent again through the Telescope Replay webhook. One model call with no tools,
 * never the original workflow; off until the webhook, its token and READ_TOKEN are set; saved masked; never a run.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, replayDisabledReason, type Config } from '../src/config.js';
import { postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { inspectExecution } from '../src/inspector.js';
import { createN8nClient } from '../src/n8n.js';
import { MASKED_COPY_NOTE, callReplayWebhook, promptsOf, sourceFromInspection, splitLabelled } from '../src/replay.js';
import { classifyWorkflow, isHelperKind, webhookPathOf } from '../src/workflows.js';

const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1', 'signature_backup_v2', 'daily_workflow_totals', 'reviews', 'error_group_state', 'trace_nodes', 'replays', 'agent_tool_runs', 'tool_kinds'];

type Obj = Record<string, any>;
const json = (p: string): Obj => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const template = json('../../n8n-templates/telescope-replay.json');

/** The AI fixture: an agent with an OpenAI model whose input holds "System: ...\nHuman: ...", plus a Send email tool. */
function aiRun(): { execution: Obj; workflow: Obj } {
  const execution = json('./fixtures/execution-ai.json');
  const workflow = json('./fixtures/workflow-ai.json');
  execution.workflowId = 'wf_ai_1';
  // a prompt with an email address in it: replays send it as it is, but save it masked
  execution.data.resultData.runData['OpenAI Chat Model'][0].inputOverride.ai_languageModel[0][0].json.messages = [
    'System: You are a helpful assistant\nHuman: What is 2+2? Reply to ana@example.com',
  ];
  workflow.id = 'wf_ai_1';
  workflow.nodes.push({ name: 'Send email', type: 'n8n-nodes-base.gmailTool', parameters: {} });
  workflow.connections = {
    Webhook: { main: [[{ node: 'AI Agent', type: 'main', index: 0 }]] },
    'OpenAI Chat Model': { ai_languageModel: [[{ node: 'AI Agent', type: 'ai_languageModel', index: 0 }]] },
    'Send email': { ai_tool: [[{ node: 'AI Agent', type: 'ai_tool', index: 0 }]] },
    'AI Agent': { main: [[{ node: 'Format Reply', type: 'main', index: 0 }]] },
  };
  return { execution, workflow };
}

describe('the Telescope Replay template', () => {
  const nodes: Obj[] = template.nodes;
  const byName = (n: string) => nodes.find((x) => x.name === n)!;

  it('is a header-authenticated webhook and one model call, with no tools and no other side effects', () => {
    const hook = nodes.find((n) => n.type === 'n8n-nodes-base.webhook')!;
    expect(hook.parameters).toMatchObject({ httpMethod: 'POST', path: 'telescope-replay', authentication: 'headerAuth', responseMode: 'responseNode' });
    // only these node types: no agent, no tool, no email, no CRM, no sub-workflow
    expect(new Set(nodes.map((n) => n.type))).toEqual(
      new Set(['n8n-nodes-base.webhook', 'n8n-nodes-base.code', 'n8n-nodes-base.switch', 'n8n-nodes-base.httpRequest', 'n8n-nodes-base.respondToWebhook'])
    );
    const calls = nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest');
    expect(calls.map((n) => n.parameters.url).sort()).toEqual(['https://api.anthropic.com/v1/messages', 'https://api.openai.com/v1/chat/completions']);
    // keys come from n8n credentials, never from the request or the template
    expect(calls.map((n) => n.parameters.nodeCredentialType).sort()).toEqual(['anthropicApi', 'openAiApi']);
    expect(JSON.stringify(template)).not.toMatch(/sk-|api[_-]?key"\s*:/i);
    expect(Object.values(template.connections).flatMap((c: any) => Object.keys(c))).toEqual(expect.arrayContaining(['main']));
    expect(Object.values(template.connections).every((c: any) => Object.keys(c).every((k) => k === 'main'))).toBe(true);
    expect(classifyWorkflow(template)).toMatchObject({ replay: true });
    expect(isHelperKind(classifyWorkflow(template))).toBe(true);
  });

  it('sends a plain prompt without tools and answers with the text, tokens and model', () => {
    // n8n's ={{ }} expressions and Code nodes, evaluated with a request
    const expr = (s: string, $json: Obj) => new Function('$json', `return (${s.replace(/^=\{\{|\}\}$/g, '')});`)($json);
    const code = (name: string, input: Obj, ref: Obj = {}) =>
      new Function('$input', '$', byName(name).parameters.jsCode)({ first: () => ({ json: input }) }, () => ({ first: () => ({ json: ref }) }))[0].json;

    const req = code('Check the request', { body: { provider: 'openai', model: 'gpt-4o-mini', system_prompt: 'Be terse', user_prompt: 'Hi', max_output_tokens: 100 } });
    expect(req).toMatchObject({ provider: 'openai', model: 'gpt-4o-mini', error: null });
    expect(expr(byName('Provider').parameters.output, req)).toBe(0);
    expect(expr(byName('Provider').parameters.output, { ...req, provider: 'anthropic' })).toBe(1);
    expect(code('Check the request', { body: { provider: 'other', model: 'x', user_prompt: 'Hi' } }).error).toMatch(/provider/);

    const openaiBody = JSON.parse(expr(byName('OpenAI: one model call (runs no tool)').parameters.jsonBody, req));
    expect(openaiBody).toEqual({ model: 'gpt-4o-mini', messages: [{ role: 'system', content: 'Be terse' }, { role: 'user', content: 'Hi' }], max_completion_tokens: 100 });
    const anthropicReq = code('Check the request', { body: { provider: 'anthropic', model: 'claude-x', system_prompt: 'Be terse', user_prompt: 'Hi', max_output_tokens: 100 } });
    const anthropicBody = JSON.parse(expr(byName('Anthropic: one model call (runs no tool)').parameters.jsonBody, anthropicReq));
    expect(anthropicBody).toEqual({ model: 'claude-x', max_tokens: 100, system: 'Be terse', messages: [{ role: 'user', content: 'Hi' }] });
    for (const body of [openaiBody, anthropicBody]) {
      expect(body).not.toHaveProperty('tools');
      expect(body).not.toHaveProperty('functions');
    }

    expect(code('OpenAI answer', { model: 'gpt-4o-mini-2024', choices: [{ message: { content: '4' } }], usage: { prompt_tokens: 12, completion_tokens: 1 } }, req)).toEqual({
      answer: '4',
      tool_calls: [],
      model: 'gpt-4o-mini-2024',
      input_tokens: 12,
      output_tokens: 1,
      error: null,
    });
    expect(code('Anthropic answer', { model: 'claude-x', content: [{ type: 'text', text: '4' }], usage: { input_tokens: 9, output_tokens: 2 } }, req)).toMatchObject({
      answer: '4',
      input_tokens: 9,
      output_tokens: 2,
      error: null,
    });
    expect(code('OpenAI answer', { error: { message: 'Incorrect API key provided' } }, req)).toMatchObject({ answer: null, error: 'Incorrect API key provided' });
  });
});

describe('reading the prompt of an AI step', () => {
  it('splits n8n chat prompts into the system prompt and the user prompt', () => {
    expect(promptsOf(splitLabelled('System: You are terse\nHuman: What is 2+2?'))).toEqual({ system_prompt: 'You are terse', user_prompt: 'What is 2+2?' });
    expect(promptsOf(splitLabelled('[system] Be kind\n\n[human] Hello'))).toEqual({ system_prompt: 'Be kind', user_prompt: 'Hello' });
    expect(promptsOf(splitLabelled('just a question'))).toEqual({ system_prompt: '', user_prompt: 'just a question' });
    // a conversation keeps its turns
    expect(promptsOf(splitLabelled('System: S\nHuman: a\nAI: b\nHuman: c')).user_prompt).toBe('Human: a\n\nAI: b\n\nHuman: c');
  });

  it("takes an agent's prompts from its model node, and names the tools the replay leaves out", () => {
    const { execution, workflow } = aiRun();
    const inspection = inspectExecution(execution, { maxItemsPerNode: 50, workflow, n8nUrl: null });
    const agent = sourceFromInspection(inspection, workflow, 'AI Agent', 0)!;
    expect(agent).toMatchObject({
      source: 'n8n',
      provider: 'openai',
      model: 'gpt-4o-mini',
      system_prompt: 'You are a helpful assistant',
      user_prompt: 'What is 2+2? Reply to ana@example.com',
      original_answer: '2 + 2 = 4',
      original_tools: ['Send email'],
    });
    expect(agent.notes.join(' ')).toMatch(/could use tools \(Send email\); this replay called the model with no tools/);
    const model = sourceFromInspection(inspection, workflow, 'OpenAI Chat Model', 0)!;
    expect(model).toMatchObject({ system_prompt: 'You are a helpful assistant', original_tools: ['Send email'] });
    expect(sourceFromInspection(inspection, workflow, 'Format Reply', 0)).toBeNull();
    // without tools there is no tools note
    delete workflow.connections['Send email'];
    expect(sourceFromInspection(inspection, workflow, 'AI Agent', 0)!.notes).toEqual([]);
  });

  it('turns replay on only with the webhook, its token and READ_TOKEN', () => {
    expect(replayDisabledReason(loadConfig({}))).toBe('Replay is off: set REPLAY_WEBHOOK_URL, REPLAY_WEBHOOK_TOKEN, READ_TOKEN on the sidecar.');
    expect(replayDisabledReason(loadConfig({ REPLAY_WEBHOOK_URL: 'http://n8n:5678/webhook/telescope-replay', REPLAY_WEBHOOK_TOKEN: 't' }))).toMatch(/READ_TOKEN/);
    expect(replayDisabledReason(loadConfig({ REPLAY_WEBHOOK_URL: 'http://n8n:5678/webhook/telescope-replay', REPLAY_WEBHOOK_TOKEN: 't', READ_TOKEN: 'r' }))).toBeNull();
    expect(webhookPathOf('http://n8n:5678/webhook/My-Replay/')).toBe('my-replay');
    // a renamed webhook path is still recognised as the replay workflow
    const renamed = { ...template, nodes: template.nodes.map((n: Obj) => (n.type.endsWith('.webhook') ? { ...n, parameters: { ...n.parameters, path: 'my-replay' } } : n)) };
    expect(classifyWorkflow(renamed).replay).toBe(false);
    expect(classifyWorkflow(renamed, [], ['my-replay']).replay).toBe(true);
  });

  it('reports webhook failures as errors instead of throwing', async () => {
    const call = { provider: 'openai' as const, model: 'm', system_prompt: '', user_prompt: 'hi', max_output_tokens: 10 };
    const at = (fetchImpl: typeof fetch) => callReplayWebhook({ url: 'http://n8n/webhook/telescope-replay', token: 't', timeoutMs: 1000, fetchImpl }, call);
    expect((await at(async () => new Response('', { status: 403 }))).error).toMatch(/REPLAY_WEBHOOK_TOKEN/);
    expect((await at(async () => new Response('{"message":"not registered"}', { status: 404 }))).error).toMatch(/published/);
    expect((await at(async () => Promise.reject(new TypeError('fetch failed')))).error).toMatch(/Cannot reach/);
    expect((await at(async () => new Response('<html>', { status: 200 }))).error).toMatch(/JSON/);
  });
});

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`replay API on ${d.name}`, () => {
    let app: FastifyInstance | undefined;
    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    const READ = { 'x-read-token': 'r' };
    const REPLAY_ON: Partial<Config> = { readToken: 'r', replayWebhookUrl: 'http://n8n:5678/webhook/telescope-replay', replayWebhookToken: 'replay-secret' };

    async function start(overrides: Partial<Config> = {}, opts: { n8nHasRun?: boolean; replayFetch?: typeof fetch } = {}) {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      const store = new SqlStore(driver);
      await store.init();
      const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', enrichDelayMs: 60_000, missedRunPollMs: 0, tracesEnabled: false, ...overrides };
      const { execution, workflow } = aiRun();
      const n8nFetch = vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.includes('/executions/1042') && opts.n8nHasRun !== false) {
          return Response.json(execution);
        }
        if (url.includes('/workflows/wf_ai_1')) {
          return Response.json(workflow);
        }
        return Response.json({ message: 'Not Found' }, { status: 404 });
      });
      const replayFetch = vi.fn<typeof fetch>(
        opts.replayFetch ??
          (async () => Response.json({ answer: 'Four. (ana@example.com)', model: 'gpt-4o-mini-2024-07-18', input_tokens: 21, output_tokens: 6, error: null }))
      );
      app = await buildApp({
        config,
        store,
        n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: n8nFetch }),
        logger: false,
        replayFetch,
      });
      await app.inject({ method: 'POST', url: '/ingest/run', payload: { execution_id: '1042', workflow_id: 'wf_ai_1', workflow_name: 'Support Bot', status: 'success' } });
      return { app, store, replayFetch, n8nFetch };
    }

    const replay = (a: FastifyInstance, body: Obj = {}, headers: Record<string, string> = READ) =>
      a.inject({ method: 'POST', url: '/api/replay', headers, payload: { execution_id: '1042', node_name: 'AI Agent', run_index: 0, ...body } });

    it('stays off, and calls nothing, until the webhook, its token and READ_TOKEN are set', async () => {
      const { app: a, replayFetch } = await start({ replayWebhookUrl: 'http://n8n:5678/webhook/telescope-replay', replayWebhookToken: 't' });
      expect((await a.inject({ url: '/api/replay/status' })).json()).toMatchObject({ enabled: false, reason: expect.stringMatching(/READ_TOKEN/) });
      const res = await replay(a, {}, {});
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('replay_off');
      expect(replayFetch).not.toHaveBeenCalled();
    });

    it('needs READ_TOKEN on every replay call', async () => {
      const { app: a, replayFetch } = await start(REPLAY_ON);
      expect((await replay(a, {}, {})).statusCode).toBe(401);
      expect((await replay(a, {}, { 'x-read-token': 'wrong' })).statusCode).toBe(401);
      expect(replayFetch).not.toHaveBeenCalled();
      expect((await a.inject({ url: '/api/replay/status', headers: READ })).json()).toMatchObject({ enabled: true, reason: null });
    });

    it('replays one AI step: one webhook call with the prompt and no tools; answer, tokens and time; saved masked; not a run', async () => {
      const { app: a, store, replayFetch } = await start(REPLAY_ON);
      const src = await a.inject({ url: '/api/executions/1042/replay-source?node_name=AI%20Agent&run_index=0', headers: READ });
      expect(src.json()).toMatchObject({ source: 'n8n', provider: 'openai', model: 'gpt-4o-mini', system_prompt: 'You are a helpful assistant', original_tools: ['Send email'] });

      const res = await replay(a);
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toMatchObject({
        answer: 'Four. (ana@example.com)',
        answer_model: 'gpt-4o-mini-2024-07-18',
        input_tokens: 21,
        output_tokens: 6,
        error: null,
        edited: false,
        provider: 'openai',
        model: 'gpt-4o-mini',
        original_answer: '2 + 2 = 4',
        original_tools: ['Send email'],
        source: 'n8n',
      });
      expect(body.duration_ms).toBeGreaterThanOrEqual(0);
      // a run from before tool calls were saved: labelled, and replayed once with no tools
      expect(body.notes.join(' ')).toMatch(/No tool data: the original step could use tools \(Send email\).*not an agent test/);
      expect(body).toMatchObject({ tool_mode: 'no_tool_data', agent: null });

      // exactly one call, to the Replay webhook, with its token, and no tools in it
      expect(replayFetch).toHaveBeenCalledTimes(1);
      const [url, init] = replayFetch.mock.calls[0]!;
      expect(url).toBe('http://n8n:5678/webhook/telescope-replay');
      expect((init!.headers as Record<string, string>)['X-Replay-Token']).toBe('replay-secret');
      const sent = JSON.parse(String(init!.body));
      expect(sent).toEqual({
        provider: 'openai',
        model: 'gpt-4o-mini',
        system_prompt: 'You are a helpful assistant',
        user_prompt: 'What is 2+2? Reply to ana@example.com',
        max_output_tokens: 2048,
      });

      // the saved copy is masked
      const saved = (await a.inject({ url: '/api/executions/1042/replays?node_name=AI%20Agent&run_index=0', headers: READ })).json().items;
      expect(saved).toHaveLength(1);
      expect(saved[0].user_prompt).not.toContain('ana@example.com');
      expect(saved[0].answer).not.toContain('ana@example.com');
      expect(saved[0].answer).toMatch(/^Four\./);

      // a replay is never a run: stats and the run list do not change
      const stats = (await a.inject({ url: '/api/stats', headers: READ })).json();
      expect(stats.total).toBe(1);
      expect((await store.list({ limit: 50, offset: 0 })).total).toBe(1);
    });

    it('sends the edited prompt and model, and marks the replay edited', async () => {
      const { app: a, replayFetch } = await start(REPLAY_ON);
      const res = await replay(a, { provider: 'anthropic', model: 'claude-haiku-5-5', system_prompt: 'Answer in one word', user_prompt: 'What is 2+2?' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ edited: true, provider: 'anthropic', model: 'claude-haiku-5-5', original_model: 'gpt-4o-mini' });
      expect(JSON.parse(String(replayFetch.mock.calls[0]![1]!.body))).toMatchObject({ provider: 'anthropic', model: 'claude-haiku-5-5', system_prompt: 'Answer in one word' });
      expect((await replay(a, { user_prompt: '  ' })).statusCode).toBe(400);
      expect((await replay(a, { node_name: 'Format Reply' })).statusCode).toBe(404);
    });

    it('replays the masked copy saved with a review when n8n no longer has the run, and says so', async () => {
      const { app: a, store, replayFetch } = await start(REPLAY_ON, { n8nHasRun: false });
      await store.saveReview({
        execution_id: '1042',
        node_name: 'AI Agent',
        run_index: 0,
        verdict: 'bad',
        corrected_answer: '4',
        note: null,
        prompt: 'System: You are a helpful assistant\nHuman: What is 2+2? Reply to ana@example.com',
        answer: '2 + 2 = 4',
        model: 'gpt-4o-mini',
      });
      const src = (await a.inject({ url: '/api/executions/1042/replay-source?node_name=AI%20Agent&run_index=0', headers: READ })).json();
      expect(src).toMatchObject({ source: 'masked_copy', provider: 'openai', system_prompt: 'You are a helpful assistant' });
      expect(src.notes).toContain(MASKED_COPY_NOTE);
      const res = await replay(a);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ source: 'masked_copy' });
      // the masked text is what was sent: the original is not available any more
      expect(JSON.parse(String(replayFetch.mock.calls[0]![1]!.body)).user_prompt).not.toContain('ana@example.com');
      // nothing to replay at all without n8n's copy or a review
      expect((await replay(a, { node_name: 'Other' })).statusCode).toBe(404);
    });

    it('saves a failed replay with its error', async () => {
      const { app: a, store } = await start(REPLAY_ON, { replayFetch: async () => Response.json({ answer: null, error: 'Incorrect API key provided' }) });
      const res = await replay(a);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ answer: null, error: 'Incorrect API key provided' });
      expect((await store.replays('1042'))[0]).toMatchObject({ error: 'Incorrect API key provided', answer: null });
    });

    it('does not record runs of the Replay workflow sent by an error workflow', async () => {
      const { app: a, store } = await start(REPLAY_ON);
      const res = await a.inject({
        method: 'POST',
        url: '/ingest/error',
        payload: { execution: { id: '2001', error: { message: 'boom' } }, workflow: { id: 'wf_replay', name: 'Telescope Replay' } },
      });
      expect(res.statusCode).toBe(202);
      expect(await store.getByExecutionId('2001')).toBeNull();
    });
  });
}
