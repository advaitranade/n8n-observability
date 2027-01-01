/**
 * An n8n this project does not host (n8n Cloud, a company server): the API polling alone brings every run in,
 * reads on after restarts and busy periods, waits out rate limits, and warns when n8n may delete runs before
 * the sidecar reads them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { Enricher } from '../src/enricher.js';
import { MissedRunPoller } from '../src/missedRuns.js';
import { API_KEY_SCOPES, UpstreamError, createN8nClient, retryAfterMs, type N8nClient } from '../src/n8n.js';
import { WorkflowCatalog } from '../src/workflows.js';
import { startMockN8n, type MockN8n, type MockRun } from './mockN8n.js';

const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1', 'signature_backup_v2', 'daily_workflow_totals', 'reviews', 'error_group_state', 'trace_nodes', 'replays', 'comparisons', 'comparison_ratings', 'run_model_tokens', 'agent_tool_runs', 'tool_kinds'];

const KEY = 'test-api-key';
const MIN = 60_000;
const orders = { id: 'wf_orders', name: 'Orders', active: true, nodes: [{ name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: { path: 'orders' } }], connections: {} };

describe('the n8n client and rate limits', () => {
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  function client(responses: Array<() => Response>, opts: { maxTries?: number; maxRateLimitWaitMs?: number } = {}) {
    let t = 1_000_000;
    const slept: number[] = [];
    let i = 0;
    const c = createN8nClient({
      baseUrl: 'https://name.app.n8n.cloud',
      apiKey: KEY,
      timeoutMs: 1000,
      fetchImpl: (async () => responses[Math.min(i++, responses.length - 1)]!()) as typeof fetch,
      sleep: async (ms) => {
        slept.push(ms);
        t += ms;
      },
      now: () => t,
      random: () => 0,
      ...opts,
    });
    return { c, slept, calls: () => i };
  }

  it('waits for Retry-After and tries again', async () => {
    const { c, slept, calls } = client([() => json({ message: 'slow down' }, 429, { 'retry-after': '3' }), () => json({ data: [], nextCursor: null })]);
    expect(await c.listExecutions({ limit: 10 })).toEqual({ data: [], nextCursor: null });
    expect(slept).toEqual([3000]);
    expect(calls()).toBe(2);
    expect(c.rateLimit!()).toMatchObject({ limited: 1, gaveUp: 0 });
  });

  it('reads Retry-After as seconds or a date, and falls back to X-RateLimit-Reset', async () => {
    expect(retryAfterMs('2', 0)).toBe(2000);
    expect(retryAfterMs(new Date(10_000).toUTCString(), 4000)).toBe(6000);
    expect(retryAfterMs('soon', 0)).toBeNull();
    const { c, slept } = client([() => json({}, 429, { 'x-ratelimit-reset': String(1_000_000 / 1000 + 5) }), () => json({ id: '1' })]);
    await c.getExecutionMeta('1');
    expect(slept).toEqual([5000]);
  });

  it('gives up after a few tries, or at once when the wait is too long, and the next poll tries again', async () => {
    const limited = () => json({}, 429, { 'retry-after': '1' });
    const a = client([limited], { maxTries: 3 });
    await expect(a.c.getExecutionMeta('1')).rejects.toMatchObject({ upstreamStatus: 429, message: expect.stringContaining('still limited after 3 tries') });
    expect(a.calls()).toBe(3);
    const b = client([() => json({}, 429, { 'retry-after': '600' })], { maxRateLimitWaitMs: 60_000 });
    await expect(b.c.getExecutionMeta('1')).rejects.toBeInstanceOf(UpstreamError);
    expect(b.slept).toEqual([]); // did not sit for 10 minutes
    expect(b.c.rateLimit!()).toMatchObject({ limited: 1, gaveUp: 1 });
  });

  it('slows down before the window runs out (X-RateLimit-Remaining)', async () => {
    const reset = String(1_000_000 / 1000 + 20);
    const { c, slept } = client([() => json({ id: '1' }, 200, { 'x-ratelimit-remaining': '1', 'x-ratelimit-reset': reset }), () => json({ id: '2' })]);
    await c.getExecutionMeta('1');
    expect(slept).toEqual([]);
    await c.getExecutionMeta('2');
    expect(slept).toEqual([20_000]);
  });

  it('names the scopes the API key needs when n8n refuses it', async () => {
    const { c } = client([() => json({ message: 'Forbidden' }, 403)]);
    await expect(c.listExecutions({ limit: 1 })).rejects.toMatchObject({ message: expect.stringContaining(API_KEY_SCOPES.join(', ')) });
    expect([...API_KEY_SCOPES]).toEqual(['execution:list', 'execution:read', 'workflow:list', 'workflow:read']);
  });
});

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`polling an external n8n on ${d.name}`, () => {
    let mock: MockN8n;
    let n8n: N8nClient;
    const T = Math.floor(Date.now() / MIN) * MIN;
    const run = (id: string, startedAt: number, extra: Partial<MockRun> = {}): MockRun => ({ id, workflowId: 'wf_orders', status: 'success', startedAt, ...extra });

    beforeAll(async () => {
      mock = await startMockN8n({ apiKey: KEY, workflows: [orders] });
      n8n = createN8nClient({ baseUrl: mock.url, apiKey: KEY, timeoutMs: 5000, sleep: async () => undefined });
    });
    afterAll(async () => mock?.close());

    async function freshStore() {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      const store = new SqlStore(driver);
      await store.init();
      return store;
    }
    const poller = (store: SqlStore, opts: { maxPerPoll?: number } = {}) => {
      const catalog = new WorkflowCatalog(n8n);
      const enricher = new Enricher(store, n8n, { delayMs: 0, maxAttempts: 1, emptyResultCheck: false, catalog });
      return new MissedRunPoller(store, n8n, catalog, enricher, { intervalMs: 5 * MIN, lookbackMs: 24 * 60 * MIN, ...opts });
    };
    const ids = async (store: SqlStore) => (await store.list({ limit: 1000, offset: 0 })).items.map((r) => r.execution_id).sort();

    it('brings in every finished production run without the telemetry workflow, with its error and workflow name', async () => {
      const store = await freshStore();
      mock.runs.splice(0, Infinity, run('11', T - 10 * MIN), run('12', T - 9 * MIN, { status: 'error', error: { message: 'Boom', node: 'Webhook' } }), run('13', T - 8 * MIN, { mode: 'manual' }), run('14', T - MIN, { status: 'running' }));
      const r = await poller(store).pollOnce(T);
      expect(r).toMatchObject({ imported: 2, skippedManual: 1, unfinished: 1 });
      expect(await store.getByExecutionId('12')).toMatchObject({ status: 'error', error_message: 'Boom', failed_node: 'Webhook', workflow_name: 'Orders' });
      await store.close();
    });

    it('reads on from where the last poll got to after a restart, even past the lookback window', async () => {
      const store = await freshStore();
      mock.runs.splice(0, Infinity, run('21', T - 10 * MIN));
      await poller(store).pollOnce(T);
      // the sidecar is off for 30 hours; meanwhile runs happen
      mock.runs.push(run('22', T + 60 * MIN), run('23', T + 29 * 60 * MIN));
      const later = poller(store); // a new process: only the database is left
      expect(await later.pollOnce(T + 30 * 60 * MIN)).toMatchObject({ imported: 2 });
      expect(await ids(store)).toEqual(['21', '22', '23']);
      expect(later.status(T + 30 * 60 * MIN).warnings).toEqual([]);
      await store.close();
    });

    it('reads a busy period over several polls instead of dropping runs past MISSED_RUN_MAX_PER_POLL', async () => {
      const store = await freshStore();
      mock.runs.splice(0, Infinity, ...Array.from({ length: 7 }, (_, i) => run(String(31 + i), T - (10 - i) * MIN)));
      const p = poller(store, { maxPerPoll: 3 });
      expect(await p.pollOnce(T)).toMatchObject({ imported: 3, capped: true });
      expect(p.status(T).warnings.map((w) => w.code)).toEqual(['behind']);
      // a restart in between keeps the place in the list
      const q = poller(store, { maxPerPoll: 3 });
      expect(await q.pollOnce(T + MIN)).toMatchObject({ imported: 3 });
      expect(await q.pollOnce(T + 2 * MIN)).toMatchObject({ imported: 1, capped: false });
      expect(await ids(store)).toEqual(['31', '32', '33', '34', '35', '36', '37']);
      expect(q.status(T + 2 * MIN)).toMatchObject({ backlog: 0, warnings: [] });
      await store.close();
    });

    it('warns when n8n keeps runs for less time than a few polls', async () => {
      const store = await freshStore();
      const p = poller(store);
      // a run a minute, and n8n keeps only the last 10 minutes of them (a small plan deletes the oldest by count)
      const keepLast10 = (now: number) =>
        mock.runs.splice(0, Infinity, ...Array.from({ length: 10 }, (_, i) => run(String(Math.round((now - i * MIN) / MIN)), now - i * MIN)));
      keepLast10(T);
      await p.pollOnce(T);
      expect(p.status(T).warnings).toEqual([]); // the first look: n8n could just be young
      keepLast10(T + 5 * MIN);
      await p.pollOnce(T + 5 * MIN);
      const s = p.status(T + 5 * MIN);
      expect(s.n8n_keeps_ms).toBe(9 * MIN);
      expect(s.warnings.map((w) => w.code)).toEqual(['short_retention']);
      expect(s.warnings[0]!.message).toMatch(/keeps runs for only about 9 minutes.*every 5 minutes: runs may be deleted before they are read/);
      await store.close();
    });

    it('warns when runs that started after the last poll are already gone from n8n', async () => {
      const store = await freshStore();
      mock.runs.splice(0, Infinity, run('51', T - 60 * MIN));
      const p = poller(store);
      await p.pollOnce(T - 50 * MIN);
      // the sidecar could not reach n8n for a while; n8n deleted every run older than 20 minutes
      mock.runs.splice(0, Infinity, run('59', T - 20 * MIN));
      await p.pollOnce(T);
      const [w] = p.status(T).warnings;
      expect(w).toMatchObject({ code: 'deleted_before_read' });
      expect(w!.message).toContain('may have been deleted before the sidecar read them');
      // still shown after a restart, and dropped after a day
      expect(poller(store).status(T).warnings).toEqual([]); // not loaded before its first poll
      const again = poller(store);
      mock.runs.splice(0, Infinity, run('59', T - 20 * MIN), run('60', T - MIN));
      await again.pollOnce(T + MIN);
      expect(again.status(T + MIN).warnings.map((x) => x.code)).toContain('deleted_before_read');
      expect(again.status(T + 25 * 60 * MIN).warnings.map((x) => x.code)).not.toContain('deleted_before_read');
      await store.close();
    });

    it('does not warn for a young n8n that simply has no older runs', async () => {
      const store = await freshStore();
      mock.runs.splice(0, Infinity, run('71', T - 2 * MIN));
      const p = poller(store);
      await p.pollOnce(T);
      expect(p.status(T)).toMatchObject({ n8n_keeps_ms: null, warnings: [] });
      await store.close();
    });

    it('shows the poller in /api/polling, and waits out a rate limit during a poll', async () => {
      const store = await freshStore();
      mock.runs.splice(0, Infinity, run('81', Date.now() - 5 * MIN));
      const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', enrichDelayMs: 60_000, missedRunPollMs: 5 * MIN, tracesEnabled: false, readToken: 'r', n8nBaseUrl: mock.url };
      const app = await buildApp({ config, store, n8n, logger: false });
      const before = n8n.rateLimit!().limited;
      mock.rateLimitNext(1, 0);
      // the route shows the poller that runs on its own timer
      const status = await app.inject({ url: '/api/polling', headers: { 'x-read-token': 'r' } });
      expect(status.json()).toMatchObject({ enabled: true, interval_ms: 5 * MIN, n8n_configured: true, warnings: [] });
      expect((await app.inject({ url: '/api/polling' })).statusCode).toBe(401);
      await app.close();
      const p = poller(store);
      expect(await p.pollOnce()).toMatchObject({ imported: 1 });
      expect(n8n.rateLimit!().limited).toBe(before + 1);
      expect(p.status().warnings.map((w) => w.code)).toEqual(['rate_limited']);
      await store.close();
    });
  });
}
