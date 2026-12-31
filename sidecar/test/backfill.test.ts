import { describe, expect, it, vi } from 'vitest';
import { runBackfill } from '../src/backfill.js';
import { sqliteDriver } from '../src/db/index.js';
import { SqlStore } from '../src/db/store.js';
import { createN8nClient } from '../src/n8n.js';

const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const DAY = 86_400_000;

const executionsPage1 = {
  data: [
    { id: '105', workflowId: 'wf1', status: 'running', mode: 'webhook', startedAt: iso(1000), stoppedAt: null },
    { id: '104', workflowId: 'wf1', status: 'success', mode: 'webhook', startedAt: iso(60_000), stoppedAt: iso(58_500) },
    { id: '103', workflowId: 'wf2', status: 'error', mode: 'trigger', startedAt: iso(DAY), stoppedAt: iso(DAY - 2000) },
  ],
  nextCursor: 'c2',
};
const executionsPage2 = {
  data: [
    { id: '102', workflowId: 'wf1', status: 'success', mode: 'manual', startedAt: iso(2 * DAY), stoppedAt: iso(2 * DAY - 10) },
    { id: '101', workflowId: 'wf1', status: 'success', mode: 'webhook', startedAt: iso(40 * DAY), stoppedAt: iso(40 * DAY - 10) },
    { id: '100', workflowId: 'wf1', status: 'success', mode: 'webhook', startedAt: iso(41 * DAY), stoppedAt: iso(41 * DAY - 10) },
  ],
  nextCursor: 'c3',
};
const failedFull = {
  id: '103',
  data: { resultData: { lastNodeExecuted: 'Charge Card', error: { message: 'Payment API returned 503 for order D-412', stack: 'Error: ...' } } },
};

function setup() {
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/api/v1/workflows') {
      return json({ data: [{ id: 'wf1', name: 'Orders' }, { id: 'wf2', name: 'Billing' }], nextCursor: null });
    }
    if (url.pathname === '/api/v1/executions') {
      return json(url.searchParams.get('cursor') === 'c2' ? executionsPage2 : executionsPage1);
    }
    if (url.pathname === '/api/v1/executions/103') {
      return json(failedFull);
    }
    if (url.pathname === '/api/v1/executions/104') {
      return json({
        ...executionsPage1.data[1],
        data: { resultData: { runData: { Hook: [{ startTime: 1, data: { main: [[{ json: { headers: { cookie: 'c' }, query: {}, params: {}, body: { a: 1 } } }]] } }] } } },
        workflowData: { nodes: [{ name: 'Hook', type: 'n8n-nodes-base.webhook', parameters: { httpMethod: 'POST' } }] },
      });
    }
    return new Response('{}', { status: 404 });
  });
  const n8n = createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: fetchMock });
  const store = new SqlStore(sqliteDriver(':memory:'));
  return { n8n, store, fetchMock };
}

describe('runBackfill', () => {
  it('imports finished non-manual executions within the window, with error details', async () => {
    const { n8n, store, fetchMock } = setup();
    await store.init();
    const r = await runBackfill(store, n8n, { days: 30 });

    expect(r).toEqual({ scanned: 4, imported: 2, errors: 1, skippedManual: 1, skippedUnfinished: 1, webhookPayloads: 0 });
    // stops paging once it reaches executions older than the window
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('/executions?')).length).toBe(2);

    const ok = await store.getByExecutionId('104');
    expect(ok).toMatchObject({ workflow_name: 'Orders', status: 'success', duration_ms: 1500, mode: 'webhook' });

    const failed = await store.getByExecutionId('103');
    expect(failed).toMatchObject({
      workflow_name: 'Billing',
      status: 'error',
      failed_node: 'Charge Card',
      error_message: 'Payment API returned 503 for order D-412',
      duration_ms: 2000,
      outcome_tag: 'error',
    });
    expect(failed?.error_signature).toContain('<id>');
    expect(await store.getByExecutionId('102')).toBeNull(); // manual
    expect(await store.getByExecutionId('101')).toBeNull(); // outside window
    expect(await store.getByExecutionId('105')).toBeNull(); // still running

    // idempotent
    await runBackfill(store, n8n, { days: 30 });
    expect((await store.list({ limit: 100, offset: 0 })).total).toBe(2);
    await store.close();
  });

  it('keeps paging past an empty page that still has a nextCursor (n8n 3.x)', async () => {
    const { n8n, store } = setup();
    await store.init();
    const listExecutions = n8n.listExecutions.bind(n8n);
    n8n.listExecutions = async (o) => (o.cursor ? listExecutions({ ...o, cursor: o.cursor === 'empty' ? null : o.cursor }) : { data: [], nextCursor: 'empty' });
    const r = await runBackfill(store, n8n, { days: 30 });
    expect(r).toMatchObject({ imported: 2, errors: 1 });
    expect(await store.getByExecutionId('104')).not.toBeNull();
    await store.close();
  });

  it('can include manual runs', async () => {
    const { n8n, store } = setup();
    await store.init();
    const r = await runBackfill(store, n8n, { days: 30, includeManual: true });
    expect(r.imported).toBe(3);
    await store.close();
  });

  it('optionally captures webhook data for imported executions', async () => {
    const { n8n, store } = setup();
    await store.init();
    const r = await runBackfill(store, n8n, { days: 30, webhookData: true });
    expect(r.webhookPayloads).toBe(1);
    expect(await store.getPayload('104')).toMatchObject({ method: 'POST', headers: {}, body: { a: 1 } });
    expect(await store.hasPayload('103')).toBe(false); // no webhook node in that execution's data
    await store.close();
  });
});
