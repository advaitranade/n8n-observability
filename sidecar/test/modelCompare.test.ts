/**
 * Saved runs compared by model, and the setup summary. Both only read what is stored: no model is called,
 * and the setup summary never shows a secret.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { MIN_RUNS, compareModels, type ModelRunRow } from '../src/modelCompare.js';
import { createN8nClient } from '../src/n8n.js';
import { PriceBook } from '../src/prices.js';

const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1', 'signature_backup_v2', 'daily_workflow_totals', 'reviews', 'error_group_state', 'trace_nodes', 'replays', 'comparisons', 'comparison_ratings', 'run_model_tokens', 'agent_tool_runs', 'tool_kinds'];

const dir = mkdtempSync(join(tmpdir(), 'telescope-models-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const pricesPath = join(dir, 'prices.json');
writeFileSync(pricesPath, JSON.stringify({ currency: 'usd', models: { 'cheap-model': { input_per_million: 1, output_per_million: 2 } } }));

const row = (execution_id: string, model: string, extra: Partial<ModelRunRow> = {}): ModelRunRow => ({
  execution_id,
  model,
  input_tokens: 1000,
  output_tokens: 500,
  calls: 1,
  estimated: false,
  ts: 1_766_300_000_000,
  status: 'success',
  duration_ms: 10_000,
  wait_ms: null,
  error_message: null,
  workflow_id: 'wf_a',
  ...extra,
});

describe('comparing saved runs by model', () => {
  it('counts success, tokens, cost, time without waiting, tools and errors per model', () => {
    const rows = [
      row('1', 'cheap-model', { wait_ms: 8_000 }),
      row('2', 'cheap-model', { status: 'error', error_message: 'Rate limit', duration_ms: 4_000 }),
      row('3', 'cheap-model', { status: 'canceled' }),
      row('3', 'other-model'),
      row('4', 'other-model', { estimated: true, workflow_id: 'wf_b' }),
    ];
    const tools = new Map([
      ['1', ['Gmail', 'Gmail', 'Lookup']],
      ['3', ['Lookup']],
    ]);
    const [cheap, other] = compareModels(rows, tools, new PriceBook(pricesPath));
    expect(cheap).toMatchObject({
      model: 'cheap-model',
      runs: 3,
      shared_runs: 1,
      success: 1,
      errors: 1,
      other: 1,
      // canceled runs are left out of the rate
      success_rate: 0.5,
      input_tokens: 3000,
      output_tokens: 1500,
      avg_tokens: 1500,
      tokens_estimated: false,
      cost_complete: true,
      // 2,000 ms (10 s minus 8 s waiting), 4,000 ms and 10,000 ms
      avg_active_ms: 5333,
      median_active_ms: 4000,
      top_errors: [{ message: 'Rate limit', count: 1 }],
      few_runs: true,
    });
    expect(cheap!.cost).toBeCloseTo(0.006, 9);
    expect(cheap!.avg_cost).toBeCloseTo(0.002, 9);
    expect(cheap!.tools).toEqual([
      { name: 'Gmail', calls: 2, runs: 1 },
      { name: 'Lookup', calls: 2, runs: 2 },
    ]);
    // a model with no price: no cost rather than a made-up one
    expect(other).toMatchObject({ model: 'other-model', runs: 2, success_rate: 1, tokens_estimated: true, cost: null, workflows: 2 });
  });

  it('warns below the minimum number of runs', () => {
    const many = Array.from({ length: MIN_RUNS }, (_, i) => row(String(i), 'busy-model'));
    expect(compareModels(many, new Map(), new PriceBook(undefined))[0]).toMatchObject({ runs: MIN_RUNS, few_runs: false });
  });
});

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`the model comparison and setup routes on ${d.name}`, () => {
    let app: FastifyInstance | null = null;
    afterEach(async () => {
      await app?.close();
      app = null;
    });

    async function start(extra: Partial<Config> = {}) {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      const store = new SqlStore(driver);
      await store.init();
      const n8nFetch = vi.fn<typeof fetch>(async () => Response.json({ message: 'Not Found' }, { status: 404 }));
      const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', enrichDelayMs: 60_000, missedRunPollMs: 0, pricesFile: pricesPath, readToken: 'rt', ...extra };
      app = await buildApp({ config, store, n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: n8nFetch }), logger: false });
      return { app, store };
    }
    const READ = { 'x-read-token': 'rt' };

    it('compares the stored runs by model, without manual test runs', async () => {
      const { app: a, store } = await start();
      const ingest = (payload: Record<string, unknown>) => a.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'wf_a', workflow_name: 'Bot', status: 'success', duration_ms: 3000, ...payload } });
      await ingest({ execution_id: '5001' });
      await ingest({ execution_id: '5002', status: 'error', error_message: 'Boom' });
      await ingest({ execution_id: '5003', mode: 'manual' });
      for (const id of ['5001', '5002', '5003']) {
        await store.saveModelTokens(id, [{ model: 'cheap-model', input_tokens: 100, output_tokens: 50, calls: 1, estimated: false }], 'execution');
      }
      const res = await a.inject({ url: '/api/models/compare', headers: READ });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ min_runs: MIN_RUNS, runs: 2, models: [{ model: 'cheap-model', runs: 2, success: 1, errors: 1, avg_active_ms: 3000, top_errors: [{ message: 'Boom', count: 1 }], few_runs: true }] });
      expect((await a.inject({ url: '/api/models/compare' })).statusCode).toBe(401);
    });

    it('says what is set up without showing any secret', async () => {
      const { app: a } = await start({
        alertWebhookUrl: 'https://n8n.example/webhook/secret-alert-path',
        alertWebhookToken: 'alert-secret',
        ingestToken: 'ingest-secret',
        replayWebhookUrl: 'https://n8n.example/webhook/secret-replay-path',
        replayWebhookToken: 'replay-secret',
      });
      const res = await a.inject({ url: '/api/setup', headers: READ });
      expect(res.json()).toMatchObject({
        database: d.name,
        read_token: true,
        ingest_token: true,
        tracing: { enabled: true },
        replay: { enabled: true, reason: null },
        prices: { file_loaded: true, file_prices: 1, currency: 'USD' },
        alerts: { enabled: true, token: true },
      });
      expect(res.body).not.toMatch(/secret|example|webhook/);
    });
  });
}
