/**
 * Cost: tokens per model times the prices in a file you edit. No price is built in or guessed: an unlisted
 * model shows "no price set". Costs from estimated tokens are marked.
 */
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { UNKNOWN_MODEL, costOf, modelTokensOf, mergeModelTokens } from '../src/cost.js';
import { postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { Enricher } from '../src/enricher.js';
import { inspectExecution } from '../src/inspector.js';
import { createN8nClient } from '../src/n8n.js';
import { PriceBook, parsePrices } from '../src/prices.js';
import { traceModelTokens } from '../src/traces.js';
import type { TraceNode } from '../src/types.js';

const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1', 'signature_backup_v2', 'daily_workflow_totals', 'reviews', 'error_group_state', 'trace_nodes', 'replays', 'comparisons', 'comparison_ratings', 'run_model_tokens', 'agent_tool_runs', 'tool_kinds'];

type Obj = Record<string, any>;
const json = (p: string): Obj => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'telescope-prices-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let fileNo = 0;
function pricesFile(doc: unknown): string {
  const p = join(dir, `prices-${++fileNo}.json`);
  writeFileSync(p, typeof doc === 'string' ? doc : JSON.stringify(doc));
  return p;
}
const PRICES = {
  currency: 'usd',
  models: {
    _note: 'ignored',
    'cheap-model': { input_per_million: 1, output_per_million: 4, aliases: ['cheap-model-2026-01-01'] },
    'big-model': { input_per_million: 10, output_per_million: 30 },
    broken: { input_per_million: 'free' },
  },
};

describe('the prices file', () => {
  it('reads prices per million tokens, with aliases, case ignored; never makes one up', () => {
    const book = new PriceBook(pricesFile(PRICES));
    expect(book.current()).toMatchObject({ loaded: true, currency: 'USD', error: expect.stringContaining('"broken"') });
    expect(book.priceOf('Cheap-Model')).toMatchObject({ model: 'cheap-model', input_per_million: 1, output_per_million: 4 });
    expect(book.priceOf('cheap-model-2026-01-01')?.model).toBe('cheap-model');
    for (const unknown of ['gpt-4o-mini', 'cheap', 'broken', '_note', '', null]) {
      expect(book.priceOf(unknown)).toBeNull();
    }
  });

  it('has no prices without a file, or with an unreadable one, and says why', () => {
    expect(new PriceBook(undefined).current()).toMatchObject({ loaded: false, error: 'PRICES_FILE is not set', prices: [] });
    expect(new PriceBook(join(dir, 'none.json')).current()).toMatchObject({ loaded: false, error: expect.stringContaining('no price set') });
    const bad = new PriceBook(pricesFile('{ not json'));
    expect(bad.current()).toMatchObject({ loaded: false, error: expect.stringContaining('could not be read') });
    expect(bad.priceOf('cheap-model')).toBeNull();
  });

  it('reads the file again when it changes', () => {
    const p = pricesFile(PRICES);
    const book = new PriceBook(p);
    expect(book.priceOf('new-model')).toBeNull();
    writeFileSync(p, JSON.stringify({ models: { 'new-model': { input_per_million: 2, output_per_million: 2 } } }));
    const later = new Date(Date.now() + 5000);
    utimesSync(p, later, later);
    expect(book.priceOf('new-model')).toMatchObject({ input_per_million: 2 });
    expect(book.priceOf('cheap-model')).toBeNull();
  });

  it('ships an example that sets no prices', () => {
    const example = parsePrices(readFileSync(new URL('../../prices/prices.example.json', import.meta.url), 'utf8'));
    expect(example.prices).toEqual([]);
    expect(example.problems).toEqual([]);
  });
});

describe('cost of tokens per model', () => {
  const book = new PriceBook(pricesFile(PRICES));

  it('prices each model, shows "no price set" for others, and marks estimated tokens', () => {
    const s = costOf(
      [
        { model: 'cheap-model', input_tokens: 1_000_000, output_tokens: 500_000, calls: 2, estimated: false },
        { model: 'big-model', input_tokens: 1000, output_tokens: 1000, calls: 1, estimated: true },
        { model: 'mystery-model', input_tokens: 50, output_tokens: 5, calls: 1, estimated: false },
        { model: UNKNOWN_MODEL, input_tokens: 9, output_tokens: 1, calls: 1, estimated: false },
      ],
      book
    );
    expect(s.lines.map((l) => [l.model, l.cost])).toEqual([
      ['cheap-model', 3],
      ['big-model', 0.04],
      ['mystery-model', null],
      [UNKNOWN_MODEL, null],
    ]);
    expect(s).toMatchObject({ currency: 'USD', cost: 3.04, estimated: true, complete: false, unpriced_models: ['mystery-model', UNKNOWN_MODEL] });
    expect(costOf([], book)).toMatchObject({ cost: null, complete: true, lines: [] });
    expect(costOf([{ model: 'mystery-model', input_tokens: 1, output_tokens: 1, calls: 1, estimated: false }], book).cost).toBeNull();
  });

  it('takes tokens per model from execution data, each call once, and from trace spans', () => {
    const inspection = inspectExecution(json('./fixtures/execution-ai.json'), { maxItemsPerNode: 50, n8nUrl: null, workflow: json('./fixtures/workflow-ai.json') });
    expect(modelTokensOf(inspection)).toEqual([{ model: 'gpt-4o-mini', input_tokens: 25, output_tokens: 7, calls: 1, estimated: false }]);
    const span = (over: Partial<TraceNode>): TraceNode =>
      ({ execution_id: '1', span_id: String(Math.random()), node_name: 'n', status: 'ok', operation: 'chat', model: 'cheap-model', input_tokens: 10, output_tokens: 2, usage_reported: true, ...over }) as TraceNode;
    expect(
      traceModelTokens([span({}), span({ input_tokens: 5, output_tokens: 1, usage_reported: false }), span({ operation: 'invoke_agent', input_tokens: 15, output_tokens: 3 }), span({ model: null })])
    ).toEqual([
      { model: 'cheap-model', input_tokens: 15, output_tokens: 3, calls: 2, estimated: true },
      { model: UNKNOWN_MODEL, input_tokens: 10, output_tokens: 2, calls: 1, estimated: false },
    ]);
    expect(mergeModelTokens([{ model: 'a', input_tokens: 1, output_tokens: null, calls: 1, estimated: false }, { model: 'a', input_tokens: 2, output_tokens: 3, calls: 1, estimated: true }])).toEqual([
      { model: 'a', input_tokens: 3, output_tokens: 3, calls: 2, estimated: true },
    ]);
  });
});

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`cost on ${d.name}`, () => {
    let app: FastifyInstance | undefined;
    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    async function freshStore() {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      const store = new SqlStore(driver);
      await store.init();
      return store;
    }

    async function start(extra: Partial<Config> = {}) {
      const store = await freshStore();
      const n8nFetch = vi.fn<typeof fetch>(async () => Response.json({ message: 'Not Found' }, { status: 404 }));
      const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', enrichDelayMs: 60_000, missedRunPollMs: 0, pricesFile: pricesFile(PRICES), ...extra };
      app = await buildApp({ config, store, n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: n8nFetch }), logger: false });
      const run = async (id: string, workflow: string, extraRun: Obj = {}) =>
        app!.inject({ method: 'POST', url: '/ingest/run', payload: { execution_id: id, workflow_id: workflow, workflow_name: workflow === 'wf_a' ? 'Support Bot' : 'Triage', status: 'success', ...extraRun } });
      await run('3001', 'wf_a');
      await run('3002', 'wf_a');
      await run('3003', 'wf_b');
      await run('3004', 'wf_b', { mode: 'manual' });
      await store.saveModelTokens('3001', [{ model: 'cheap-model', input_tokens: 1_000_000, output_tokens: 0, calls: 1, estimated: false }], 'execution');
      await store.saveModelTokens(
        '3002',
        [
          { model: 'cheap-model', input_tokens: 0, output_tokens: 1_000_000, calls: 1, estimated: true },
          { model: 'mystery-model', input_tokens: 100, output_tokens: 10, calls: 1, estimated: false },
        ],
        'execution'
      );
      await store.saveModelTokens('3003', [{ model: 'big-model', input_tokens: 100_000, output_tokens: 10_000, calls: 2, estimated: false }], 'trace');
      await store.saveModelTokens('3004', [{ model: 'big-model', input_tokens: 999_999, output_tokens: 0, calls: 1, estimated: false }], 'execution');
      return { app, store };
    }

    it('shows each run its cost, "~" when estimated, and none for a run without tokens', async () => {
      const { app: a } = await start();
      await a.inject({ method: 'POST', url: '/ingest/run', payload: { execution_id: '3005', workflow_id: 'wf_a', status: 'success' } });
      const list = (await a.inject({ url: '/api/executions' })).json();
      const cost = Object.fromEntries(list.items.map((r: Obj) => [r.execution_id, r.cost]));
      expect(cost['3001']).toEqual({ cost: 1, estimated: false, price_estimated: false, complete: true, currency: 'USD', unpriced_models: [] });
      expect(cost['3002']).toEqual({ cost: 4, estimated: true, price_estimated: false, complete: false, currency: 'USD', unpriced_models: ['mystery-model'] });
      expect(cost['3005']).toBeNull();
      const one = (await a.inject({ url: '/api/executions/3002/cost' })).json();
      expect(one.lines.find((l: Obj) => l.model === 'mystery-model')).toMatchObject({ price: null, cost: null, input_tokens: 100 });
    });

    it('adds up cost per workflow and per model, without manual test runs', async () => {
      const { app: a } = await start();
      const res = (await a.inject({ url: '/api/cost' })).json();
      expect(res.prices).toMatchObject({ loaded: true, currency: 'USD' });
      expect(res.workflows).toEqual([
        { workflow_id: 'wf_a', workflow_name: 'Support Bot', runs: 2, input_tokens: 1_000_100, output_tokens: 1_000_010, cost: 5, estimated: true, price_estimated: false, complete: false, unpriced_models: ['mystery-model'] },
        { workflow_id: 'wf_b', workflow_name: 'Triage', runs: 1, input_tokens: 100_000, output_tokens: 10_000, cost: 1.3, estimated: false, price_estimated: false, complete: true, unpriced_models: [] },
      ]);
      expect(res.models.map((m: Obj) => [m.model, m.cost, m.calls])).toEqual([
        ['cheap-model', 5, 2],
        ['big-model', 1.3, 2],
        ['mystery-model', null, 1],
      ]);
      expect(res.total).toMatchObject({ cost: 6.3, estimated: true, complete: false, unpriced_models: ['mystery-model'] });
      const onlyB = (await a.inject({ url: '/api/cost?workflow=wf_b' })).json();
      expect(onlyB.workflows.map((w: Obj) => w.workflow_id)).toEqual(['wf_b']);
    });

    it('shows "no price set" for every model when there is no prices file', async () => {
      const { app: a } = await start({ pricesFile: undefined });
      const res = (await a.inject({ url: '/api/cost' })).json();
      expect(res.prices).toMatchObject({ loaded: false, error: 'PRICES_FILE is not set' });
      expect(res.total.cost).toBeNull();
      expect(res.models.every((m: Obj) => m.cost === null && m.price === null)).toBe(true);
    });

    it('keeps tokens from execution data over those from traces', async () => {
      const store = await freshStore();
      await store.upsert({ execution_id: '9', workflow_id: 'w', status: 'success', ts: Date.now() } as never);
      await store.saveModelTokens('9', [{ model: 'from-trace', input_tokens: 1, output_tokens: 1, calls: 1, estimated: true }], 'trace');
      await store.saveModelTokens('9', [{ model: 'from-data', input_tokens: 2, output_tokens: 2, calls: 1, estimated: false }], 'execution');
      await store.saveModelTokens('9', [{ model: 'from-trace', input_tokens: 1, output_tokens: 1, calls: 1, estimated: true }], 'trace');
      expect((await store.modelTokens(['9'])).get('9')!.map((r) => r.model)).toEqual(['from-data']);
      await store.close();
    });

    it('fills in tokens per model for stored runs that n8n still has, once each', async () => {
      const store = await freshStore();
      const wf = json('./fixtures/workflow-ai.json');
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        const m = /\/executions\/(\d+)/.exec(String(input));
        if (m?.[1] === '4001') {
          return Response.json({ ...json('./fixtures/execution-ai.json'), id: '4001', workflowData: wf });
        }
        return Response.json({ message: 'Not Found' }, { status: 404 });
      });
      const n8n = createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl });
      for (const id of ['4001', '4002']) {
        await store.upsert({ execution_id: id, workflow_id: 'wf_ai', status: 'success', ts: Date.now(), token_count: 32 } as never);
        await store.saveExecutionData(id, null); // read before cost existed
      }
      const enricher = new Enricher(store, n8n, { delayMs: 0, maxAttempts: 1, emptyResultCheck: false });
      expect(await enricher.backfillModelTokens()).toEqual({ checked: 1, with_tokens: 1, missing: 1, failed: 0 });
      expect((await store.modelTokens(['4001'])).get('4001')).toEqual([{ model: 'gpt-4o-mini', input_tokens: 25, output_tokens: 7, calls: 1, estimated: false }]);
      const calls = fetchImpl.mock.calls.length;
      expect(await enricher.backfillModelTokens()).toEqual({ checked: 0, with_tokens: 0, missing: 0, failed: 0 });
      expect(fetchImpl.mock.calls.length).toBe(calls);
      enricher.close();
      await store.close();
    });
  });
}
