/**
 * Comparisons: saved AI steps replayed with 2 to 4 variants. Nothing runs until the user confirms the number of
 * calls, never more than REPLAY_MAX_CALLS; each answer is saved (masked) with its tokens, time and error.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { createN8nClient } from '../src/n8n.js';

const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1', 'signature_backup_v2', 'daily_workflow_totals', 'reviews', 'error_group_state', 'trace_nodes', 'replays', 'comparisons', 'agent_tool_runs', 'tool_kinds'];

type Obj = Record<string, any>;
const json = (p: string): Obj => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const READ = { 'x-read-token': 'r' };
const ON: Partial<Config> = { readToken: 'r', replayWebhookUrl: 'http://n8n:5678/webhook/telescope-replay', replayWebhookToken: 't', replayMaxCalls: 6 };

const case1042 = { execution_id: '1042', node_name: 'AI Agent', run_index: 0 };
const variants = [
  { provider: 'openai', model: 'gpt-4o-mini' },
  { provider: 'anthropic', model: 'claude-haiku-5-5', system_prompt: 'Answer in one word' },
];

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`comparisons on ${d.name}`, () => {
    let app: FastifyInstance | undefined;
    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    async function start(overrides: Partial<Config> = ON) {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      const store = new SqlStore(driver);
      await store.init();
      const execution = json('./fixtures/execution-ai.json');
      const workflow = json('./fixtures/workflow-ai.json');
      execution.workflowId = 'wf_ai_1';
      workflow.id = 'wf_ai_1';
      workflow.connections = { 'OpenAI Chat Model': { ai_languageModel: [[{ node: 'AI Agent', type: 'ai_languageModel', index: 0 }]] } };
      const n8nFetch = vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.includes('/executions/1042')) {
          return Response.json(execution);
        }
        if (url.includes('/workflows/wf_ai_1')) {
          return Response.json(workflow);
        }
        return Response.json({ message: 'Not Found' }, { status: 404 });
      });
      const replayFetch = vi.fn<typeof fetch>(async (_url, init) => {
        const body = JSON.parse(String(init!.body));
        if (body.model === 'broken-model') {
          return Response.json({ answer: null, error: 'model not found' });
        }
        return Response.json({ answer: `${body.model} says 4`, model: body.model, input_tokens: 20, output_tokens: 3, error: null });
      });
      const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', enrichDelayMs: 60_000, missedRunPollMs: 0, tracesEnabled: false, ...overrides };
      app = await buildApp({ config, store, n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: n8nFetch }), logger: false, replayFetch });
      await app.inject({ method: 'POST', url: '/ingest/run', payload: { execution_id: '1042', workflow_id: 'wf_ai_1', workflow_name: 'Support Bot', status: 'success' } });
      return { app, store, replayFetch, driver };
    }

    const post = (a: FastifyInstance, url: string, payload: Obj, headers: Record<string, string> = READ) => a.inject({ method: 'POST', url, headers, payload });

    async function finished(a: FastifyInstance, id: string): Promise<Obj> {
      for (let i = 0; i < 100; i++) {
        const c = (await a.inject({ url: `/api/comparisons/${id}`, headers: READ })).json();
        if (c.status !== 'running') {
          return c;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('comparison did not finish');
    }

    it('plans first: the number of calls, the limit, and which answers can be replayed; nothing is called', async () => {
      const { app: a, replayFetch } = await start();
      const plan = (await post(a, '/api/comparisons/plan', { cases: [case1042, { ...case1042, node_name: 'Nope' }], variants })).json();
      // an answer with no prompt makes no call
      expect(plan).toMatchObject({ calls: 2, max_calls: 6, within_limit: true, enabled: true, baseline: false, estimated: false });
      expect(plan.cases).toEqual([
        expect.objectContaining({ node_name: 'AI Agent', available: true, source: 'n8n', model: 'gpt-4o-mini' }),
        expect.objectContaining({ node_name: 'Nope', available: false }),
      ]);
      expect(plan.variants.map((v: Obj) => v.label)).toEqual(['A', 'B']);
      expect(replayFetch).not.toHaveBeenCalled();
      // the same answer picked twice counts once
      expect((await post(a, '/api/comparisons/plan', { cases: [case1042, case1042], variants })).json().calls).toBe(2);
    });

    it('runs only the confirmed number of calls, never more than REPLAY_MAX_CALLS, and only with READ_TOKEN', async () => {
      const { app: a, replayFetch } = await start();
      expect((await post(a, '/api/comparisons', { cases: [case1042], variants }, {})).statusCode).toBe(401);
      const unconfirmed = await post(a, '/api/comparisons', { cases: [case1042], variants });
      expect(unconfirmed.statusCode).toBe(409);
      expect(unconfirmed.json()).toMatchObject({ error: 'confirm_calls', calls: 2 });
      expect((await post(a, '/api/comparisons', { cases: [case1042], variants, confirm_calls: 3 })).statusCode).toBe(409);
      await a.close();
      const { app: b } = await start({ ...ON, replayMaxCalls: 1 });
      const tooMany = await post(b, '/api/comparisons', { cases: [case1042], variants, confirm_calls: 2 });
      expect(tooMany.statusCode).toBe(409);
      expect(tooMany.json()).toMatchObject({ error: 'too_many_calls', message: expect.stringMatching(/up to 2 model calls; the limit is 1/) });
      expect((await post(b, '/api/comparisons', { cases: [case1042], variants: [variants[0]] , confirm_calls: 1 })).statusCode).toBe(400);
      expect(replayFetch).not.toHaveBeenCalled();
    });

    it('replays each answer with each variant and saves the answers side by side, with tokens, time and errors', async () => {
      const { app: a, replayFetch } = await start();
      const three = [...variants, { provider: 'openai', model: 'broken-model', label: 'Broken' }];
      const res = await post(a, '/api/comparisons', { name: 'Cheaper models', cases: [case1042, { ...case1042, node_name: 'Nope' }], variants: three, confirm_calls: 3 });
      expect(res.statusCode).toBe(202);
      const cmp = await finished(a, res.json().id);
      expect(cmp).toMatchObject({ name: 'Cheaper models', status: 'done', calls_planned: 3, calls_done: 3 });
      // the answer without a prompt makes no model call
      expect(replayFetch).toHaveBeenCalledTimes(3);
      const sent = replayFetch.mock.calls.map((c) => JSON.parse(String(c[1]!.body)));
      expect(sent.find((s) => s.model === 'claude-haiku-5-5')).toMatchObject({ provider: 'anthropic', system_prompt: 'Answer in one word', user_prompt: 'What is 2+2?' });
      expect(sent.find((s) => s.model === 'gpt-4o-mini')).toMatchObject({ system_prompt: 'You are a helpful assistant' });

      const byCell = (node: string, v: number) => cmp.replays.find((r: Obj) => r.node_name === node && r.variant_index === v);
      expect(byCell('AI Agent', 0)).toMatchObject({ answer: 'gpt-4o-mini says 4', input_tokens: 20, output_tokens: 3, error: null, original_answer: '2 + 2 = 4' });
      expect(byCell('AI Agent', 1)).toMatchObject({ answer: 'claude-haiku-5-5 says 4', edited: true });
      expect(byCell('AI Agent', 2)).toMatchObject({ answer: null, error: 'model not found' });
      expect(byCell('Nope', 0)).toMatchObject({ answer: null, error: expect.stringMatching(/No prompt to replay/) });
      expect(byCell('AI Agent', 0).duration_ms).toBeGreaterThanOrEqual(0);

      // saved, listed, and not runs
      expect((await a.inject({ url: '/api/comparisons', headers: READ })).json().items).toEqual([expect.objectContaining({ id: cmp.id, status: 'done' })]);
      expect((await a.inject({ url: '/api/stats', headers: READ })).json().total).toBe(1);

      // deleted with its replays
      expect((await a.inject({ method: 'DELETE', url: `/api/comparisons/${cmp.id}`, headers: READ })).json()).toEqual({ deleted: true });
      expect((await a.inject({ url: `/api/comparisons/${cmp.id}`, headers: READ })).statusCode).toBe(404);
      expect((await a.inject({ url: '/api/executions/1042/replays', headers: READ })).json().items).toEqual([]);
    });

    it('stays off until replay is set up', async () => {
      const { app: a, replayFetch } = await start({ readToken: 'r' });
      const plan = (await post(a, '/api/comparisons/plan', { cases: [case1042], variants })).json();
      expect(plan).toMatchObject({ enabled: false, reason: expect.stringMatching(/REPLAY_WEBHOOK_URL/) });
      expect((await post(a, '/api/comparisons', { cases: [case1042], variants, confirm_calls: 2 })).json().error).toBe('replay_off');
      expect(replayFetch).not.toHaveBeenCalled();
    });

    it('marks a comparison left running by a stopped sidecar as interrupted, and lists reviews to compare', async () => {
      const { store, driver } = await start();
      const cmp = await store.saveComparison({ name: null, cases: [case1042], variants: [{ label: 'A', provider: 'openai', model: 'm', system_prompt: 'mail ana@example.com' }, { label: 'B', provider: 'openai', model: 'n', system_prompt: null }], calls_planned: 2 });
      expect((await store.comparison(cmp.id))!.variants[0]!.system_prompt).not.toContain('ana@example.com');
      await new SqlStore(driver).init();
      expect(await store.comparison(cmp.id)).toMatchObject({ status: 'interrupted' });

      await store.saveReview({ ...case1042, verdict: 'good', corrected_answer: null, note: null, prompt: 'p', answer: 'a', model: 'gpt-4o-mini' });
      expect(await store.allReviews()).toEqual([expect.objectContaining({ execution_id: '1042', node_name: 'AI Agent', verdict: 'good' })]);
      expect(await store.allReviews({ verdict: 'bad' })).toEqual([]);
    });
  });
}
