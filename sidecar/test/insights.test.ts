import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createStore } from '../src/db/index.js';
import { createN8nClient } from '../src/n8n.js';
import { postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { normalizeErrorPayload, normalizeN8nExecution, normalizeRunPayload } from '../src/normalize.js';
import { isWaitingNode, waitTimeOf } from '../src/waiting.js';

type Obj = Record<string, unknown>;
const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1', 'daily_workflow_totals'];
const DAY = 86_400_000;
const opts = { highTokenThreshold: 100_000 };
// noon UTC, 2026-12-20
const day0 = Math.floor(1_797_000_000_000 / DAY) * DAY;
const noon = day0 + DAY / 2;

async function freshStore(d: { make: () => Driver }): Promise<SqlStore> {
  const driver = d.make();
  for (const t of TABLES) {
    await driver.exec(`DROP TABLE IF EXISTS ${t}`);
  }
  const store = new SqlStore(driver);
  await store.init();
  return store;
}

const iso = (ms: number) => new Date(ms).toISOString();
/** An execution from [node, type, start offset ms, executionTime ms, parameters?] runs. */
function execution(runs: Array<[string, string, number, number, Obj?]>, durationMs: number): Obj {
  const t = 1_000_000;
  const runData: Obj = {};
  for (const [name, , start, time] of runs) {
    runData[name] = [...((runData[name] as Obj[]) ?? []), { startTime: t + start, executionTime: time, executionStatus: 'success', data: { main: [[{ json: {} }]] } }];
  }
  const nodes = [...new Map(runs.map(([name, type, , , parameters]) => [name, { name, type, parameters: parameters ?? {} }])).values()];
  return { id: '1', startedAt: iso(t), stoppedAt: iso(t + durationMs), workflowData: { nodes }, data: { resultData: { runData } } };
}

describe('time spent waiting', () => {
  it('knows which nodes wait', () => {
    expect(isWaitingNode({ type: 'n8n-nodes-base.wait' })).toBe(true);
    expect(isWaitingNode({ type: 'n8n-nodes-base.form' })).toBe(true);
    expect(isWaitingNode({ type: 'n8n-nodes-base.gmail', parameters: { operation: 'sendAndWait' } })).toBe(true);
    expect(isWaitingNode({ type: 'n8n-nodes-base.gmail', parameters: { operation: 'send' } })).toBe(false);
    expect(isWaitingNode({ type: 'n8n-nodes-base.formTrigger' })).toBe(false);
  });

  it('counts a short Wait that sleeps inside the node (as in a real 20 s pacing loop)', () => {
    const e = execution(
      [
        ['Trigger', 'n8n-nodes-base.manualTrigger', 0, 1],
        ['Call API', 'n8n-nodes-base.httpRequest', 3, 400],
        ['Pace', 'n8n-nodes-base.wait', 405, 20_003],
        ['Call API', 'n8n-nodes-base.httpRequest', 20_410, 380],
        ['Pace', 'n8n-nodes-base.wait', 20_792, 20_001],
      ],
      40_800
    );
    // the two sleeps, plus the three 2 ms gaps next to them
    expect(waitTimeOf(e)).toBe(20_003 + 20_001 + 6);
  });

  it('counts a parked wait: the gap until the run resumed', () => {
    const hours = 3 * 3_600_000;
    // the Wait node's run is written when it resumes (gap before it), or when it parks (gap after it)
    const resumed = execution(
      [
        ['Webhook', 'n8n-nodes-base.webhook', 0, 2],
        ['Wait for callback', 'n8n-nodes-base.wait', hours, 3, { resume: 'webhook' }],
        ['Reply', 'n8n-nodes-base.set', hours + 4, 1],
      ],
      hours + 6
    );
    expect(waitTimeOf(resumed)).toBe(hours - 2 + 3 + 1);
    const parked = execution(
      [
        ['Webhook', 'n8n-nodes-base.webhook', 0, 2],
        ['Approve', 'n8n-nodes-base.slack', 3, 5, { operation: 'sendAndWait' }],
        ['Reply', 'n8n-nodes-base.set', hours, 1],
      ],
      hours + 2
    );
    expect(waitTimeOf(parked)).toBe(1 + 5 + (hours - 8));
  });

  it('is 0 without waiting nodes (gaps between nodes are n8n overhead), null without node data', () => {
    const e = execution(
      [
        ['Webhook', 'n8n-nodes-base.webhook', 0, 2],
        ['Slow API', 'n8n-nodes-base.httpRequest', 50, 9000],
      ],
      9100
    );
    expect(waitTimeOf(e)).toBe(0);
    expect(waitTimeOf({ id: '1', data: { resultData: { runData: {} } } })).toBeNull();
    expect(waitTimeOf({ id: '1' })).toBeNull();
  });

  it('never exceeds the run time', () => {
    const e = execution([['Pace', 'n8n-nodes-base.wait', 0, 5000]], 4000);
    expect(waitTimeOf(e)).toBe(4000);
  });
});

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`runs counted like n8n Insights on ${d.name}`, () => {
    let store: SqlStore;
    const run = (id: string, extra: Obj, ts = noon) => store.upsert(normalizeRunPayload({ workflow_id: 'orders', workflow_name: 'Orders', execution_id: id, ...extra }, opts, ts));
    const enrich = (id: string, workflowId: string, mode: string, status = 'success') =>
      store.upsert(
        normalizeN8nExecution({ id, workflowId, mode, status, finished: status === 'success', startedAt: iso(noon - 1000), stoppedAt: iso(noon) })!
      );

    beforeAll(async () => {
      store = await freshStore(d);
      await run('p1', { mode: 'webhook', duration_ms: 1000 });
      await run('p2', { mode: 'trigger', duration_ms: 3000 });
      await run('m1', { mode: 'manual', duration_ms: 50 }); // test run in the editor
      await run('m2', { mode: 'manual', status: 'error', error_message: 'boom', duration_ms: 50 });
      await run('s1', { workflow_id: 'helper', workflow_name: 'Helper', mode: 'integrated', duration_ms: 10 }); // sub-workflow
      await run('u1', { duration_ms: 2000 }); // mode not known yet: counted
      // p3 fails; the Global Error Workflow reports it (one row for the failed run, its own mode)
      await store.upsert(
        normalizeErrorPayload(
          { execution: { id: 'p3', mode: 'webhook', error: { message: 'Timeout' }, lastNodeExecuted: 'Call API' }, workflow: { id: 'orders', name: 'Orders' } },
          noon
        )
      );
      await enrich('p3', 'orders', 'webhook', 'error');
      // the error workflow's own run (mode error) is a run of the error workflow
      await enrich('ew1', 'global_error', 'error');
    });
    afterAll(async () => store?.close());

    it('leaves out manual and sub-workflow runs and says how many', async () => {
      const s = await store.stats({});
      expect(s.total).toBe(5); // p1, p2, u1, p3, ew1
      expect(s.not_counted).toEqual({ manual: 2, sub_workflow: 1 });
      expect(s.by_status).toEqual(expect.arrayContaining([{ status: 'error', count: 1 }]));
      expect(s.error_groups.map((g) => g.sample_message)).toEqual(['Timeout']); // not the manual run's "boom"
      expect(s.workflows.find((w) => w.workflow_id === 'helper')).toBeUndefined();
      const all = await store.stats({ all_runs: true });
      expect(all.total).toBe(8);
      expect(all.not_counted).toBeNull();
    });

    it('counts a failure once, under the workflow that failed, and the error workflow run under itself', async () => {
      const s = await store.stats({});
      expect(s.workflows.find((w) => w.workflow_id === 'orders')).toMatchObject({ count: 4, error_count: 1 });
      expect(s.workflows.find((w) => w.workflow_id === 'global_error')).toMatchObject({ count: 1, error_count: 0 });
    });

    it('averages run time with and without waiting', async () => {
      await store.saveExecutionData('p1', 0);
      await store.saveExecutionData('p2', 2500); // 2.5 s of its 3 s was a Wait node
      let s = await store.stats({ workflow: ['orders'] });
      // p1 1000, p2 3000, u1 2000, p3 1000 (from enrichment)
      expect(s.avg_duration_ms).toBe(1750);
      expect(s.avg_active_duration_ms).toBe(Math.round((1000 + 500 + 2000 + 1000) / 4));
      expect(s.waiting_runs).toBe(1);
      expect(s.wait_unknown_runs).toBe(2); // u1 and p3 were not read yet
      expect(s.workflows[0]).toMatchObject({ avg_duration_ms: 1750, avg_active_duration_ms: 1125 });
      // a wait longer than the duration (clock skew) counts as all waiting, never negative
      await store.saveExecutionData('u1', 9999);
      s = await store.stats({ workflow: ['orders'] });
      expect(s.avg_active_duration_ms).toBe(Math.round((1000 + 500 + 0 + 1000) / 4));
    });
  });

  describe.skipIf(!d.enabled)(`daily totals on ${d.name}`, () => {
    let store: SqlStore;
    const add = (id: string, ts: number, extra: Obj = {}) =>
      store.upsert(normalizeRunPayload({ workflow_id: 'orders', workflow_name: 'Orders', execution_id: id, mode: 'webhook', ...extra }, opts, ts));

    beforeAll(async () => {
      store = await freshStore(d);
      // day 0: 3 runs (one failed, one empty, one waiting), plus a manual run that does not count
      await add('a1', noon, { duration_ms: 1000, token_count: 10, token_count_estimated: true });
      await add('a2', noon + 1, { status: 'error', error_message: 'boom', duration_ms: 500 });
      await add('a3', noon + 2, { duration_ms: 4000, outcome_tag: 'empty_result' });
      await add('a4', noon + 3, { mode: 'manual', duration_ms: 1 });
      await store.saveExecutionData('a3', 3000);
      // day 0, another workflow
      await add('b1', noon + 4, { workflow_id: 'crm', workflow_name: 'CRM', duration_ms: 200, token_count: 5 });
      // day 1 and day 2
      await add('c1', noon + DAY, { duration_ms: 100 });
      await add('c2', noon + 2 * DAY, { duration_ms: 300 });
    });
    afterAll(async () => store?.close());

    const orders = (rows: Awaited<ReturnType<SqlStore['daily']>>, day: number) =>
      rows.find((r) => r.workflow_id === 'orders' && r.day === iso(day0 + day * DAY).slice(0, 10));

    it('adds up runs, failures, empty results, run time, waiting and tokens per workflow and day', async () => {
      const rows = await store.daily({});
      expect(orders(rows, 0)).toEqual({
        day: iso(day0).slice(0, 10),
        workflow_id: 'orders',
        workflow_name: 'Orders',
        runs: 3,
        failures: 1,
        empty_results: 1,
        duration_runs: 3,
        total_duration_ms: 5500,
        total_wait_ms: 3000,
        avg_duration_ms: Math.round(5500 / 3),
        avg_active_duration_ms: Math.round(2500 / 3),
        tokens: 10,
        tokens_estimated: true,
        source: 'detail',
      });
      expect(rows.find((r) => r.workflow_id === 'crm')).toMatchObject({ runs: 1, tokens: 5, tokens_estimated: false });
      expect(rows).toHaveLength(4);
      expect((await store.daily({ workflow: ['CRM'] })).map((r) => r.workflow_id)).toEqual(['crm']);
    });

    it('keeps the totals of pruned days, without changing them, and drops them after the daily retention', async () => {
      const before = await store.daily({});
      // detailed rows kept 1 day back from day 2 noon: day 0 and day 1 are pruned
      const removed = await store.prune(noon + 2 * DAY - DAY, day0 - 400 * DAY);
      expect(removed).toBe(5); // a1..a4 and b1; the cutoff falls on day 1, which is kept whole
      expect(await store.getByExecutionId('a1')).toBeNull();
      const after = await store.daily({});
      expect(after.map(({ source: _s, ...r }) => r)).toEqual(before.map(({ source: _s, ...r }) => r));
      expect(orders(after, 0)!.source).toBe('daily');
      expect(orders(after, 1)!.source).toBe('detail');
      // a range inside the saved days
      expect((await store.daily({ from: day0, to: day0 + DAY - 1 })).map((r) => r.workflow_id).sort()).toEqual(['crm', 'orders']);
      // daily totals older than the daily retention go
      await store.prune(noon + 2 * DAY - DAY, day0 + DAY);
      expect(orders(await store.daily({}), 0)).toBeUndefined();
      expect(orders(await store.daily({}), 1)).toMatchObject({ runs: 1 });
    });
  });
}

describe('Insights counting and daily totals (API)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('reads the waiting time from the run and serves counted stats and daily totals', async () => {
    const t = Date.now() - 60_000;
    const full = {
      id: '701',
      workflowId: 'wf_w',
      mode: 'webhook',
      status: 'success',
      finished: true,
      startedAt: iso(t),
      stoppedAt: iso(t + 25_000),
      workflowData: { id: 'wf_w', name: 'Waits', nodes: [{ name: 'Webhook', type: 'n8n-nodes-base.webhook' }, { name: 'Pace', type: 'n8n-nodes-base.wait' }], connections: {} },
      data: { resultData: { runData: { Webhook: [{ startTime: t, executionTime: 1, data: { main: [[{ json: {} }]] } }], Pace: [{ startTime: t + 2, executionTime: 20_000, data: { main: [[{ json: {} }]] } }] } } },
    };
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      const body = url.includes('includeData=true') ? full : { ...full, data: undefined, workflowData: undefined };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', n8nBaseUrl: 'http://n8n:5678', n8nApiKey: 'k', enrichDelayMs: 5, missedRunPollMs: 0 };
    const store = await createStore(config);
    app = await buildApp({ config, store, n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: fetchMock }), logger: false });
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'wf_w', workflow_name: 'Waits', execution_id: '701' } });
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'wf_w', workflow_name: 'Waits', execution_id: '702', mode: 'manual', duration_ms: 3 } });
    const end = Date.now() + 3000;
    while ((await store.getByExecutionId('701'))?.wait_ms === null && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await store.getByExecutionId('701')).toMatchObject({ duration_ms: 25_000, wait_ms: 20_001 });

    const stats = (await app.inject('/api/stats')).json();
    expect(stats).toMatchObject({ total: 1, avg_duration_ms: 25_000, avg_active_duration_ms: 25_000 - 20_001, not_counted: { manual: 1, sub_workflow: 0 } });
    expect((await app.inject('/api/stats?all_runs=true')).json().total).toBe(2);
    const daily = (await app.inject(`/api/stats/daily?from=${t - 1000}`)).json();
    expect(daily.items).toEqual([expect.objectContaining({ workflow_id: 'wf_w', runs: 1, total_duration_ms: 25_000, total_wait_ms: 20_001, source: 'detail' })]);
    expect((await app.inject('/api/stats/daily?from=nope')).statusCode).toBe(400);
  });
});
