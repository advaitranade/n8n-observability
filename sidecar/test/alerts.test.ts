import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Alerter, alertPayload } from '../src/alerts.js';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createStore, postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { createN8nClient } from '../src/n8n.js';
import { normalizeErrorPayload, normalizeRunPayload } from '../src/normalize.js';

const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'daily_workflow_totals', 'reviews', 'error_group_state'];
const DELAY = 60_000;
const t0 = 1_798_000_000_000;

async function reset(driver: Driver) {
  for (const t of TABLES) {
    await driver.exec(`DROP TABLE IF EXISTS ${t}`);
  }
}

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`error group alerts on ${d.name}`, () => {
    let driver: Driver;
    let store: SqlStore;
    const fail = (id: string, message: string, ts: number, extra: Record<string, unknown> = {}) =>
      store.upsert(normalizeRunPayload({ workflow_id: 'orders', workflow_name: 'Orders', execution_id: id, status: 'error', error_message: message, failed_node: 'Call API', ...extra }, { highTokenThreshold: 1 }, ts));
    const due = async (at: number) => (await store.dueAlerts(at)).map((a) => [a.kind, a.group.error_signature, a.count]);
    const send = async (at: number) => {
      const alerts = await store.dueAlerts(at);
      for (const a of alerts) {
        await store.alertDone(a.group, { sent: true });
      }
      return alerts.map((a) => [a.kind, a.group.error_signature]);
    };

    beforeAll(async () => {
      driver = d.make();
      await reset(driver);
      // a database from before group state, with failures already in it
      const old = new SqlStore(driver);
      await old.init();
      await old.upsert(normalizeRunPayload({ workflow_id: 'orders', execution_id: 'old1', status: 'error', error_message: 'Old failure 1', failed_node: 'Call API' }, { highTokenThreshold: 1 }, t0 - 1000));
      await driver.exec('DELETE FROM error_group_state');
      await driver.exec("DELETE FROM sidecar_meta WHERE key = 'error_group_state'");
      store = new SqlStore(driver, { alertDelayMs: DELAY });
      await store.init();
    });
    afterAll(async () => store?.close());

    it('records existing groups as open, without alerting about them', async () => {
      expect(await store.groupStates()).toEqual([expect.objectContaining({ error_signature: 'Old failure <n>', failed_node: 'Call API', status: 'open', alert_kind: null })]);
      expect(await due(Date.now() + 10 * DELAY)).toEqual([]);
      // a repeat of an existing group does not alert either
      await fail('old2', 'Old failure 2', t0);
      expect(await due(Date.now() + 10 * DELAY)).toEqual([]);
    });

    it('alerts once when a group is new, after the delay, and never on repeats', async () => {
      await fail('n1', 'Timeout calling partner', t0 + 1);
      expect(await due(Date.now())).toEqual([]); // not yet: the failure may still move group
      expect(await send(Date.now() + DELAY)).toEqual([['new', 'Timeout calling partner']]);
      for (let i = 2; i < 20; i++) {
        await fail(`n${i}`, 'Timeout calling partner', t0 + i);
      }
      expect(await due(Date.now() + 10 * DELAY)).toEqual([]);
      const g = (await store.groupStates()).find((s) => s.error_signature === 'Timeout calling partner')!;
      expect(g).toMatchObject({ status: 'open', alert_count: 1, first_seen: t0 + 1, last_seen: t0 + 19 });
      // the same message from another node is another group
      await fail('n20', 'Timeout calling partner', t0 + 20, { failed_node: 'Retry API' });
      expect((await store.dueAlerts(Date.now() + DELAY)).map((a) => [a.kind, a.group.failed_node])).toEqual([['new', 'Retry API']]);
      await send(Date.now() + DELAY);
    });

    it('alerts again when a group marked fixed fails after that, not for failures from before', async () => {
      const fixed = await store.setGroupFixed('Timeout calling partner', 'Call API', true);
      expect(fixed).toMatchObject({ status: 'fixed' });
      // reported late: it happened before the fix
      await fail('late', 'Timeout calling partner', fixed!.fixed_at! - 5000);
      expect(await due(Date.now() + DELAY)).toEqual([]);
      expect((await store.groupStates()).find((s) => s.error_signature === 'Timeout calling partner' && s.failed_node === 'Call API')?.status).toBe('fixed');

      await fail('back1', 'Timeout calling partner', fixed!.fixed_at! + 1000);
      await fail('back2', 'Timeout calling partner', fixed!.fixed_at! + 2000);
      expect(await due(Date.now() + DELAY)).toEqual([['returned', 'Timeout calling partner', 2]]); // failures since the fix
      await send(Date.now() + DELAY);
      await fail('back3', 'Timeout calling partner', fixed!.fixed_at! + 3000);
      expect(await due(Date.now() + 10 * DELAY)).toEqual([]);
      const stats = await store.stats({ from: t0 - 10_000, to: Date.now() + DELAY });
      expect(stats.error_groups.find((g) => g.error_signature === 'Timeout calling partner' && g.failed_node === 'Call API')).toMatchObject({
        state: 'open',
        fixed_at: fixed!.fixed_at,
      });

      // opening a group by hand does not alert
      await store.setGroupFixed('Timeout calling partner', 'Call API', true);
      await store.setGroupFixed('Timeout calling partner', 'Call API', false);
      expect(await due(Date.now() + 10 * DELAY)).toEqual([]);
      expect(await store.setGroupFixed('Never seen', null, true)).toBeNull();
    });

    it('drops the alert when the failure moves to another group or is a manual run', async () => {
      const NF = 'The resource you are requesting could not be found';
      await fail('mv1', NF, t0 + 100, { failed_node: 'AI Agent' });
      // the Error Trigger adds the cause: the run now belongs to a more specific group
      await store.upsert(
        normalizeErrorPayload({ execution: { id: 'mv1', error: { message: NF, description: 'The model `gpt-5-mini` has been deprecated' }, lastNodeExecuted: 'AI Agent' }, workflow: { id: 'orders' } }, t0 + 100)
      );
      expect(await send(Date.now() + DELAY)).toEqual([['new', `${NF} — The model \`<str>\` has been deprecated`]]);
      expect((await store.groupStates()).some((s) => s.error_signature === NF)).toBe(false); // forgotten, so a real one alerts later

      // a test run from the editor
      await fail('man1', 'Only in a test run', t0 + 200, { mode: 'manual' });
      // mode not known yet, then the enrichment says it was manual
      await fail('man2', 'Mode found later', t0 + 201);
      await store.upsert({ ...normalizeRunPayload({ workflow_id: 'orders', execution_id: 'man2', mode: 'manual' }, { highTokenThreshold: 1 }, t0 + 201), source: 'enrich', status: 'error', outcome_tag: null, outcome_tag_source: null });
      expect(await send(Date.now() + DELAY)).toEqual([]);
    });

    it('retries a failed delivery later and gives up when told', async () => {
      await fail('r1', 'Webhook down', t0 + 300);
      const [a] = await store.dueAlerts(Date.now() + DELAY);
      await store.alertDone(a!.group, { sent: false, retryAt: Date.now() + 5 * DELAY });
      expect(await due(Date.now() + 2 * DELAY)).toEqual([]);
      const [again] = await store.dueAlerts(Date.now() + 5 * DELAY);
      expect(again!.group.alert_attempts).toBe(1);
      await store.alertDone(again!.group, { sent: false, retryAt: null });
      expect(await due(Date.now() + 100 * DELAY)).toEqual([]);
    });

    it('queues nothing when no webhook is set', async () => {
      const quiet = new SqlStore(driver);
      await quiet.upsert(normalizeRunPayload({ workflow_id: 'orders', execution_id: 'q1', status: 'error', error_message: 'Quiet failure' }, { highTokenThreshold: 1 }, t0 + 400));
      expect((await quiet.groupStates()).find((s) => s.error_signature === 'Quiet failure')).toMatchObject({ status: 'open', alert_kind: null });
    });
  });
}

describe('sending alerts', () => {
  it('posts each due alert once, masked, with the token, and retries when the webhook fails', async () => {
    const store = new SqlStore(sqliteDriver(':memory:'), { alertDelayMs: 0 });
    await store.init();
    await store.upsert(
      normalizeRunPayload(
        { workflow_id: 'crm', workflow_name: 'CRM Sync', execution_id: 'a1', status: 'error', error_message: 'Contact jane@example.com rejected', failed_node: 'HubSpot', correlation_id: 'C-9' },
        { highTokenThreshold: 1 },
        t0
      )
    );
    const posts: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let up = false;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      posts.push({ url: String(url), headers: init!.headers as Record<string, string>, body: JSON.parse(String(init!.body)) });
      return new Response('{}', { status: up ? 200 : 503 });
    });
    const alerter = new Alerter(store, { url: 'http://n8n:5678/webhook/alerts', token: 'secret-1', fetchImpl, dashboardUrl: 'http://grafana:3000/d/n8n' });
    const now = Date.now() + 1000;
    expect(await alerter.tick(now)).toEqual({ sent: 0, failed: 1 });
    expect(await alerter.tick(now + 1000)).toEqual({ sent: 0, failed: 0 }); // backs off
    up = true;
    expect(await alerter.tick(now + 61_000)).toEqual({ sent: 1, failed: 0 });
    expect(await alerter.tick(now + 10 * 61_000)).toEqual({ sent: 0, failed: 0 }); // never twice
    expect(posts).toHaveLength(2);
    expect(posts[1]!.url).toBe('http://n8n:5678/webhook/alerts');
    expect(posts[1]!.headers['X-Alert-Token']).toBe('secret-1');
    expect(posts[1]!.body).toMatchObject({
      event: 'error_group.new',
      summary: 'New error in CRM Sync at HubSpot: Contact <email> rejected',
      error_signature: 'Contact <email> rejected',
      failed_node: 'HubSpot',
      failures: 1,
      workflows: 1,
      fixed_at: null,
      dashboard_url: 'http://grafana:3000/d/n8n',
      latest: { execution_id: 'a1', workflow_name: 'CRM Sync', error_message: 'Contact [email] rejected', correlation_id: 'C-9' },
    });
    await store.close();
  });

  it('describes a returning group', () => {
    const sample = { execution_id: '5', workflow_id: 'w', workflow_name: 'W', error_message: 'x', error_description: null, error_code: '503', correlation_id: null, ts: t0, execution_url: null };
    const p = alertPayload({
      kind: 'returned',
      count: 3,
      workflow_count: 1,
      group: { error_signature: 'x', failed_node: null, status: 'open', first_seen: t0, last_seen: t0, fixed_at: t0 - 1, alert_kind: 'returned', alert_due_at: t0, alerted_at: null, alert_count: 1, alert_attempts: 0 },
      sample: sample as never,
    });
    expect(p).toMatchObject({ event: 'error_group.returned', summary: 'Error marked fixed is back in W: x', failures: 3, latest: { error_code: '503' } });
  });

  it('rejects an alert URL that is not http(s)', () => {
    expect(() => loadConfig({ ALERT_WEBHOOK_URL: 'ftp://x' })).toThrow(/ALERT_WEBHOOK_URL must be an http or https URL/);
    expect(() => loadConfig({ ALERT_WEBHOOK_URL: 'not a url' })).toThrow(/not a valid URL/);
    expect(loadConfig({}).alertWebhookUrl).toBeUndefined();
    expect(loadConfig({ ALERT_WEBHOOK_URL: 'http://n8n:5678/webhook/x' })).toMatchObject({ alertWebhookUrl: 'http://n8n:5678/webhook/x', alertDelayMs: 60_000 });
  });
});

describe('alerts through the API', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('alerts on a new group, lets it be marked fixed, and alerts when it returns', async () => {
    const posts: Array<Record<string, unknown>> = [];
    const alertFetch = vi.fn<typeof fetch>(async (_u, init) => {
      posts.push(JSON.parse(String(init!.body)));
      return new Response('{}', { status: 200 });
    });
    const config: Config = { ...loadConfig({ ALERT_WEBHOOK_URL: 'http://n8n:5678/webhook/alerts', ALERT_DELAY_MS: '0' }), sqlitePath: ':memory:', missedRunPollMs: 0 };
    const store = await createStore(config);
    app = await buildApp({ config, store, n8n: createN8nClient({ timeoutMs: 1000 }), logger: false, alertFetch, alertPollMs: 10 });
    await app.ready();
    const report = (id: string) =>
      app!.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'w', workflow_name: 'Orders', execution_id: id, status: 'error', error_message: 'Out of stock', failed_node: 'Reserve' } });
    const waitFor = async (n: number) => {
      const end = Date.now() + 3000;
      while (posts.length < n && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    await report('1');
    await report('2');
    await waitFor(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(posts.map((p) => p.event)).toEqual(['error_group.new']);

    const groups = (await app.inject('/api/stats')).json().error_groups;
    expect(groups).toEqual([expect.objectContaining({ error_signature: 'Out of stock', failed_node: 'Reserve', state: 'open', count: 2 })]);
    const put = await app.inject({ method: 'PUT', url: '/api/error-groups/state', payload: { error_signature: 'Out of stock', failed_node: 'Reserve', fixed: true } });
    expect(put.json()).toMatchObject({ status: 'fixed' });
    expect((await app.inject('/api/stats')).json().error_groups[0]).toMatchObject({ state: 'fixed' });
    expect((await app.inject({ method: 'PUT', url: '/api/error-groups/state', payload: { error_signature: 'Nope', fixed: true } })).statusCode).toBe(404);
    expect((await app.inject('/api/error-groups/state')).json()).toMatchObject({ alerts: true, items: [expect.objectContaining({ status: 'fixed' })] });

    await new Promise((r) => setTimeout(r, 5));
    await report('3');
    await waitFor(2);
    expect(posts.map((p) => p.event)).toEqual(['error_group.new', 'error_group.returned']);
    expect(posts[1]).toMatchObject({ failures: 1, failed_node: 'Reserve' });
  });
});
