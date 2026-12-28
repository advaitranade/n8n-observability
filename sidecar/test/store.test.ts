import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgresDriver, sqliteDriver, toPgPlaceholders } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { normalizeErrorPayload, normalizeRunPayload } from '../src/normalize.js';

const PG_URL = process.env.TEST_DATABASE_URL;

const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];

it('converts placeholders for postgres', () => {
  expect(toPgPlaceholders('a = ? AND b IN (?, ?)')).toBe('a = $1 AND b IN ($2, $3)');
});

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`SqlStore on ${d.name}`, () => {
    let store: SqlStore;
    let driver: Driver;
    const opts = { highTokenThreshold: 100 };
    const t0 = 1_766_224_800_000;

    beforeAll(async () => {
      driver = d.make();
      if (d.name === 'postgres') {
        await driver.exec('DROP TABLE IF EXISTS executions');
        await driver.exec('DROP TABLE IF EXISTS webhook_payloads');
      }
      store = new SqlStore(driver);
      await store.init();
      await store.init(); // idempotent
    });
    afterAll(async () => {
      await store?.close();
    });

    it('upserts, merges and reads back with correct types', async () => {
      const first = await store.upsert(normalizeRunPayload({ workflow_id: 'w', workflow_name: 'W', execution_id: 'e1', token_count: 500, duration_ms: 42 }, opts, t0));
      expect(first).toMatchObject({ execution_id: 'e1', status: 'success', outcome_tag: 'high_tokens', token_count: 500, duration_ms: 42, ts: t0 });
      expect(typeof first.id).toBe('number');

      const merged = await store.upsert(
        normalizeErrorPayload({ execution: { id: 'e1', error: { message: 'boom 1' }, lastNodeExecuted: 'N' }, workflow: { id: 'w' } }, t0 + 10)
      );
      expect(merged).toMatchObject({ id: first.id, status: 'error', outcome_tag: 'error', failed_node: 'N', token_count: 500, ts: t0, has_run_event: true, has_error_event: true });

      // events without an execution id never merge
      const orphan = () => normalizeErrorPayload({ trigger: { error: { message: 'x' } }, workflow: { id: 'w' } }, t0 + 20);
      await store.upsert(orphan());
      await store.upsert(orphan());

      const { total, items } = await store.list({ limit: 10, offset: 0 });
      expect(total).toBe(3);
      expect(items[0]!.ts).toBe(t0 + 20);
    });

    it('filters case-insensitively and aggregates stats', async () => {
      const found = await store.list({ q: 'BOOM', limit: 10, offset: 0 });
      expect(found.items.map((i) => i.execution_id)).toEqual(['e1']);

      const stats = await store.stats({ from: t0 - 1, to: t0 + 100 });
      expect(stats.total).toBe(3);
      expect(stats.total_tokens).toBe(500);
      expect(stats.avg_duration_ms).toBe(42);
      expect(stats.error_groups.map((g) => [g.error_signature, g.count])).toEqual(
        expect.arrayContaining([
          ['boom <n>', 1],
          ['x', 2],
        ])
      );
    });

    it('prunes old rows', async () => {
      expect(await store.prune(t0 + 15)).toBe(1);
      expect((await store.list({ limit: 10, offset: 0 })).total).toBe(2);
      expect(await store.ping()).toBe(true);
      expect(await store.missingTiming(0, 10)).toEqual([]); // remaining rows have no execution id
    });

    it('stores webhook payloads keyed by execution id and prunes them with the summary rows', async () => {
      const day = 86_400_000;
      const base = { workflow_id: 'w', node_name: 'Webhook', node_type: 'n8n-nodes-base.webhook', webhook_url: 'http://n8n/webhook/x', binary: null, truncated: false, captured_at: t0 };
      await store.upsert(normalizeRunPayload({ workflow_id: 'w', execution_id: 'p_new', started_at: t0, duration_ms: 1 }, opts, t0));
      await store.upsert(normalizeRunPayload({ workflow_id: 'w', execution_id: 'p_old', started_at: t0 - 100 * day, duration_ms: 1 }, opts, t0 - 100 * day));
      await store.savePayload({ ...base, execution_id: 'p_new', method: 'POST', headers: { 'content-type': 'application/json' }, query: { a: '1' }, params: {}, body: { order: { id: 7, items: [1, 2] } }, ts: t0 });
      await store.savePayload({ ...base, execution_id: 'p_old', method: 'GET', headers: {}, query: null, params: null, body: null, ts: t0 - 100 * day });
      await store.savePayload({ ...base, execution_id: 'p_orphan', method: 'GET', headers: {}, query: null, params: null, body: 'text body', ts: t0 });

      // upsert replaces
      await store.savePayload({ ...base, execution_id: 'p_new', method: 'PUT', headers: { 'content-type': 'application/json' }, query: { a: '1' }, params: {}, body: { order: { id: 7, items: [1, 2] } }, truncated: true, ts: t0 });
      expect(await store.getPayload('p_new')).toEqual({
        ...base,
        execution_id: 'p_new',
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        query: { a: '1' },
        params: {},
        body: { order: { id: 7, items: [1, 2] } },
        truncated: true,
        ts: t0,
      });
      expect(await store.hasPayload('p_new')).toBe(true);
      expect(await store.getPayload('missing')).toBeNull();
      expect((await store.getPayload('p_orphan'))?.body).toBe('text body');

      await store.prune(t0 - 90 * day);
      expect(await store.hasPayload('p_new')).toBe(true);
      expect(await store.hasPayload('p_old')).toBe(false); // older than retention
      expect(await store.hasPayload('p_orphan')).toBe(false); // its summary row does not exist
      expect(await store.getByExecutionId('p_new')).not.toBeNull();
    });

    it('adds the payload table to an existing database without touching stored executions', async () => {
      const before = await store.list({ limit: 1000, offset: 0 });
      await driver.exec('DROP TABLE webhook_payloads'); // simulate a database created before this feature
      await store.init();
      const after = await store.list({ limit: 1000, offset: 0 });
      expect(after.total).toBe(before.total);
      expect(after.items.map((r) => r.execution_id)).toEqual(before.items.map((r) => r.execution_id));
      expect(await store.hasPayload('p_new')).toBe(false);
    });
  });
}
