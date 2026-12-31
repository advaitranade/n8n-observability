import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgresDriver, sqliteDriver, toPgPlaceholders } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { normalizeErrorPayload, normalizeRunPayload } from '../src/normalize.js';
import { DEFAULT_CORRELATION_ID_PATHS, findCorrelationId, parseCorrelationPaths } from '../src/correlation.js';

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

    it('prunes old rows, whole UTC days only', async () => {
      const dayStart = Math.floor(t0 / 86_400_000) * 86_400_000;
      // a cutoff inside a day keeps that day whole
      expect(await store.prune(t0 + 15)).toBe(0);
      expect((await store.list({ limit: 10, offset: 0 })).total).toBe(3);
      await store.upsert(normalizeRunPayload({ workflow_id: 'w', execution_id: 'yesterday' }, opts, dayStart - 1));
      expect(await store.prune(t0 + 15)).toBe(1);
      expect(await store.getByExecutionId('yesterday')).toBeNull();
      // the error run e1 and the two orphans share t0's day: drop e1 to keep the rows the next tests expect
      await store.prune(dayStart + 86_400_000);
      await store.upsert(normalizeErrorPayload({ trigger: { error: { message: 'x' } }, workflow: { id: 'w' } }, t0 + 20));
      await store.upsert(normalizeErrorPayload({ trigger: { error: { message: 'x' } }, workflow: { id: 'w' } }, t0 + 20));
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
        correlation_id: null,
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
          top_items: [{ item: 'D-412', count: 20, kind: 'message' }],
          peak_per_minute: 1,
          first_seen: t1 + 5_000,
          last_seen: t1 + 19 * MIN + 5_000,
          unidentified_count: 0,
          items_sampled: false,
        });

        const burst = await group('Sync failed for contact <n> (timeout of <duration> exceeded)');
        expect(burst).toMatchObject({ count: 20, distinct_items: 20, peak_per_minute: 20, first_seen: t1 + 30 * MIN, last_seen: t1 + 30 * MIN + 19_000 });
        // the duration "30000ms" is not an item; top 5 are the contacts (ties sorted by name)
        expect(burst.top_items).toEqual(['10001', '10002', '10003', '10004', '10005'].map((item) => ({ item, count: 1, kind: 'message' })));
      });

      it('counts the peak in a rolling 60-second window, not per clock minute', async () => {
        // 20 failures in 20 seconds from 12:00:50: 10 fall in 12:00 and 10 in 12:01 on the clock
        const start = Date.UTC(2026, 11, 1, 12, 0, 50);
        for (let i = 0; i < 20; i++) {
          await fail(`roll_${i}`, `Rolling burst for lead ${500 + i}`, start + i * 1_000);
        }
        // window edges: 59.999 s apart is the same minute, 60 s apart is not
        await fail('edge_1', 'Edge case 1', start + 10 * MIN);
        await fail('edge_2', 'Edge case 1', start + 10 * MIN + 59_999);
        await fail('edge_3', 'Edge case 2', start + 20 * MIN);
        await fail('edge_4', 'Edge case 2', start + 20 * MIN + 60_000);
        const stats = await store.stats({ from: start - MIN, to: start + 30 * MIN });
        const peak = (sig: string) => stats.error_groups.find((g) => g.error_signature === sig)?.peak_per_minute;
        expect(peak('Rolling burst for lead <n>')).toBe(20);
        expect(peak('Edge case <n>')).toBe(2);
        // the two pairs share a signature: only the 59.999 s pair counts as 2
        await fail('edge_5', 'Edge case 9', start + 25 * MIN);
        expect((await store.stats({ from: start + 19 * MIN, to: start + 30 * MIN })).error_groups.find((g) => g.error_signature === 'Edge case <n>')?.peak_per_minute).toBe(1);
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
        expect(g).toMatchObject({ count: 1, distinct_items: 1, top_items: [{ item: 'CUS-0042', count: 1, kind: 'message' }], first_seen: legacyTs, last_seen: legacyTs });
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

    it('groups the same short message by its cause, also when message and cause arrive in different events', async () => {
      const ts = t0 + 40 * 86_400_000;
      const NOT_FOUND = 'The resource you are requesting could not be found';
      // the workflow reports the short message first; the Error Trigger then brings the description
      await store.upsert(normalizeRunPayload({ workflow_id: 'ai', execution_id: 'nf1', status: 'error', error_message: NOT_FOUND, failed_node: 'AI Agent' }, opts, ts));
      expect((await store.getByExecutionId('nf1'))?.error_signature).toBe(NOT_FOUND);
      await store.upsert(
        normalizeErrorPayload({ execution: { id: 'nf1', error: { message: NOT_FOUND, description: 'The model `gpt-5-mini` has been deprecated' }, lastNodeExecuted: 'AI Agent' }, workflow: { id: 'ai' } }, ts)
      );
      expect((await store.getByExecutionId('nf1'))?.error_signature).toBe(`${NOT_FOUND} — The model \`<str>\` has been deprecated`);
      // a later event without the description keeps it, and the signature with it
      await store.upsert(normalizeRunPayload({ workflow_id: 'ai', execution_id: 'nf1', status: 'error', error_message: NOT_FOUND }, opts, ts));
      expect((await store.getByExecutionId('nf1'))?.error_signature).toBe(`${NOT_FOUND} — The model \`<str>\` has been deprecated`);
      const fail = (id: string, error: Record<string, unknown>) =>
        store.upsert(normalizeErrorPayload({ execution: { id, error: { message: NOT_FOUND, ...error }, lastNodeExecuted: 'AI Agent' }, workflow: { id: 'ai' } }, ts));
      await fail('nf2', { description: 'The model `gpt-4o-mini` has been deprecated' });
      await fail('nf3', { httpCode: '404' });
      await fail('nf4', { httpCode: '404' });
      const groups = (await store.stats({ from: ts, to: ts })).error_groups.map((g) => [g.error_signature, g.count]).sort();
      expect(groups).toEqual([
        [`${NOT_FOUND} (code 404)`, 2],
        [`${NOT_FOUND} — The model \`<str>\` has been deprecated`, 2],
      ]);
      expect((await store.getByExecutionId('nf3'))?.error_code).toBe('404');
      expect((await store.list({ q: '404', from: ts, to: ts, limit: 10, offset: 0 })).total).toBe(2);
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
      expect(fresh.signatureMigration).toMatchObject({ from: 1, to: 3, changed: 3, backupTable: 'signature_backup_v1' });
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

      // a version 2 database: signatures from the message only; rows with a cause are split, after a backup
      await driver.query(
        `INSERT INTO executions (execution_id, status, failed_node, error_message, error_description, error_signature, ts, created_at, updated_at)
         VALUES ('sig_4', 'error', 'AI Agent', 'The resource you are requesting could not be found', 'The model \`gpt-5-mini\` has been deprecated',
                 'The resource you are requesting could not be found', ?, ?, ?)`,
        [ts, ts, ts]
      );
      await driver.query("UPDATE sidecar_meta SET value = '2' WHERE key = 'signature_version'");
      const v2 = new SqlStore(driver);
      await v2.init();
      expect(v2.signatureMigration).toMatchObject({ from: 2, to: 3, changed: 1, backupTable: 'signature_backup_v2' });
      expect((await v2.getByExecutionId('sig_4'))?.error_signature).toBe('The resource you are requesting could not be found — The model `<str>` has been deprecated');
      const v2backup = await driver.query<{ error_signature: string }>(
        `SELECT b.error_signature FROM signature_backup_v2 b JOIN executions e ON e.id = b.id WHERE e.execution_id = 'sig_4'`
      );
      expect(v2backup.map((b) => b.error_signature)).toEqual(['The resource you are requesting could not be found']);

      // already on the current version: nothing to do
      const again = new SqlStore(driver);
      await again.init();
      expect(again.signatureMigration).toBeNull();
    });

    describe('correlation ids', () => {
      const t2 = t0 + 20 * 86_400_000;
      const MIN = 60_000;
      const range = (wf: string) => ({ from: t2, to: t2 + 60 * MIN, workflow: [wf] });
      const fail = (wf: string, id: string, extra: Record<string, unknown> = {}, ts = t2) =>
        store.upsert(normalizeErrorPayload({ execution: { id, error: { message: 'Payment gateway timeout' } }, workflow: { id: wf }, ...extra }, ts));
      const onlyGroup = async (wf: string) => {
        const { error_groups } = await store.stats(range(wf));
        expect(error_groups).toHaveLength(1);
        return error_groups[0]!;
      };
      const payload = (execution_id: string, correlation_id: string | null) => ({
        execution_id, workflow_id: null, node_name: 'Webhook', node_type: 'n8n-nodes-base.webhook', method: 'POST', webhook_url: null,
        headers: {}, query: null, params: null, body: { order_id: correlation_id }, binary: null, truncated: false, correlation_id, ts: t2, captured_at: t2,
      });

      it('counts one order failing 5 times as one item', async () => {
        for (let i = 0; i < 5; i++) {
          await fail('wf_one', `one_${i}`, { correlation_id: 'ORD-1' }, t2 + i * MIN);
        }
        const g = await onlyGroup('wf_one');
        expect(g).toMatchObject({ count: 5, distinct_items: 1, top_items: [{ item: 'ORD-1', count: 5, kind: 'correlation' }], unidentified_count: 0 });
      });

      it('counts 5 orders failing once as 5 items', async () => {
        for (let i = 1; i <= 5; i++) {
          await fail('wf_five', `five_${i}`, { correlation_id: `ORD-${i}` }, t2 + i * 1000);
        }
        const g = await onlyGroup('wf_five');
        expect(g).toMatchObject({ count: 5, distinct_items: 5, peak_per_minute: 5 });
        expect(g.top_items.map((t) => [t.item, t.count, t.kind])).toEqual([1, 2, 3, 4, 5].map((i) => [`ORD-${i}`, 1, 'correlation']));
      });

      it('gives a redelivered webhook the same id as the first delivery', async () => {
        await fail('wf_redeliver', 'deliv_1');
        await fail('wf_redeliver', 'deliv_2', {}, t2 + MIN);
        await store.savePayload(payload('deliv_1', 'evt_77'));
        await store.savePayload(payload('deliv_2', 'evt_77'));
        expect((await store.getByExecutionId('deliv_2'))).toMatchObject({ correlation_id: 'evt_77', correlation_source: 'webhook' });
        expect((await store.getPayload('deliv_1'))?.correlation_id).toBe('evt_77');
        expect(await onlyGroup('wf_redeliver')).toMatchObject({ count: 2, distinct_items: 1, top_items: [{ item: 'evt_77', count: 2, kind: 'correlation' }] });
        const runs = await store.list({ correlation_id: 'evt_77', limit: 10, offset: 0 });
        expect(runs.items.map((r) => r.execution_id).sort()).toEqual(['deliv_1', 'deliv_2']);
      });

      it('with the default paths, counts one order delivered 20 times with new header ids as 1 item, and 20 orders as 20', async () => {
        const defaults = parseCorrelationPaths(DEFAULT_CORRELATION_ID_PATHS);
        const deliver = async (wf: string, id: string, n: number, body: Record<string, unknown>) => {
          await fail(wf, id, {}, t2 + n * 1000);
          const headers = { 'x-correlation-id': `delivery-${n}` }; // new per delivery
          const correlation_id = findCorrelationId({ headers, body }, defaults);
          await store.savePayload({ ...payload(id, correlation_id), headers, body });
        };
        for (let n = 0; n < 20; n++) {
          await deliver('wf_same_order', `same_${n}`, n, { order: { id: 'ORD-1001' } });
          await deliver('wf_many_orders', `many_${n}`, n, { order_id: `ORD-${2000 + n}` });
        }
        await deliver('wf_header_only', 'hdr_1', 0, { event: 'ping' });

        expect(await onlyGroup('wf_same_order')).toMatchObject({ count: 20, distinct_items: 1, top_items: [{ item: 'ORD-1001', count: 20, kind: 'correlation' }] });
        expect(await onlyGroup('wf_many_orders')).toMatchObject({ count: 20, distinct_items: 20 });
        expect(await store.getByExecutionId('hdr_1')).toMatchObject({ correlation_id: 'delivery-0', correlation_source: 'webhook' });
      });

      it('lets a retry inherit the id of the run it retries', async () => {
        await fail('wf_retry', 'orig_1');
        await store.savePayload(payload('orig_1', 'ORD-9'));
        const retry = await fail('wf_retry', 'retry_1', { execution: { id: 'retry_1', retryOf: 'orig_1', error: { message: 'Payment gateway timeout' } } }, t2 + MIN);
        expect(retry).toMatchObject({ retry_of: 'orig_1', correlation_id: 'ORD-9', correlation_source: 'retry' });

        // a retry recorded before the original's id is known gets it when the original's request is stored, down the chain
        await fail('wf_retry', 'orig_2');
        await fail('wf_retry', 'retry_2a', { execution: { id: 'retry_2a', retryOf: 'orig_2', error: { message: 'Payment gateway timeout' } } }, t2 + MIN);
        await fail('wf_retry', 'retry_2b', { execution: { id: 'retry_2b', retryOf: 'retry_2a', error: { message: 'Payment gateway timeout' } } }, t2 + 2 * MIN);
        expect((await store.getByExecutionId('retry_2b'))?.correlation_id).toBeNull();
        await store.savePayload(payload('orig_2', 'ORD-10'));
        expect((await store.getByExecutionId('retry_2a'))?.correlation_id).toBe('ORD-10');
        expect((await store.getByExecutionId('retry_2b'))?.correlation_id).toBe('ORD-10');

        // the retry's own webhook request does not replace the inherited id; an id sent on ingest does
        await store.savePayload(payload('retry_1', 'something-else'));
        expect((await store.getByExecutionId('retry_1'))?.correlation_id).toBe('ORD-9');
        await store.upsert(normalizeRunPayload({ workflow_id: 'wf_retry', execution_id: 'retry_1', status: 'error', correlation_id: 'ORD-9b' }, opts, t2 + MIN));
        expect((await store.getByExecutionId('retry_1'))).toMatchObject({ correlation_id: 'ORD-9b', correlation_source: 'ingest' });

        const g = await onlyGroup('wf_retry');
        expect(g).toMatchObject({ count: 5, distinct_items: 3 });
        expect(g.top_items.map((t) => [t.item, t.count])).toEqual([['ORD-10', 3], ['ORD-9', 1], ['ORD-9b', 1]]);
      });

      it('falls back to the id in the error message for runs without a correlation id', async () => {
        await store.upsert(normalizeErrorPayload({ execution: { id: 'mix_1', error: { message: 'Order D-77 failed' } }, workflow: { id: 'wf_mix' } }, t2));
        await store.upsert(normalizeErrorPayload({ execution: { id: 'mix_2', error: { message: 'Order D-78 failed' } }, workflow: { id: 'wf_mix' }, correlation_id: 'ORD-78' }, t2 + 1));
        const g = await onlyGroup('wf_mix');
        expect(g.top_items).toEqual([
          { item: 'D-77', count: 1, kind: 'message' },
          { item: 'ORD-78', count: 1, kind: 'correlation' },
        ]);
        // the message item filter only matches runs counted under the message item
        expect((await store.list({ ...range('wf_mix'), error_item: 'D-77', limit: 10, offset: 0 })).items.map((r) => r.execution_id)).toEqual(['mix_1']);
        expect((await store.list({ ...range('wf_mix'), error_item: 'D-78', limit: 10, offset: 0 })).total).toBe(0);
      });
    });
  });

  describe.skipIf(!d.enabled)(`correlation id fill for existing rows on ${d.name}`, () => {
    it('adds the column to an older database and fills it from stored webhook requests', async () => {
      const driver = d.make();
      for (const t of ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1']) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      // the schema of the previous release: no correlation columns
      await driver.exec(`CREATE TABLE executions (
        id ${d.name === 'postgres' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT'}, execution_id TEXT, workflow_id TEXT, workflow_name TEXT,
        status TEXT NOT NULL, outcome_tag TEXT, failed_node TEXT, error_message TEXT, error_stack TEXT, error_signature TEXT, duration_ms BIGINT,
        token_count BIGINT, mode TEXT, execution_url TEXT, retry_of TEXT, metadata_json TEXT, has_error_event INTEGER NOT NULL DEFAULT 0,
        has_run_event INTEGER NOT NULL DEFAULT 0, started_at BIGINT, finished_at BIGINT, ts BIGINT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`);
      await driver.exec('CREATE UNIQUE INDEX ux_executions_execution_id ON executions (execution_id)');
      await driver.exec(`CREATE TABLE webhook_payloads (execution_id TEXT PRIMARY KEY, workflow_id TEXT, node_name TEXT, node_type TEXT, method TEXT,
        webhook_url TEXT, headers_json TEXT, query_json TEXT, params_json TEXT, body_json TEXT, binary_json TEXT, truncated INTEGER NOT NULL DEFAULT 0,
        ts BIGINT NOT NULL, captured_at BIGINT NOT NULL)`);
      const rows: Array<[string, string | null]> = [['old_1', null], ['old_2', null], ['old_3', null], ['old_retry', 'old_1']];
      for (const [id, retryOf] of rows) {
        await driver.query(
          `INSERT INTO executions (execution_id, workflow_id, status, error_message, error_signature, retry_of, ts, created_at, updated_at)
           VALUES (?, 'w_old', 'error', 'Payment gateway timeout', 'Payment gateway timeout', ?, 1, 1, 1)`,
          [id, retryOf]
        );
      }
      const savePayload = (id: string, headers: unknown, body: unknown) =>
        driver.query(
          `INSERT INTO webhook_payloads (execution_id, headers_json, query_json, params_json, body_json, truncated, ts, captured_at)
           VALUES (?, ?, 'null', 'null', ?, 0, 1, 1)`,
          [id, JSON.stringify(headers), JSON.stringify(body)]
        );
      await savePayload('old_1', { 'X-Correlation-Id': 'corr-1' }, { order_id: 'ORD-1' }); // the header path comes first
      await savePayload('old_2', {}, { order_id: 'ORD-1', token: '[REDACTED]' }); // redelivery of the same order
      await savePayload('old_3', {}, { token: '[REDACTED]' }); // only a secret field: no id

      const store = new SqlStore(driver, { correlationPaths: [['headers', 'x-correlation-id'], ['body', 'token'], ['body', 'order_id']] });
      await store.init();
      expect(store.correlationMigration).toMatchObject({ scanned: 3, filled: 3, pathsChanged: false });
      const byId = async (id: string) => (await store.getByExecutionId(id))!;
      expect(await byId('old_1')).toMatchObject({ correlation_id: 'corr-1', correlation_source: 'webhook', error_message: 'Payment gateway timeout' });
      expect(await byId('old_2')).toMatchObject({ correlation_id: 'ORD-1', correlation_source: 'webhook' });
      expect(await byId('old_3')).toMatchObject({ correlation_id: null });
      expect(await byId('old_retry')).toMatchObject({ correlation_id: 'corr-1', correlation_source: 'retry' });
      expect((await store.getPayload('old_1'))?.correlation_id).toBe('corr-1');
      expect((await store.list({ limit: 10, offset: 0 })).total).toBe(4); // nothing lost

      // same paths: nothing to do; changed paths: ids read from requests are recalculated
      const again = new SqlStore(driver, { correlationPaths: [['headers', 'x-correlation-id'], ['body', 'token'], ['body', 'order_id']] });
      await again.init();
      expect(again.correlationMigration).toBeNull();
      const changed = new SqlStore(driver, { correlationPaths: [['body', 'order_id']] });
      await changed.init();
      expect(changed.correlationMigration).toMatchObject({ pathsChanged: true });
      expect(await byId('old_1')).toMatchObject({ correlation_id: 'ORD-1' });
      expect(await byId('old_retry')).toMatchObject({ correlation_id: 'ORD-1', correlation_source: 'retry' });
      await driver.close();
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
      expect(backupFile).toMatch(/telemetry\.db\.bak-before-signatures-v3-\d{8}T\d{6}$/);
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
