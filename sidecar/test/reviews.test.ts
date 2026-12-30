import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createStore, postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { createN8nClient } from '../src/n8n.js';
import { normalizeRunPayload } from '../src/normalize.js';
import type { ReviewInput } from '../src/types.js';

const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1', 'signature_backup_v2', 'daily_workflow_totals', 'reviews'];
const DAY = 86_400_000;
const opts = { highTokenThreshold: 100_000 };
const day0 = Math.floor(1_797_000_000_000 / DAY) * DAY;

async function freshStore(d: { make: () => Driver }): Promise<SqlStore> {
  const driver = d.make();
  for (const t of TABLES) {
    await driver.exec(`DROP TABLE IF EXISTS ${t}`);
  }
  const store = new SqlStore(driver);
  await store.init();
  return store;
}

const review = (execution_id: string, extra: Partial<ReviewInput> = {}): ReviewInput => ({
  execution_id,
  node_name: 'AI Agent',
  run_index: 0,
  verdict: 'good',
  corrected_answer: null,
  note: null,
  prompt: 'What is 2+2?',
  answer: '2 + 2 = 4',
  model: 'gpt-4o-mini',
  ...extra,
});

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`reviews on ${d.name}`, () => {
    let store: SqlStore;
    const run = (id: string, ts: number) => store.upsert(normalizeRunPayload({ workflow_id: 'support', workflow_name: 'Support Bot', execution_id: id }, opts, ts));
    const state = async (id: string) => (await store.getByExecutionId(id))?.review_state;

    beforeAll(async () => {
      store = await freshStore(d);
    });
    afterAll(async () => store?.close());

    it('saves a review per AI answer, with a copy of the prompt and answer', async () => {
      await run('r1', day0);
      expect(await store.saveReview(review('missing'))).toBeNull(); // the run must be stored
      const saved = await store.saveReview(review('r1', { verdict: 'bad', corrected_answer: '4', note: 'should be terse' }));
      expect(saved).toMatchObject({
        execution_id: 'r1',
        node_name: 'AI Agent',
        run_index: 0,
        verdict: 'bad',
        corrected_answer: '4',
        note: 'should be terse',
        prompt: 'What is 2+2?',
        answer: '2 + 2 = 4',
        model: 'gpt-4o-mini',
        workflow_id: 'support',
        workflow_name: 'Support Bot',
      });
      expect(await state('r1')).toBe('bad');

      // editing replaces the verdict, correction and note, but never the saved prompt and answer
      const edited = await store.saveReview(review('r1', { verdict: 'good', prompt: 'changed', answer: 'changed' }));
      expect(edited).toMatchObject({ verdict: 'good', corrected_answer: null, note: null, prompt: 'What is 2+2?', answer: '2 + 2 = 4', created_at: saved!.created_at });
      expect(await store.reviews('r1')).toHaveLength(1);
    });

    it('sums up a run: good, bad, mixed or notes only', async () => {
      await run('r2', day0 + 1);
      await store.saveReview(review('r2', { verdict: null, note: 'check the tone' }));
      expect(await state('r2')).toBe('noted');
      await store.saveReview(review('r2', { node_name: 'OpenAI Chat Model', verdict: 'bad' }));
      expect(await state('r2')).toBe('bad');
      await store.saveReview(review('r2', { node_name: 'Writer', verdict: 'good' }));
      expect(await state('r2')).toBe('mixed');
      await run('r3', day0 + 2); // not reviewed
    });

    it('filters reviewed runs and runs with a good or bad answer', async () => {
      const ids = async (f: { reviewed?: boolean; review_verdict?: 'good' | 'bad' }) =>
        (await store.list({ ...f, limit: 10, offset: 0 })).items.map((r) => r.execution_id).sort();
      expect(await ids({ reviewed: true })).toEqual(['r1', 'r2']);
      expect(await ids({ reviewed: false })).toEqual(['r3']);
      expect(await ids({ review_verdict: 'good' })).toEqual(['r1', 'r2']); // r2 is mixed: it has a good one
      expect(await ids({ review_verdict: 'bad' })).toEqual(['r2']);
    });

    it('keeps reviewed runs and their webhook request past the retention, until the reviews are deleted', async () => {
      const base = { workflow_id: 'support', node_name: 'Webhook', node_type: 'n8n-nodes-base.webhook', webhook_url: null, method: 'POST', headers: {}, query: null, params: null, binary: null, truncated: false, captured_at: day0 };
      await store.savePayload({ ...base, execution_id: 'r1', body: { q: 'kept' }, ts: day0 });
      await store.savePayload({ ...base, execution_id: 'r3', body: { q: 'pruned' }, ts: day0 });
      const before = await store.daily({});
      expect(before.find((r) => r.workflow_id === 'support')).toMatchObject({ runs: 3 });

      expect(await store.prune(day0 + 10 * DAY)).toBe(1); // only r3
      expect((await store.list({ limit: 10, offset: 0 })).items.map((r) => r.execution_id).sort()).toEqual(['r1', 'r2']);
      expect(await store.getPayload('r1')).toMatchObject({ body: { q: 'kept' } });
      expect(await store.getPayload('r3')).toBeNull();
      // the day was saved whole, with the run that was pruned
      expect((await store.daily({})).find((r) => r.workflow_id === 'support')).toMatchObject({ runs: 3, source: 'daily' });

      // a later prune does not roll the day up again from the reviewed runs that are left
      expect(await store.prune(day0 + 11 * DAY)).toBe(0);
      expect((await store.daily({})).find((r) => r.workflow_id === 'support')).toMatchObject({ runs: 3 });

      // deleting one review keeps the run while it has another; deleting all lets it go
      expect(await store.deleteReviews('r2', { node_name: 'Writer', run_index: 0 })).toBe(1);
      expect(await state('r2')).toBe('bad');
      expect(await store.deleteReviews('r2')).toBe(2);
      expect(await state('r2')).toBeNull();
      expect(await store.prune(day0 + 12 * DAY)).toBe(1);
      expect(await store.getByExecutionId('r2')).toBeNull();
      expect(await store.getByExecutionId('r1')).not.toBeNull();
    });
  });
}

describe('reviews API', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const execution = JSON.parse(readFileSync(new URL('./fixtures/execution-ai.json', import.meta.url), 'utf8'));
  const workflow = JSON.parse(readFileSync(new URL('./fixtures/workflow-ai.json', import.meta.url), 'utf8'));

  async function start(n8nHas: (id: string) => boolean) {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/workflows/')) {
        return new Response(JSON.stringify(workflow), { status: 200 });
      }
      const id = /executions\/([^?]+)/.exec(url)?.[1] ?? '';
      return n8nHas(id) ? new Response(JSON.stringify({ ...execution, id }), { status: 200 }) : new Response('{}', { status: 404 });
    });
    const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', n8nBaseUrl: 'http://n8n:5678', n8nApiKey: 'k', enrichDelayMs: 60_000, missedRunPollMs: 0 };
    const store = await createStore(config);
    app = await buildApp({ config, store, n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: fetchMock }), logger: false });
    for (const id of ['1042', '2001']) {
      await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'wf_ai_1', workflow_name: 'Support Bot', execution_id: id } });
    }
    return app;
  }

  it('saves the prompt and answer from n8n, not from the request, and lists reviewed runs', async () => {
    const a = await start((id) => id === '1042');
    const put = await a.inject({
      method: 'PUT',
      url: '/api/executions/1042/reviews',
      payload: { node_name: 'OpenAI Chat Model', run_index: 0, verdict: 'bad', corrected_answer: '4', note: 'too wordy', prompt: 'forged', answer: 'forged' },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({
      verdict: 'bad',
      corrected_answer: '4',
      note: 'too wordy',
      prompt: 'System: You are a helpful assistant\nHuman: What is 2+2?',
      answer: '2 + 2 = 4',
      model: 'gpt-4o-mini',
    });
    expect((await a.inject('/api/executions/1042/reviews')).json().items).toHaveLength(1);
    const reviewed = (await a.inject('/api/executions?reviewed=true')).json();
    expect(reviewed.items.map((r: { execution_id: string; review_state: string }) => [r.execution_id, r.review_state])).toEqual([['1042', 'bad']]);
    expect((await a.inject('/api/executions?review_verdict=good')).json().total).toBe(0);
    expect((await a.inject('/api/executions?reviewed=false')).json().items.map((r: { execution_id: string }) => r.execution_id)).toEqual(['2001']);
  });

  it('falls back to what the drawer showed when n8n no longer has the run', async () => {
    const a = await start(() => false);
    const put = await a.inject({ method: 'PUT', url: '/api/executions/2001/reviews', payload: { node_name: 'AI Agent', run_index: 0, verdict: 'good', prompt: 'Hi', answer: 'Hello!' } });
    expect(put.json()).toMatchObject({ verdict: 'good', prompt: 'Hi', answer: 'Hello!' });
  });

  it('refuses empty reviews, unknown answers and unknown runs, and deletes reviews', async () => {
    const a = await start((id) => id === '1042');
    const put = (url: string, payload: Record<string, unknown>) => a.inject({ method: 'PUT', url, payload });
    expect((await put('/api/executions/1042/reviews', { node_name: 'AI Agent', run_index: 0 })).statusCode).toBe(400);
    expect((await put('/api/executions/1042/reviews', { node_name: 'AI Agent', run_index: 0, note: '   ' })).statusCode).toBe(400);
    expect((await put('/api/executions/1042/reviews', { node_name: 'AI Agent', run_index: 0, verdict: 'meh' })).statusCode).toBe(400);
    const unknownNode = await put('/api/executions/1042/reviews', { node_name: 'Set', run_index: 0, verdict: 'good' });
    expect(unknownNode.statusCode).toBe(400);
    expect(unknownNode.json().message).toMatch(/No AI answer at node "Set"/);
    expect((await put('/api/executions/9999/reviews', { node_name: 'AI Agent', run_index: 0, verdict: 'good' })).statusCode).toBe(404);

    await put('/api/executions/1042/reviews', { node_name: 'AI Agent', run_index: 0, verdict: 'good' });
    await put('/api/executions/1042/reviews', { node_name: 'OpenAI Chat Model', run_index: 0, verdict: 'bad' });
    expect((await a.inject({ method: 'DELETE', url: '/api/executions/1042/reviews?node_name=AI%20Agent' })).statusCode).toBe(400);
    expect((await a.inject({ method: 'DELETE', url: '/api/executions/1042/reviews?node_name=AI%20Agent&run_index=0' })).json()).toEqual({ deleted: 1 });
    expect((await a.inject('/api/executions/1042')).json().review_state).toBe('bad');
    expect((await a.inject({ method: 'DELETE', url: '/api/executions/1042/reviews' })).json()).toEqual({ deleted: 1 });
    expect((await a.inject('/api/executions/1042')).json().review_state).toBeNull();
  });

  it('allows the panel to send reviews from the browser', async () => {
    const a = await start(() => true);
    const pre = await a.inject({ method: 'OPTIONS', url: '/api/executions/1042/reviews', headers: { origin: 'http://grafana:3000', 'access-control-request-method': 'PUT' } });
    expect(pre.headers['access-control-allow-methods']).toMatch(/PUT/);
    expect(pre.headers['access-control-allow-methods']).toMatch(/DELETE/);
  });
});
