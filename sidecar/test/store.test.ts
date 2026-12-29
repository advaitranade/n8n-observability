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
        await driver.exec('DROP TABLE IF EXISTS sidecar_meta');
        await driver.exec('DROP TABLE IF EXISTS signature_backup_v1');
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

    describe('error group items and bursts', () => {
      // A separate, minute-aligned window so these rows do not mix with the tests above.
      const t1 = t0 + 10 * 86_400_000;
      const MIN = 60_000;
      const range = { from: t1, to: t1 + 60 * MIN };
      const fail = (id: string, message: string, ts: number) =>
        store.upsert(normalizeErrorPayload({ execution: { id, error: { message } }, workflow: { id: 'wf_items' } }, ts));
      const group = async (pattern: string) => {
        const stats = await store.stats(range);
        const g = stats.error_groups.find((x) => x.error_signature === pattern);
        expect(g, pattern).toBeDefined();
        return g!;
      };

      beforeAll(async () => {
        // one item failing repeatedly: the same order, once a minute for 20 minutes
        for (let i = 0; i < 20; i++) {
          await fail(`rep_${i}`, 'Order D-412 failed: card declined after 3 attempts', t1 + i * MIN + 5_000);
        }
        // many items failing together: 20 contacts within the same minute
        for (let i = 0; i < 20; i++) {
          await fail(`burst_${i}`, `Sync failed for contact ${10001 + i} (timeout of 30000ms exceeded)`, t1 + 30 * MIN + i * 1_000);
        }
        // no identifier at all: only a status code and a duration
        for (let i = 0; i < 5; i++) {
          await fail(`noid_${i}`, `Request failed with status code 503 after ${1200 + i}ms`, t1 + 40 * MIN + i * MIN);
        }
        // ids that are prefixes of one another must not be confused by the item filter
        await fail('pre_1', 'Invoice 12 could not be sent', t1 + 50 * MIN);
        await fail('pre_2', 'Invoice 123 could not be sent', t1 + 50 * MIN + 1);
        await fail('pre_3', 'Invoice 123 could not be sent', t1 + 50 * MIN + 2);
      });

      it('tells one item failing repeatedly apart from many items failing together', async () => {
        const repeated = await group('Order <id> failed: card declined after <n> attempts');
        expect(repeated).toMatchObject({
          count: 20,
          distinct_items: 1,
          top_items: [{ item: 'D-412', count: 20 }],
          peak_per_minute: 1,
          first_seen: t1 + 5_000,
          last_seen: t1 + 19 * MIN + 5_000,
          unidentified_count: 0,
          items_sampled: false,
        });

        const burst = await group('Sync failed for contact <n> (timeout of <duration> exceeded)');
        expect(burst).toMatchObject({ count: 20, distinct_items: 20, peak_per_minute: 20, first_seen: t1 + 30 * MIN, last_seen: t1 + 30 * MIN + 19_000 });
        // the duration "30000ms" is not an item; top 5 are the contacts (ties sorted by name)
        expect(burst.top_items).toEqual(['10001', '10002', '10003', '10004', '10005'].map((item) => ({ item, count: 1 })));
      });

      it('reports no items, not a guess, when messages name none', async () => {
        const g = await group('Request failed with status code 503 after <duration>');
        expect(g).toMatchObject({ count: 5, distinct_items: null, top_items: [], unidentified_count: 5, peak_per_minute: 1 });
      });

      it('filters executions to one item exactly', async () => {
        const signature = 'Invoice <n> could not be sent';
        const twelve = await store.list({ error_signature: signature, error_item: '12', limit: 10, offset: 0 });
        expect(twelve.items.map((r) => r.execution_id)).toEqual(['pre_1']);
        const oneTwoThree = await store.list({ error_signature: signature, error_item: '123', limit: 1, offset: 1 });
        expect(oneTwoThree.total).toBe(2);
        expect(oneTwoThree.items.map((r) => r.execution_id)).toEqual(['pre_2']); // newest first, second page
        const order = await store.list({ ...range, error_item: 'D-412', limit: 100, offset: 0 });
        expect(order.total).toBe(20);
        expect((await store.list({ ...range, error_item: 'nope', limit: 10, offset: 0 })).total).toBe(0);
      });

      it('works on rows stored before this existed, from the stored error_message alone', async () => {
        // a row written directly, the way older sidecar versions stored it
        const legacyTs = t1 + 55 * MIN;
        await driver.query(
          `INSERT INTO executions (execution_id, workflow_id, status, error_message, error_signature, ts, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ['legacy_1', 'wf_items', 'error', 'Customer CUS-0042 not found', 'Customer <id> not found', legacyTs, legacyTs, legacyTs]
        );
        const g = await group('Customer <id> not found');
        expect(g).toMatchObject({ count: 1, distinct_items: 1, top_items: [{ item: 'CUS-0042', count: 1 }], first_seen: legacyTs, last_seen: legacyTs });
        expect((await store.list({ error_item: 'CUS-0042', limit: 10, offset: 0 })).items.map((r) => r.execution_id)).toEqual(['legacy_1']);
      });
    });

    describe('error groups by cause and node', () => {
      const t2 = t0 + 20 * 86_400_000;
      const range = { from: t2, to: t2 + 3_600_000 };
      const fail = (id: string, message: string, node: string | undefined, ts: number) =>
        store.upsert(normalizeErrorPayload({ execution: { id, error: { message }, lastNodeExecuted: node }, workflow: { id: 'wf_nodes' } }, ts));

      beforeAll(async () => {
        await fail('c1', 'Request failed with status code 401', 'HTTP Request', t2 + 1);
        await fail('c2', 'Request failed with status code 503', 'HTTP Request', t2 + 2);
        await fail('c3', 'Missing required field "email"', 'Validate', t2 + 3);
        await fail('c4', 'Missing required field "phone"', 'Validate', t2 + 4);
        await fail('c5', 'Order 1001 timed out after 30000ms', 'Fetch Order', t2 + 5);
        await fail('c6', 'Order 1002 timed out after 30000ms', 'Fetch Order', t2 + 6);
        await fail('c7', 'Rate limit hit', 'Slack', t2 + 7);
        await fail('c8', 'Rate limit hit', 'Gmail', t2 + 8);
        await fail('c9', 'Rate limit hit', undefined, t2 + 9);
      });

      it('keeps different causes apart and groups the same cause', async () => {
        const groups = (await store.stats(range)).error_groups.map((g) => [g.error_signature, g.failed_node, g.count]);
        expect(groups).toEqual(
          expect.arrayContaining([
            ['Request failed with status code 401', 'HTTP Request', 1],
            ['Request failed with status code 503', 'HTTP Request', 1],
            ['Missing required field "email"', 'Validate', 1],
            ['Missing required field "phone"', 'Validate', 1],
            ['Order <n> timed out after <duration>', 'Fetch Order', 2],
          ])
        );
      });

      it('splits the same message from two nodes into two groups, and filters by node', async () => {
        const stats = await store.stats(range);
        const rate = stats.error_groups.filter((g) => g.error_signature === 'Rate limit hit');
        expect(rate.map((g) => [g.failed_node, g.count, g.peak_per_minute]).sort()).toEqual(
          [
            ['Gmail', 1, 1],
            ['Slack', 1, 1],
            [null, 1, 1],
          ].sort()
        );
        const ids = async (failed_node: string | null) =>
          (await store.list({ ...range, error_signature: 'Rate limit hit', failed_node, limit: 10, offset: 0 })).items.map((r) => r.execution_id);
        expect(await ids('Slack')).toEqual(['c7']);
        expect(await ids('Gmail')).toEqual(['c8']);
        expect(await ids(null)).toEqual(['c9']);
      });
    });

    it('recalculates stored signatures from error_message when the rules change, keeping a backup', async () => {
      const ts = t0 + 30 * 86_400_000;
      // rows as an older sidecar stored them, with version 1 signatures
      const legacy: Array<[string, string, string]> = [
        ['sig_1', 'Request failed with status code 401', 'Request failed with status code <n>'],
        ['sig_2', 'Request failed with status code 503', 'Request failed with status code <n>'],
        ['sig_3', 'Missing required field "email"', 'Missing required field "<str>"'],
      ];
      for (const [id, message, oldSig] of legacy) {
        await driver.query(
          `INSERT INTO executions (execution_id, status, failed_node, error_message, error_signature, ts, created_at, updated_at)
           VALUES (?, 'error', 'HTTP Request', ?, ?, ?, ?, ?)`,
          [id, message, oldSig, ts, ts, ts]
        );
      }
      await driver.query('DELETE FROM sidecar_meta');

      const fresh = new SqlStore(driver);
      await fresh.init();
      expect(fresh.signatureMigration).toMatchObject({ from: 1, to: 2, changed: 3, backupTable: 'signature_backup_v1' });
      const sigs = (await fresh.list({ from: ts, to: ts, limit: 10, offset: 0 })).items.map((r) => [r.execution_id, r.error_signature]).sort();
      expect(sigs).toEqual([
        ['sig_1', 'Request failed with status code 401'],
        ['sig_2', 'Request failed with status code 503'],
        ['sig_3', 'Missing required field "email"'],
      ]);
      const backup = await driver.query<{ error_signature: string }>(
        `SELECT b.error_signature FROM signature_backup_v1 b JOIN executions e ON e.id = b.id WHERE e.execution_id = 'sig_1'`
      );
      expect(backup.map((b) => b.error_signature)).toEqual(['Request failed with status code <n>']);

      // already on the current version: nothing to do
      const again = new SqlStore(driver);
      await again.init();
      expect(again.signatureMigration).toBeNull();
    });
  });
}

describe('signature recalculation on a SQLite file', () => {
  it('copies the database file before rewriting signatures', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sig-backup-'));
    const file = path.join(dir, 'telemetry.db');
    try {
      const first = new SqlStore(sqliteDriver(file));
      await first.init();
      await first.close();

      // simulate a database written by the previous rules
      const old = sqliteDriver(file);
      await old.query(
        `INSERT INTO executions (execution_id, status, error_message, error_signature, ts, created_at, updated_at)
         VALUES ('f1', 'error', 'Request failed with status code 401', 'Request failed with status code <n>', 1, 1, 1)`
      );
      await old.query('DELETE FROM sidecar_meta');
      await old.close();

      const store = new SqlStore(sqliteDriver(file));
      await store.init();
      const backupFile = store.signatureMigration?.backupFile;
      expect(backupFile).toMatch(/telemetry\.db\.bak-before-signatures-v2-\d{8}T\d{6}$/);
      expect((await store.getByExecutionId('f1'))?.error_signature).toBe('Request failed with status code 401');
      await store.close();

      // the copy still holds the old signature
      const copy = sqliteDriver(backupFile!);
      const [row] = await copy.query<{ error_signature: string }>("SELECT error_signature FROM executions WHERE execution_id = 'f1'");
      expect(row?.error_signature).toBe('Request failed with status code <n>');
      await copy.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
