/**
 * Automatic model prices from LiteLLM's list, tested with a small saved sample of it
 * (fixtures/litellm-sample.json), never the live URL (test/setup.ts refuses any outside address).
 */
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { AutoPrices, DEFAULT_PRICES_URL, checkDownload, clean, convertLiteLlm } from '../src/autoPrices.js';
import { loadConfig, type Config } from '../src/config.js';
import { modelTokensOf } from '../src/cost.js';
import { postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { inspectExecution } from '../src/inspector.js';
import { createN8nClient } from '../src/n8n.js';
import { PriceBook } from '../src/prices.js';

type Obj = Record<string, any>;
const SAMPLE_TEXT = readFileSync(new URL('./fixtures/litellm-sample.json', import.meta.url), 'utf8');
const sample = (): Obj => JSON.parse(SAMPLE_TEXT);
const dir = mkdtempSync(join(tmpdir(), 'telescope-autoprices-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const newFile = () => join(dir, `run-${++n}`, 'prices.auto.json');

const HOUR = 3_600_000;
const T1 = Date.parse('2026-12-01T10:20:00Z');
const T2 = Date.parse('2026-12-15T08:45:00Z');

/** A fetch that serves the given documents in turn (the last one again after that). */
function serving(...docs: Array<Obj | string | Response>) {
  let i = 0;
  return vi.fn<typeof fetch>(async () => {
    const d = docs[Math.min(i++, docs.length - 1)]!;
    return d instanceof Response ? d : new Response(typeof d === 'string' ? d : JSON.stringify(d), { headers: { 'content-type': 'application/json' } });
  });
}

const log = () => ({ warn: vi.fn(), info: vi.fn() });

function auto(fetchImpl: typeof fetch, opts: { file?: string | null; now?: () => number; enabled?: boolean; maxBytes?: number; log?: ReturnType<typeof log> } = {}) {
  return new AutoPrices({ enabled: opts.enabled ?? true, url: 'https://prices.test/list.json', file: opts.file === undefined ? newFile() : opts.file, fetchImpl, now: opts.now, maxBytes: opts.maxBytes, log: opts.log });
}

describe('converting LiteLLM prices', () => {
  it('gives prices per million tokens without floating-point noise, and per search for rerank models', () => {
    expect(2.1e-6 * 1e6).toBe(2.0999999999999996); // the noise being removed
    expect(clean(2.1e-6 * 1e6)).toBe(2.1);
    const { models, bad } = convertLiteLlm(sample());
    expect(bad).toEqual([]);
    expect(models.get('gpt-4o-mini')).toEqual({ provider: 'openai', input_per_million: 0.15, output_per_million: 0.6, per_search: null });
    expect(models.get('mistral/mistral-large-latest')).toMatchObject({ input_per_million: 0.7, output_per_million: 2.1 });
    expect(models.get('rerank-v3.5')).toEqual({ provider: 'cohere', input_per_million: 0, output_per_million: 0, per_search: 0.002 });
    expect(models.get('text-embedding-3-small')).toMatchObject({ input_per_million: 0.02, output_per_million: 0 });
    // the spec entry, the note, and an image model without a token or search price are left out
    for (const key of ['sample_spec', '_source', '1024-x-1024/50-steps/stability.stable-diffusion-xl-v1']) {
      expect(models.has(key)).toBe(false);
    }
    expect(models.size).toBe(26);
    expect(checkDownload(convertLiteLlm(sample()), 0, 20)).toBeNull();
  });

  it('refuses a list with prices that are not sensible, in another unit, or far fewer models than last time', () => {
    const doc = sample();
    const badPrices = structuredClone(doc);
    for (const k of ['gpt-4o', 'gpt-4.1', 'gpt-4.1-mini', 'o3-mini', 'claude-haiku-4-5', 'gemini-2.5-pro', 'deepseek-chat', 'gpt-4o-mini', 'azure/gpt-4o-mini', 'claude-sonnet-4-5', 'jina-reranker-v3']) {
      badPrices[k].input_cost_per_token = k.length % 2 ? -1 : 'free';
    }
    expect(checkDownload(convertLiteLlm(badPrices), 0, 20)).toMatch(/11 of \d+ prices are not sensible numbers/);
    // one bad entry among many is skipped, not a reason to refuse the rest
    const oneBad = structuredClone(doc);
    oneBad['gpt-4o'].output_cost_per_token = 5; // $5 million per million tokens
    const c = convertLiteLlm(oneBad);
    expect(c.bad).toEqual(['gpt-4o']);
    expect(checkDownload(c, 0, 20)).toBeNull();
    // per million instead of per token: every price would be a million times too high
    const perThousand = structuredClone(doc);
    for (const v of Object.values(perThousand) as Obj[]) {
      if (typeof v?.input_cost_per_token === 'number') {
        v.input_cost_per_token *= 1000;
      }
    }
    expect(checkDownload(convertLiteLlm(perThousand), 0, 20)).toMatch(/typical input price is \d+ per million tokens: the list may have changed its units/);
    expect(checkDownload(convertLiteLlm(doc), 40, 20)).toBe('only 26 models have a price, far fewer than the 40 of the last download');
    expect(checkDownload(convertLiteLlm(doc), 30, 20)).toBeNull();
    expect(checkDownload(convertLiteLlm(doc), 0, 100)).toBe('only 26 models have a price (at least 100 expected)');
    expect(checkDownload(convertLiteLlm({}), 0, 20)).toBe('no model in the download has a price');
    expect(() => convertLiteLlm([1, 2])).toThrow('not a JSON object');
  });
});

describe('matching a model to an automatic price', () => {
  const prices = async () => {
    const a = auto(serving(sample()), { file: null });
    expect((await a.refresh()).ok).toBe(true);
    return (m: string) => a.priceAt(m, Date.now());
  };

  it('uses the provider’s own entry over a reseller’s, by exact name or the name after the maker’s prefix', async () => {
    const p = await prices();
    expect(p('gpt-4o-mini')).toMatchObject({ entry: 'gpt-4o-mini', provider: 'openai', input_per_million: 0.15 });
    expect(p('GPT-4o-mini ')).toMatchObject({ entry: 'gpt-4o-mini' });
    expect(p('azure/gpt-4o-mini')).toMatchObject({ entry: 'azure/gpt-4o-mini', provider: 'azure' });
    expect(p('mistral-large-latest')).toMatchObject({ entry: 'mistral/mistral-large-latest', provider: 'mistral' });
    // n8n's Google Gemini node reports "models/<name>"
    expect(p('models/gemini-2.5-flash')).toMatchObject({ entry: 'gemini-2.5-flash', input_per_million: 0.3, output_per_million: 2.5 });
    // the exact name wins over vertex_ai/claude-sonnet-4-5 (a reseller)
    expect(p('claude-sonnet-4-5')).toMatchObject({ entry: 'claude-sonnet-4-5', provider: 'anthropic' });
    expect(p('rerank-v3.5')).toMatchObject({ per_search: 0.002, provider: 'cohere' });
  });

  it('never guesses: a reseller only by its full name, no near names, and no price when equal matches disagree', async () => {
    const p = await prices();
    expect(p('perplexity/sonar')).toMatchObject({ entry: 'perplexity/sonar' });
    for (const none of ['sonar', 'llama-3.1-8b-instant', 'google/gemini-2.5-flash', 'gpt-4o-mini-2099-01-01', 'gpt-4', 'claude-sonnet', 'made-up-model', '']) {
      expect(p(none), none).toBeNull();
    }
    // codestral/codestral-latest is free, mistral/codestral-latest is not: neither is picked
    expect(p('codestral-latest')).toBeNull();
    expect(p('mistral/codestral-latest')).toMatchObject({ input_per_million: 0.3 });
  });
});

describe('downloading and keeping prices', () => {
  it('saves prices in the data folder through a temporary file, and reads them back after a restart', async () => {
    const file = newFile();
    const rename = vi.spyOn(fs, 'renameSync');
    const a = auto(serving(sample()), { file, now: () => T1 });
    expect(await a.refresh()).toEqual({ ok: true, updated: true, error: null, changed: 26 });
    expect(rename).toHaveBeenCalledWith(`${file}.${process.pid}.tmp`, file);
    rename.mockRestore();
    expect(readdirSync(join(file, '..'))).toEqual(['prices.auto.json']);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved).toMatchObject({ format: 1, source: 'LiteLLM', license: 'MIT', url: 'https://prices.test/list.json', model_count: 26, fetched_at: new Date(T1).toISOString() });
    expect(saved.models['gpt-4o-mini']).toEqual({ provider: 'openai', prices: [{ from: '2026-12-01T10:00:00.000Z', input_per_million: 0.15, output_per_million: 0.6, per_search: null }] });
    // a new sidecar reads them without downloading
    const never = vi.fn<typeof fetch>();
    const b = auto(never, { file });
    expect(b.status()).toMatchObject({ fetched_at: new Date(T1).toISOString(), model_count: 26, error: null });
    expect(b.priceAt('gpt-4o-mini', T1)).toMatchObject({ input_per_million: 0.15 });
    expect(never).not.toHaveBeenCalled();
  });

  it('keeps the last good file and logs a warning when a download is not valid, too big or refused', async () => {
    const file = newFile();
    const l = log();
    const shrunk = Object.fromEntries(Object.entries(sample()).slice(0, 12));
    const big = JSON.stringify(sample()).padEnd(20_000, ' ');
    const a = auto(
      serving(
        sample(),
        '{ "gpt-4o-mini": ',
        shrunk,
        new Response('busy', { status: 503 }),
        new Response(big, { headers: { 'content-length': String(big.length) } }),
        new Response(big) // no length given: stopped while reading
      ),
      { file, log: l, maxBytes: 10_000 }
    );
    expect((await a.refresh()).ok).toBe(true);
    const good = readFileSync(file, 'utf8');
    const errors: Array<string | null> = [];
    for (let i = 0; i < 5; i++) {
      const r = await a.refresh();
      expect(r.updated).toBe(false);
      errors.push(r.error);
      expect(readFileSync(file, 'utf8')).toBe(good);
      expect(a.priceAt('gpt-4o-mini', Date.now())).toMatchObject({ input_per_million: 0.15 });
    }
    expect(errors).toEqual([
      'the download is not valid JSON',
      expect.stringMatching(/^only \d+ models have a price/),
      'the price list answered HTTP 503',
      `the download is ${big.length} bytes, over the 10000-byte limit`,
      'the download is over the 10000-byte limit',
    ]);
    expect(a.status()).toMatchObject({ error: 'the download is over the 10000-byte limit', model_count: 26 });
    expect(l.warn).toHaveBeenCalledWith(expect.objectContaining({ err: 'the download is not valid JSON' }), 'automatic prices not updated; the last good prices are kept');
  });

  it('downloads once at a time, in the background, and never holds up or breaks startup', async () => {
    let release!: () => void;
    const hanging = vi.fn<typeof fetch>(() => new Promise<Response>((resolve) => (release = () => resolve(new Response(SAMPLE_TEXT)))));
    const a = auto(hanging);
    const one = a.refresh();
    const two = a.refresh();
    expect(a.status().refreshing).toBe(true);
    release();
    expect(await one).toEqual(await two);
    expect(hanging).toHaveBeenCalledTimes(1);

    const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', missedRunPollMs: 0 };
    for (const fetchImpl of [vi.fn<typeof fetch>(() => new Promise<Response>(() => undefined)), vi.fn<typeof fetch>(async () => Promise.reject(new TypeError('fetch failed')))]) {
      const started = Date.now();
      const store = new SqlStore(sqliteDriver(':memory:'));
      await store.init();
      const app = await buildApp({ config, store, n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000 }), logger: false, autoPrices: auto(fetchImpl, { file: null }) });
      await app.ready();
      expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
      expect(Date.now() - started).toBeLessThan(5_000);
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
      await app.close();
    }
  });

  it('is off with PRICES_AUTO_UPDATE=false: nothing downloaded, the saved file not used', async () => {
    expect(loadConfig({})).toMatchObject({ pricesAutoUpdate: true, pricesUrl: DEFAULT_PRICES_URL });
    expect(loadConfig({ PRICES_AUTO_UPDATE: 'false', PRICES_URL: 'https://mirror.example/prices.json' })).toMatchObject({ pricesAutoUpdate: false, pricesUrl: 'https://mirror.example/prices.json' });
    expect(() => loadConfig({ PRICES_URL: 'ftp://x/prices.json' })).toThrow(/PRICES_URL must be an http or https URL/);
    const file = newFile();
    await auto(serving(sample()), { file }).refresh();
    const off = auto(serving(sample()), { file, enabled: false });
    off.start();
    expect(await off.refresh()).toMatchObject({ ok: false, error: 'automatic prices are off (PRICES_AUTO_UPDATE=false)' });
    expect(off.priceAt('gpt-4o-mini', Date.now())).toBeNull();
    off.stop();
  });
});

describe('price history', () => {
  it('prices each run as of its time, and runs before the first download at the earliest price, marked estimated', async () => {
    const file = newFile();
    let now = T1;
    const cheaper = sample();
    cheaper['gpt-4o-mini'].input_cost_per_token = 1e-7;
    const a = auto(serving(sample(), cheaper), { file, now: () => now });
    await a.refresh();
    now = T2;
    expect((await a.refresh()).changed).toBe(1);
    const history = JSON.parse(readFileSync(file, 'utf8')).models['gpt-4o-mini'].prices;
    expect(history.map((p: Obj) => [p.from, p.input_per_million])).toEqual([
      ['2026-12-01T10:00:00.000Z', 0.15],
      ['2026-12-15T08:00:00.000Z', 0.1],
    ]);
    expect(a.priceAt('gpt-4o-mini', T1 - 30 * 24 * HOUR)).toMatchObject({ input_per_million: 0.15, estimated: true });
    expect(a.priceAt('gpt-4o-mini', T1 + HOUR)).toMatchObject({ input_per_million: 0.15, estimated: false, since: '2026-12-01T10:00:00.000Z' });
    expect(a.priceAt('gpt-4o-mini', T2 + HOUR)).toMatchObject({ input_per_million: 0.1, estimated: false, since: '2026-12-15T08:00:00.000Z' });
    // a model that is not in a later download keeps its last price
    const gone = sample();
    delete gone['deepseek-chat'];
    now = T2 + 48 * HOUR;
    await auto(serving(gone), { file, now: () => now }).refresh();
    expect(auto(vi.fn(), { file }).priceAt('deepseek-chat', now)).toMatchObject({ input_per_million: 0.28 });
  });
});

describe('the price lookup order', () => {
  const book = async (userFile: Obj | null, enabled = true) => {
    const a = auto(serving(sample()), { file: null, enabled });
    await a.refresh();
    let path: string | undefined;
    if (userFile) {
      path = join(dir, `mine-${++n}.json`);
      writeFileSync(path, JSON.stringify(userFile));
    }
    return new PriceBook(path, undefined, a);
  };

  it('is your prices file, then the automatic prices, then "no price set"', async () => {
    const b = await book({ models: { 'gpt-4o-mini': { input_per_million: 9, output_per_million: 9 }, 'my-model': { input_per_million: 1, output_per_million: 2 } } });
    expect(b.priceOf('gpt-4o-mini')).toMatchObject({ source: 'file', input_per_million: 9, since: null, estimated: false });
    expect(b.priceOf('my-model')).toMatchObject({ source: 'file', model: 'my-model' });
    expect(b.priceOf('gpt-4o')).toMatchObject({ source: 'auto', model: 'gpt-4o', provider: 'openai', input_per_million: 2.5, updated_at: expect.any(String) });
    expect(b.priceOf('made-up-model')).toBeNull();
    expect(b.current()).toMatchObject({ loaded: true, currency: 'USD', auto: { enabled: true, used: true, model_count: 26, source: 'LiteLLM', license: 'MIT', note: null } });
    // without your file, the automatic prices alone
    expect((await book(null)).priceOf('gpt-4o-mini')).toMatchObject({ source: 'auto', input_per_million: 0.15 });
  });

  it('does not mix currencies, and uses only your file when automatic prices are off', async () => {
    const eur = await book({ currency: 'EUR', models: { 'my-model': { input_per_million: 1, output_per_million: 2 } } });
    expect(eur.priceOf('gpt-4o-mini')).toBeNull();
    expect(eur.current().auto).toMatchObject({ used: false, note: expect.stringContaining('your prices file is in EUR') });
    const off = await book({ models: {} }, false);
    expect(off.priceOf('gpt-4o-mini')).toBeNull();
    expect(off.current().auto).toMatchObject({ enabled: false, used: false, note: expect.stringContaining('PRICES_AUTO_UPDATE=false') });
  });

  it('reads per-search prices from your file too', async () => {
    const b = await book({ models: { 'my-reranker': { per_search: 0.001 }, broken: { per_search: -1 } } });
    expect(b.priceOf('my-reranker')).toMatchObject({ per_search: 0.001, input_per_million: null, output_per_million: null });
    expect(b.priceOf('broken')).toBeNull();
    expect(b.current().error).toContain('"broken" needs input_per_million and output_per_million (or per_search)');
  });
});

describe('rerank searches', () => {
  const execution = (runs: Obj[], parameters: Obj = {}) =>
    inspectExecution(
      { id: '1', data: { resultData: { runData: { 'Reranker Cohere': runs } } }, workflowData: { nodes: [{ name: 'Reranker Cohere', type: '@n8n/n8n-nodes-langchain.rerankerCohere', parameters }] } },
      { maxItemsPerNode: 50, n8nUrl: null }
    );
  const call = (docs: number | null) => ({
    startTime: 1,
    executionTime: 5,
    executionStatus: 'success',
    inputOverride: { ai_reranker: [[{ json: docs === null ? { query: 'refund?' } : { query: 'refund?', documents: Array.from({ length: docs }, (_, i) => ({ pageContent: `doc ${i}` })) } }]] },
    data: { ai_reranker: [[{ json: { response: [] } }]] },
  });

  it('counts one search per call of up to 100 documents, with the node’s default model when it is not set', () => {
    expect(modelTokensOf(execution([call(3), call(150)]))).toEqual([{ model: 'rerank-v3.5', input_tokens: null, output_tokens: null, calls: 2, estimated: false, searches: 3 }]);
    expect(modelTokensOf(execution([call(3)], { modelName: 'rerank-english-v3.0' }))[0]).toMatchObject({ model: 'rerank-english-v3.0', searches: 1 });
    // one call without its documents: the number of searches is not known
    expect(modelTokensOf(execution([call(3), call(null)]))[0]).toMatchObject({ calls: 2, searches: null });
  });
});

const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1', 'signature_backup_v2', 'daily_workflow_totals', 'reviews', 'error_group_state', 'trace_nodes', 'replays', 'comparisons', 'comparison_ratings', 'run_model_tokens', 'agent_tool_runs', 'tool_kinds'];

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`automatic prices in the sidecar on ${d.name}`, () => {
    let app: FastifyInstance | undefined;
    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    async function start(extra: Partial<Config> = {}) {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      const store = new SqlStore(driver);
      await store.init();
      let now = T1;
      const cheaper = sample();
      cheaper['gpt-4o-mini'].input_cost_per_token = 1e-7;
      const fetchImpl = serving(sample(), cheaper);
      const autoPrices = auto(fetchImpl, { file: null, now: () => now });
      const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', enrichDelayMs: 60_000, missedRunPollMs: 0, readToken: 'read-1', ...extra };
      app = await buildApp({ config, store, n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: vi.fn<typeof fetch>(async () => Response.json({}, { status: 404 })) }), logger: false, autoPrices });
      await app.ready();
      await vi.waitFor(() => expect(autoPrices.status().fetched_at).not.toBeNull()); // the startup download
      const run = async (id: string, ts: number, rows: Obj[]) => {
        await store.upsert({ execution_id: id, workflow_id: 'wf_a', workflow_name: 'Support Bot', status: 'success', ts } as never);
        await store.saveModelTokens(id, rows as never, 'execution');
      };
      const million = [{ model: 'gpt-4o-mini', input_tokens: 1_000_000, output_tokens: 0, calls: 1, estimated: false }];
      await run('5001', T1 - 10 * 24 * HOUR, million); // before the first download
      await run('5002', T1 + 2 * HOUR, million);
      return { app, store, run, million, setNow: (t: number) => (now = t), fetchImpl };
    }
    const get = async (url: string) => (await app!.inject({ url, headers: { 'x-read-token': 'read-1' } })).json();

    it('shows where each price came from, prices runs as of their time, and marks runs before the first download', async () => {
      const s = await start();
      const prices = await get('/api/prices');
      expect(prices.auto).toMatchObject({ enabled: true, used: true, source: 'LiteLLM', license: 'MIT', model_count: 26, fetched_at: new Date(T1).toISOString() });

      s.setNow(T2);
      const refreshed = await app!.inject({ method: 'POST', url: '/api/prices/refresh', headers: { 'x-read-token': 'read-1' } });
      expect(refreshed.json()).toMatchObject({ ok: true, updated: true, changed: 1, prices: { auto: { fetched_at: new Date(T2).toISOString() } } });
      await s.run('5003', T2 + 2 * HOUR, s.million);

      const list = await get('/api/executions');
      const cost = Object.fromEntries(list.items.map((r: Obj) => [r.execution_id, r.cost]));
      expect(cost['5001']).toMatchObject({ cost: 0.15, price_estimated: true, complete: true });
      expect(cost['5002']).toMatchObject({ cost: 0.15, price_estimated: false });
      expect(cost['5003']).toMatchObject({ cost: 0.1, price_estimated: false });
      expect((await get('/api/executions/5002/cost')).lines[0].price).toMatchObject({ source: 'auto', model: 'gpt-4o-mini', provider: 'openai', since: '2026-12-01T10:00:00.000Z', input_per_million: 0.15 });

      const report = await get(`/api/cost?from=${T1 - 20 * 24 * HOUR}&to=${T2 + 3 * HOUR}`);
      expect(report.total).toMatchObject({ cost: 0.4, price_estimated: true, complete: true });
      expect(report.workflows).toEqual([expect.objectContaining({ workflow_id: 'wf_a', runs: 3, cost: 0.4, price_estimated: true })]);
      expect(report.models[0]).toMatchObject({ model: 'gpt-4o-mini', calls: 3, cost: 0.4, price: { source: 'auto', input_per_million: 0.1 } });
    });

    it('prices rerank searches when their number is known, and shows "no price set" otherwise', async () => {
      const s = await start();
      await s.run('5101', T1 + HOUR, [{ model: 'rerank-v3.5', input_tokens: null, output_tokens: null, calls: 2, estimated: false, searches: 3 }]);
      await s.run('5102', T1 + HOUR, [{ model: 'rerank-v3.5', input_tokens: null, output_tokens: null, calls: 1, estimated: false, searches: null }]);
      expect((await get('/api/executions/5101/cost')).lines[0]).toMatchObject({ searches: 3, cost: 0.006, price: { per_search: 0.002 } });
      expect((await get('/api/executions/5102/cost'))).toMatchObject({ cost: null, unpriced_models: ['rerank-v3.5'] });
    });

    it('refreshes only with READ_TOKEN set and sent, and not when automatic prices are off', async () => {
      const s = await start();
      expect((await app!.inject({ method: 'POST', url: '/api/prices/refresh' })).statusCode).toBe(401);
      expect(s.fetchImpl).toHaveBeenCalledTimes(1);
      await app!.close();
      await start({ readToken: undefined });
      expect((await app!.inject({ method: 'POST', url: '/api/prices/refresh' })).json()).toMatchObject({ error: 'read_token_required' });
      await app!.close();
      const driver = d.make();
      const store = new SqlStore(driver);
      await store.init();
      app = await buildApp({
        config: { ...loadConfig({ PRICES_AUTO_UPDATE: 'false' }), sqlitePath: ':memory:', missedRunPollMs: 0, readToken: 'read-1' },
        store,
        n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000 }),
        logger: false,
      });
      const off = await app.inject({ method: 'POST', url: '/api/prices/refresh', headers: { 'x-read-token': 'read-1' } });
      expect(off.statusCode).toBe(409);
      expect(off.json()).toMatchObject({ error: 'auto_prices_off' });
      expect((await get('/api/prices')).auto).toMatchObject({ enabled: false, used: false, fetched_at: null });
    });
  });
}
