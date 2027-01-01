/**
 * Scores: your reviews are the reference set (a corrected answer, else an answer marked good). Exact match,
 * your blind rating (no model names), and an optional AI judge labelled as an AI opinion; each shows how many
 * examples it rests on.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { createN8nClient } from '../src/n8n.js';
import { JUDGE_SYSTEM_PROMPT, blindToken, exactMatch, judgeVerdict, normalizeAnswer, originalTarget, referenceOf, seededShuffle } from '../src/score.js';
import type { Review } from '../src/types.js';

const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1', 'signature_backup_v2', 'daily_workflow_totals', 'reviews', 'error_group_state', 'trace_nodes', 'replays', 'comparisons', 'comparison_ratings', 'agent_tool_runs', 'tool_kinds'];

type Obj = Record<string, any>;
const json = (p: string): Obj => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const READ = { 'x-read-token': 'r' };
const ON: Partial<Config> = { readToken: 'r', replayWebhookUrl: 'http://n8n:5678/webhook/telescope-replay', replayWebhookToken: 't', replayMaxCalls: 20 };

const review = (extra: Partial<Review>): Review => ({
  execution_id: '1',
  node_name: 'AI Agent',
  run_index: 0,
  verdict: null,
  corrected_answer: null,
  note: null,
  prompt: null,
  answer: null,
  model: null,
  workflow_id: null,
  workflow_name: null,
  created_at: 0,
  updated_at: 0,
  ...extra,
});

describe('the reference set and how answers are matched', () => {
  it('uses a corrected answer first, else an answer marked good; a bad answer without a correction has none', () => {
    expect(referenceOf(review({ verdict: 'bad', corrected_answer: '4', answer: '5' }))).toEqual({ text: '4', kind: 'corrected' });
    expect(referenceOf(review({ verdict: 'good', corrected_answer: '4 exactly', answer: '4' }))).toEqual({ text: '4 exactly', kind: 'corrected' });
    expect(referenceOf(review({ verdict: 'good', answer: '4' }))).toEqual({ text: '4', kind: 'good' });
    expect(referenceOf(review({ verdict: 'bad', answer: '5' }))).toBeNull();
    expect(referenceOf(undefined)).toBeNull();
  });

  it('matches exactly after ignoring case, spacing, quotes and a final period', () => {
    expect(normalizeAnswer('  "Four."  ')).toBe('four');
    expect(exactMatch('four', { text: 'Four.', kind: 'good' })).toBe(true);
    expect(exactMatch('The  answer\nis 4', { text: 'the answer is 4', kind: 'good' })).toBe(true);
    expect(exactMatch('4', { text: 'four', kind: 'good' })).toBe(false);
    expect(exactMatch(null, { text: 'four', kind: 'good' })).toBe(false);
  });

  it("reads the judge's PASS or FAIL, and anything else as unclear", () => {
    expect(judgeVerdict('PASS - the same value')).toBe('pass');
    expect(judgeVerdict('**FAIL**: it says 5')).toBe('fail');
    expect(judgeVerdict('Probably the same')).toBe('unclear');
    expect(judgeVerdict(null)).toBe('unclear');
  });

  it('shuffles the same way every time for the same comparison and case', () => {
    const items = ['a', 'b', 'c', 'd', 'e'];
    expect(seededShuffle(items, 'c1/x')).toEqual(seededShuffle(items, 'c1/x'));
    expect([...seededShuffle(items, 'c1/x')].sort()).toEqual(items);
    expect(blindToken('c1', 'r1')).toMatch(/^[0-9a-f]{16}$/);
    expect(blindToken('c1', 'r1')).not.toBe(blindToken('c2', 'r1'));
  });
});

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`scoring a comparison on ${d.name}`, () => {
    let app: FastifyInstance | undefined;
    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    const cases = ['2001', '2002', '2003'].map((execution_id) => ({ execution_id, node_name: 'AI Agent', run_index: 0 }));
    const variants = [
      { provider: 'openai', model: 'terse-model' },
      { provider: 'anthropic', model: 'wordy-model' },
    ];

    async function start() {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      const store = new SqlStore(driver);
      await store.init();
      const workflow = json('./fixtures/workflow-ai.json');
      workflow.id = 'wf_ai_1';
      const n8nFetch = vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        const m = /\/executions\/(\d+)/.exec(url);
        if (m) {
          return Response.json({ ...json('./fixtures/execution-ai.json'), id: m[1], workflowId: 'wf_ai_1' });
        }
        return url.includes('/workflows/') ? Response.json(workflow) : Response.json({ message: 'Not Found' }, { status: 404 });
      });
      const replayFetch = vi.fn<typeof fetch>(async (_url, init) => {
        const b = JSON.parse(String(init!.body));
        if (b.system_prompt === JUDGE_SYSTEM_PROMPT) {
          // the judge: passes an answer that has the number in it
          const candidate = String(b.user_prompt).split('Candidate answer:\n')[1] ?? '';
          return Response.json({ answer: candidate.includes('4') ? 'PASS same value' : 'FAIL no number', model: b.model, input_tokens: 50, output_tokens: 4 });
        }
        return Response.json({ answer: b.model === 'terse-model' ? '4.' : 'The answer is four', model: b.model, input_tokens: 20, output_tokens: 5 });
      });
      const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', enrichDelayMs: 60_000, missedRunPollMs: 0, tracesEnabled: false, ...ON };
      app = await buildApp({ config, store, n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: n8nFetch }), logger: false, replayFetch });
      for (const c of cases) {
        await app.inject({ method: 'POST', url: '/ingest/run', payload: { execution_id: c.execution_id, workflow_id: 'wf_ai_1', workflow_name: 'Support Bot', status: 'success' } });
      }
      const base = { node_name: 'AI Agent', run_index: 0, note: null, prompt: 'Human: What is 2+2?', answer: '2 + 2 = 4', model: 'gpt-4o-mini' };
      await store.saveReview({ ...base, execution_id: '2001', verdict: 'bad', corrected_answer: '4' });
      await store.saveReview({ ...base, execution_id: '2002', verdict: 'good', corrected_answer: null });
      await store.saveReview({ ...base, execution_id: '2003', verdict: 'bad', corrected_answer: null });
      return { app, store, replayFetch };
    }

    async function until(a: FastifyInstance, url: string, done: (x: Obj) => boolean): Promise<Obj> {
      for (let i = 0; i < 150; i++) {
        const x = (await a.inject({ url, headers: READ })).json();
        if (done(x)) {
          return x;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`timed out waiting for ${url}`);
    }

    async function compared(a: FastifyInstance) {
      const res = await a.inject({ method: 'POST', url: '/api/comparisons', headers: READ, payload: { cases, variants, confirm_calls: 6 } });
      expect(res.statusCode).toBe(202);
      return until(a, `/api/comparisons/${res.json().id}`, (c) => c.status === 'done');
    }

    it('scores exact match against the reference set and says how many examples it rests on', async () => {
      const { app: a } = await start();
      const cmp = await compared(a);
      const score = (await a.inject({ url: `/api/comparisons/${cmp.id}/score`, headers: READ })).json();
      expect(score.references).toEqual({ total: 2, corrected: 1, good: 1, without: 1 });
      // terse "4." matches the corrected "4" but not the approved "2 + 2 = 4"; wordy matches neither
      expect(score.variants.map((v: Obj) => [v.label, v.model, v.exact])).toEqual([
        ['A', 'terse-model', { hits: 1, n: 2 }],
        ['B', 'wordy-model', { hits: 0, n: 2 }],
      ]);
      expect(score.best.exact).toBe('A');
      expect(score.best.blind).toBeNull();
      expect(score.few_examples).toBe(5);
    });

    it('lets you rate the answers blind, without model names, and scores your ratings', async () => {
      const { app: a } = await start();
      const cmp = await compared(a);
      const blind = (await a.inject({ url: `/api/comparisons/${cmp.id}/blind`, headers: READ })).json();
      expect(blind.items).toHaveLength(3);
      expect(blind.to_rate).toBe(9); // two variants and the original, per answer
      const text = JSON.stringify(blind);
      for (const hidden of ['terse-model', 'wordy-model', 'openai', 'anthropic', 'original', ...cmp.replays.map((r: Obj) => r.id)]) {
        expect(text).not.toContain(hidden);
      }
      expect(blind.items[0].answers.map((x: Obj) => x.label)).toEqual(['Answer 1', 'Answer 2', 'Answer 3']);

      // rate the wordy model's answers good and the terse model's bad
      const rate = (token: string, rating: string | null) =>
        a.inject({ method: 'PUT', url: `/api/comparisons/${cmp.id}/blind`, headers: READ, payload: { token, rating } });
      for (const r of cmp.replays) {
        expect((await rate(blindToken(cmp.id, r.id), r.model === 'wordy-model' ? 'good' : 'bad')).statusCode).toBe(200);
      }
      expect((await rate('0000000000000000', 'good')).statusCode).toBe(404);
      let score = (await a.inject({ url: `/api/comparisons/${cmp.id}/score`, headers: READ })).json();
      expect(score.variants.map((v: Obj) => v.blind)).toEqual([
        { hits: 0, n: 3 },
        { hits: 3, n: 3 },
      ]);
      expect(score.best.blind).toBe('B');
      expect(score.blind).toEqual({ to_rate: 9, rated: 6 });

      // the original can be rated too, and a rating can be taken back
      expect((await rate(blindToken(cmp.id, originalTarget({ execution_id: '2001', node_name: 'AI Agent', run_index: 0 })), 'good')).statusCode).toBe(200);
      await rate(blindToken(cmp.id, cmp.replays[0].id), null);
      score = (await a.inject({ url: `/api/comparisons/${cmp.id}/score`, headers: READ })).json();
      expect(score.original.blind).toEqual({ hits: 1, n: 1 });
      expect(score.blind.rated).toBe(6);
    });

    it("asks the AI judge only after you confirm the number of calls, and keeps its verdicts apart as the judge's", async () => {
      const { app: a, replayFetch } = await start();
      const cmp = await compared(a);
      const calls = replayFetch.mock.calls.length;
      const plan = (await a.inject({ method: 'POST', url: `/api/comparisons/${cmp.id}/judge/plan`, headers: READ, payload: { provider: 'openai', model: 'judge-model' } })).json();
      // the two answers with a reference, times two variants
      expect(plan).toMatchObject({ calls: 4, max_calls: 20, within_limit: true, without_reference: 1 });
      const judge = (body: Obj, headers = READ) => a.inject({ method: 'POST', url: `/api/comparisons/${cmp.id}/judge`, headers, payload: { provider: 'openai', model: 'judge-model', ...body } });
      expect((await judge({ confirm_calls: 4 }, {} as typeof READ)).statusCode).toBe(401);
      expect((await judge({})).json()).toMatchObject({ error: 'confirm_calls', calls: 4 });
      expect(replayFetch.mock.calls.length).toBe(calls);

      expect((await judge({ confirm_calls: 4 })).statusCode).toBe(202);
      const score = await until(a, `/api/comparisons/${cmp.id}/score`, (s) => s.judge.status === 'done');
      expect(replayFetch.mock.calls.length).toBe(calls + 4);
      expect(score.judge).toMatchObject({ status: 'done', provider: 'openai', model: 'judge-model', planned: 4, done: 4 });
      expect(score.variants.map((v: Obj) => v.judge)).toEqual([
        { hits: 2, n: 2, unclear: 0, errors: 0 },
        { hits: 0, n: 2, unclear: 0, errors: 0 },
      ]);
      expect(score.best.judge).toBe('A');
      // the judge never sees which model wrote an answer
      for (const [, init] of replayFetch.mock.calls.slice(calls)) {
        const b = JSON.parse(String(init!.body));
        expect(b.system_prompt).toBe(JUDGE_SYSTEM_PROMPT);
        expect(b.user_prompt).toMatch(/Reference answer:\n(4|2 \+ 2 = 4)\n\nCandidate answer:/);
        expect(b.user_prompt).not.toMatch(/terse-model|wordy-model/);
      }
      // exact match and your own ratings are unchanged by the judge
      expect(score.variants[0].exact).toEqual({ hits: 1, n: 2 });
      expect(score.variants[0].blind).toEqual({ hits: 0, n: 0 });
    });
  });
}
