import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createStore, postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { Enricher } from '../src/enricher.js';
import { findEmptyResults, isEmptyValue, parseResultWorkflows, type ResultWorkflow } from '../src/emptyResult.js';
import { MissedRunPoller } from '../src/missedRuns.js';
import { createN8nClient, UpstreamError, type N8nClient } from '../src/n8n.js';
import { normalizeErrorPayload, normalizeRunPayload } from '../src/normalize.js';
import { WorkflowCatalog, classifyWorkflow } from '../src/workflows.js';

type Obj = Record<string, unknown>;
const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1'];

// The real templates: the telemetry sub-workflow and the Global Error Workflow.
const template = (f: string) => JSON.parse(readFileSync(new URL(`../../n8n-templates/${f}`, import.meta.url), 'utf8')) as Obj;
const telemetryWorkflow = { ...template('log-run-telemetry.json'), id: 'tel1' };
const errorWorkflow = { ...template('global-error-workflow.json'), id: 'err1' };

const AGENT = '@n8n/n8n-nodes-langchain.agent';
const MODEL = '@n8n/n8n-nodes-langchain.lmChatOpenAi';
const SET = 'n8n-nodes-base.set';
const callTelemetry = { workflowId: { __rl: true, value: 'tel1', mode: 'list', cachedResultName: 'Log Run Telemetry (sub-workflow)' } };

/** A workflow from [name, type, parameters?] nodes and `from -> [to...]` main connections (one output). */
function workflow(id: string, name: string, nodes: Array<[string, string, Obj?]>, connections: Record<string, string[]>): Obj {
  return {
    id,
    name,
    nodes: nodes.map(([n, type, parameters]) => ({ name: n, type, parameters: parameters ?? {} })),
    connections: Object.fromEntries(Object.entries(connections).map(([from, tos]) => [from, { main: [tos.map((node) => ({ node, type: 'main', index: 0 }))] }])),
  };
}

/** runData from node -> output items of its single run, in execution order. `null` for a run with an ai_* output only. */
function execution(id: string, wf: Obj, outputs: Record<string, unknown[] | null>, status = 'success'): Obj {
  const runData: Obj = {};
  Object.entries(outputs).forEach(([node, items], i) => {
    runData[node] = [
      {
        startTime: 1000 + i,
        executionIndex: i,
        data: items === null ? { ai_languageModel: [[{ json: { response: { generations: [[{ text: '' }]] } } }]] } : { main: [items] },
      },
    ];
  });
  return {
    id,
    workflowId: wf.id,
    status,
    mode: 'webhook',
    finished: status === 'success',
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    stoppedAt: new Date(Date.now() - 58_000).toISOString(),
    data: { resultData: { runData } },
    workflowData: wf,
  };
}

const j = (json: unknown) => ({ json });
const orders = workflow(
  'wf_orders',
  'Orders',
  [['Webhook', 'n8n-nodes-base.webhook'], ['AI Agent', AGENT], ['OpenAI Model', MODEL], ['Format Reply', SET], ['Log Telemetry', 'n8n-nodes-base.executeWorkflow', callTelemetry]],
  { Webhook: ['AI Agent'], 'AI Agent': ['Format Reply'], 'Format Reply': ['Log Telemetry'] }
);

/** In-memory n8n API. */
function fakeN8n(opts: { executions?: Obj[]; workflows?: Obj[] } = {}) {
  const executions = new Map((opts.executions ?? []).map((e) => [String(e.id), e]));
  const workflows = new Map([telemetryWorkflow, errorWorkflow, orders, ...(opts.workflows ?? [])].map((w) => [String(w.id), w]));
  const calls: string[] = [];
  const meta = (e: Obj) => {
    const { data: _data, workflowData: _wf, ...rest } = e;
    return rest;
  };
  const client: N8nClient = {
    configured: true,
    async getExecution(id) {
      calls.push(`full:${id}`);
      const e = executions.get(id);
      if (!e) {
        throw new UpstreamError('not found', 404, 404);
      }
      return e;
    },
    async getExecutionMeta(id) {
      calls.push(`meta:${id}`);
      const e = executions.get(id);
      if (!e) {
        throw new UpstreamError('not found', 404, 404);
      }
      return meta(e);
    },
    async getWorkflow(id) {
      calls.push(`workflow:${id}`);
      return workflows.get(id) ?? null;
    },
    async listExecutions() {
      calls.push('list');
      const data = [...executions.values()].sort((a, b) => Number(b.id) - Number(a.id)).map(meta);
      return { data, nextCursor: null };
    },
    async listWorkflows() {
      return { data: [...workflows.values()], nextCursor: null };
    },
  };
  return { client, calls, executions };
}

const telemetryOf = async (wf: Obj) => new WorkflowCatalog(fakeN8n().client).telemetryNodesOf(wf);

describe('what counts as empty', () => {
  it('treats no items, {}, [], null and blank text as empty, and 0 and false as values', () => {
    for (const v of [null, undefined, '', '   ', [], {}, { a: null }, [''], { a: { b: ' ' } }]) {
      expect(isEmptyValue(v)).toBe(true);
    }
    for (const v of [0, false, '0', [0], { count: 0 }, { ok: false }, 'hi']) {
      expect(isEmptyValue(v)).toBe(false);
    }
  });

  it('parses EMPTY_RESULT_WORKFLOWS', () => {
    expect(parseResultWorkflows(' Orders = Format Reply , wf_2,, ')).toEqual([
      { workflow: 'Orders', node: 'Format Reply' },
      { workflow: 'wf_2', node: null },
    ]);
    expect(parseResultWorkflows(undefined)).toEqual([]);
  });

  it('recognises the telemetry and error workflow templates', () => {
    expect(classifyWorkflow(telemetryWorkflow)).toMatchObject({ telemetry: true, errorWorkflow: false });
    expect(classifyWorkflow(errorWorkflow)).toMatchObject({ errorWorkflow: true });
    expect(classifyWorkflow(orders)).toMatchObject({ telemetry: false, errorWorkflow: false });
    expect(classifyWorkflow(orders, ['Orders'])).toMatchObject({ telemetry: true });
    // a normal workflow that is also its own error workflow: its webhook runs are production runs
    const both = workflow('wf_both', 'Both', [['Webhook', 'n8n-nodes-base.webhook'], ['Error Trigger', 'n8n-nodes-base.errorTrigger']], {});
    expect(classifyWorkflow(both)).toMatchObject({ errorWorkflow: false, telemetry: false });
  });
});

describe('empty AI steps (every workflow)', () => {
  const check = async (outputs: Record<string, unknown[] | null>) =>
    findEmptyResults(execution('1', orders, outputs), orders, { telemetry: await telemetryOf(orders) });

  it('flags a blank AI answer', async () => {
    expect(await check({ Webhook: [j({ body: {} })], 'OpenAI Model': null, 'AI Agent': [j({ output: '  ' })], 'Format Reply': [j({ reply: 'x' })] })).toEqual([
      { node: 'AI Agent', check: 'ai', reason: 'blank answer' },
    ]);
    // OpenAI message, Anthropic content parts, a chain's text: the answer field is what is checked
    for (const json of [{ message: { role: 'assistant', content: '' } }, { content: [{ type: 'text', text: '' }] }, { text: null }]) {
      expect(await check({ Webhook: [j({})], 'AI Agent': [j(json)] })).toEqual([{ node: 'AI Agent', check: 'ai', reason: 'blank answer' }]);
    }
  });

  it('flags an AI step that returned zero items', async () => {
    expect(await check({ Webhook: [j({})], 'AI Agent': [] })).toEqual([{ node: 'AI Agent', check: 'ai', reason: 'no items' }]);
  });

  it('accepts a valid 0, false, a structured answer and a tool call', async () => {
    for (const json of [{ output: 0 }, { output: false }, { output: { total: 0 } }, { content: [{ type: 'tool_use', name: 'lookup' }] }]) {
      expect(await check({ Webhook: [j({})], 'AI Agent': [j(json)], 'Format Reply': [j({ reply: 'x' })] })).toEqual([]);
    }
  });

  it('does not check model sub-nodes or steps that failed', async () => {
    // the model's blank generation (a tool call) is not the answer; the agent answered
    expect(await check({ Webhook: [j({})], 'OpenAI Model': null, 'AI Agent': [j({ output: 'Shipped' })] })).toEqual([]);
    const e = execution('1', orders, { Webhook: [j({})], 'AI Agent': [] });
    ((e.data as Obj).resultData as { runData: Obj }).runData['AI Agent'] = [{ startTime: 1, error: { message: 'x' }, data: { main: [[]] } }];
    expect(findEmptyResults(e, orders, { telemetry: new Set() })).toEqual([]);
  });
});

describe('empty final result (listed workflows)', () => {
  it('is only checked for listed workflows', async () => {
    const e = execution('1', orders, { Webhook: [j({})], 'AI Agent': [j({ output: 'ok' })], 'Format Reply': [j({ reply: '' })], 'Log Telemetry': [j({ ok: true })] });
    const telemetry = await telemetryOf(orders);
    expect(findEmptyResults(e, orders, { telemetry })).toEqual([]);
    expect(findEmptyResults(e, orders, { telemetry, resultNode: null })).toEqual([{ node: 'Format Reply', check: 'result', reason: 'empty output' }]);
    expect(findEmptyResults(e, orders, { telemetry, resultNode: 'Format Reply' })).toEqual([{ node: 'Format Reply', check: 'result', reason: 'empty output' }]);
  });

  it('flags a result node that output zero items, or did not run', async () => {
    const telemetry = await telemetryOf(orders);
    // a step with no items stops the run there: it is the last node
    const stopped = execution('1', orders, { Webhook: [j({})], 'AI Agent': [] });
    expect(findEmptyResults(stopped, orders, { telemetry, resultNode: null })).toContainEqual({ node: 'AI Agent', check: 'result', reason: 'no items' });
    expect(findEmptyResults(stopped, orders, { telemetry, resultNode: 'Format Reply' })).toContainEqual({ node: 'Format Reply', check: 'result', reason: 'did not run' });
    // a configured node that is not in the workflow (renamed) is not a finding
    expect(findEmptyResults(stopped, orders, { telemetry, resultNode: 'Old Name' }).filter((f) => f.check === 'result')).toEqual([]);
  });

  it('accepts a valid 0 and a binary file as a result', async () => {
    const telemetry = await telemetryOf(orders);
    const zero = execution('1', orders, { Webhook: [j({})], 'AI Agent': [j({ output: 'x' })], 'Format Reply': [j({ count: 0, sent: false })] });
    expect(findEmptyResults(zero, orders, { telemetry, resultNode: null })).toEqual([]);
    const file = execution('1', orders, { Webhook: [j({})], 'AI Agent': [j({ output: 'x' })], 'Format Reply': [{ json: {}, binary: { data: { fileName: 'a.pdf' } } }] });
    expect(findEmptyResults(file, orders, { telemetry, resultNode: null })).toEqual([]);
  });

  it('ignores the telemetry node when finding the last node, on the main path or a branch of its own', async () => {
    // Format Reply -> Log Telemetry: the telemetry call ran last and returned nothing, the result is Format Reply
    const telemetry = await telemetryOf(orders);
    expect([...telemetry]).toEqual(['Log Telemetry']);
    const ok = execution('1', orders, { Webhook: [j({})], 'AI Agent': [j({ output: 'x' })], 'Format Reply': [j({ reply: 'Shipped' })], 'Log Telemetry': [] });
    expect(findEmptyResults(ok, orders, { telemetry, resultNode: null })).toEqual([]);
    const blank = execution('1', orders, { Webhook: [j({})], 'AI Agent': [j({ output: 'x' })], 'Format Reply': [j({ reply: '' })], 'Log Telemetry': [j({ ok: true })] });
    expect(findEmptyResults(blank, orders, { telemetry, resultNode: null })).toEqual([{ node: 'Format Reply', check: 'result', reason: 'empty output' }]);

    // the telemetry branch first: Webhook -> [Report (POST /ingest/run), Process -> Respond]
    const branched = workflow(
      'wf_b',
      'Branched',
      [['Webhook', 'n8n-nodes-base.webhook'], ['Report', 'n8n-nodes-base.httpRequest', { method: 'POST', url: 'http://sidecar:4000/ingest/run' }], ['Process', SET], ['Respond', 'n8n-nodes-base.respondToWebhook']],
      { Webhook: ['Report', 'Process'], Process: ['Respond'] }
    );
    const bt = await telemetryOf(branched);
    expect([...bt]).toEqual(['Report']);
    const run = (respond: unknown[]) => execution('2', branched, { Webhook: [j({})], Report: [], Process: [j({ a: 1 })], Respond: respond });
    expect(findEmptyResults(run([j({ a: 1 })]), branched, { telemetry: bt, resultNode: null })).toEqual([]);
    expect(findEmptyResults(run([j({})]), branched, { telemetry: bt, resultNode: null })).toEqual([{ node: 'Respond', check: 'result', reason: 'empty output' }]);
    // without the telemetry rule the empty Report call would be the result
    expect(findEmptyResults(run([j({ a: 1 })]), branched, { telemetry: new Set(), resultNode: 'Report' })).toEqual([{ node: 'Report', check: 'result', reason: 'no items' }]);
  });
});

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`empty result tags on ${d.name}`, () => {
    let store: SqlStore;
    const opts = { highTokenThreshold: 100 };
    const t0 = 1_766_224_800_000;
    const blank = [{ node: 'AI Agent', check: 'ai' as const, reason: 'blank answer' as const }];
    const run = (id: string, extra: Obj = {}) => store.upsert(normalizeRunPayload({ workflow_id: 'w', execution_id: id, ...extra }, opts, t0));

    beforeAll(async () => {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      store = new SqlStore(driver);
      await store.init();
    });
    afterAll(async () => store?.close());

    it('tags a run with a derived tag empty_result and keeps it against later derived tags', async () => {
      expect(await run('d1')).toMatchObject({ outcome_tag: 'ok', outcome_tag_source: 'derived', empty_result: null });
      expect(await store.saveEmptyResult('d1', blank)).toMatchObject({ outcome_tag: 'empty_result', outcome_tag_source: 'derived', empty_result: blank });
      // the telemetry call arriving late (derived ok) does not undo it
      expect(await run('d1')).toMatchObject({ outcome_tag: 'empty_result', outcome_tag_source: 'derived', empty_result: blank });
      // a tag the workflow sends replaces a derived one
      expect(await run('d1', { outcome_tag: 'fallback_triggered' })).toMatchObject({ outcome_tag: 'fallback_triggered', outcome_tag_source: 'workflow', empty_result: blank });
    });

    it('keeps a tag sent by the workflow but still records the empty step', async () => {
      expect(await run('w1', { outcome_tag: 'refund_issued' })).toMatchObject({ outcome_tag: 'refund_issued', outcome_tag_source: 'workflow' });
      expect(await store.saveEmptyResult('w1', blank)).toMatchObject({ outcome_tag: 'refund_issued', outcome_tag_source: 'workflow', empty_result: blank });
      expect(await run('w1')).toMatchObject({ outcome_tag: 'refund_issued', outcome_tag_source: 'workflow' }); // a derived ok does not replace it either
    });

    it('records a clean check, and lets a failure replace empty_result', async () => {
      await run('c1');
      expect(await store.saveEmptyResult('c1', [])).toMatchObject({ outcome_tag: 'ok', empty_result: [] });
      // a run known only from n8n (no tag yet) is ok once checked
      await store.upsert({
        ...normalizeRunPayload({ workflow_id: 'w', execution_id: 'n1' }, opts, t0),
        source: 'enrich',
        outcome_tag: null,
        outcome_tag_source: null,
      });
      expect(await store.getByExecutionId('n1')).toMatchObject({ outcome_tag: null });
      expect(await store.saveEmptyResult('n1', [])).toMatchObject({ outcome_tag: 'ok', outcome_tag_source: 'derived' });
      await run('f1');
      await store.saveEmptyResult('f1', blank);
      const failed = await store.upsert(normalizeErrorPayload({ execution: { id: 'f1', error: { message: 'boom' } }, workflow: { id: 'w' } }, t0));
      expect(failed).toMatchObject({ status: 'error', outcome_tag: 'error', outcome_tag_source: 'derived' });
    });

    it('counts and filters runs with an empty result', async () => {
      const ids = async (f: Obj = {}) => (await store.list({ limit: 50, offset: 0, ...f })).items.map((r) => r.execution_id).sort();
      // d1 (now tagged by the workflow, empty step kept) and w1 (sent tag, empty step); not f1, which failed, nor c1
      expect(await ids({ empty_result: true })).toEqual(['d1', 'w1']);
      await store.upsert(normalizeRunPayload({ workflow_id: 'w', execution_id: 's1', outcome_tag: 'empty_result' }, opts, t0)); // sent by the workflow
      expect(await ids({ empty_result: true })).toEqual(['d1', 's1', 'w1']);
      expect((await store.stats({})).empty_result_count).toBe(3);
      expect(await ids({ empty_result: true, outcome_tag: ['empty_result'] })).toEqual(['s1']);
    });
  });

  describe.skipIf(!d.enabled)(`tag sources for existing rows on ${d.name}`, () => {
    it('adds the columns to an older database and marks the tags the sidecar sets as derived', async () => {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      // the schema of the previous release: no tag source or empty result columns
      await driver.exec(`CREATE TABLE executions (
        id ${d.name === 'postgres' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT'}, execution_id TEXT, workflow_id TEXT, workflow_name TEXT,
        status TEXT NOT NULL, outcome_tag TEXT, failed_node TEXT, error_message TEXT, error_stack TEXT, error_signature TEXT, duration_ms BIGINT,
        token_count BIGINT, mode TEXT, execution_url TEXT, retry_of TEXT, correlation_id TEXT, correlation_source TEXT, metadata_json TEXT,
        has_error_event INTEGER NOT NULL DEFAULT 0, has_run_event INTEGER NOT NULL DEFAULT 0, started_at BIGINT, finished_at BIGINT,
        ts BIGINT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`);
      await driver.exec('CREATE UNIQUE INDEX ux_executions_execution_id ON executions (execution_id)');
      for (const [id, tag] of [['old_ok', 'ok'], ['old_custom', 'fallback_triggered'], ['old_none', null]] as const) {
        await driver.query(
          `INSERT INTO executions (execution_id, workflow_id, status, outcome_tag, duration_ms, ts, created_at, updated_at) VALUES (?, 'w', 'success', ?, 42, 1, 1, 1)`,
          [id, tag]
        );
      }
      const store = new SqlStore(driver);
      await store.init();
      const byId = async (id: string) => (await store.getByExecutionId(id))!;
      expect(await byId('old_ok')).toMatchObject({ outcome_tag: 'ok', outcome_tag_source: 'derived', empty_result: null, duration_ms: 42 });
      expect(await byId('old_custom')).toMatchObject({ outcome_tag: 'fallback_triggered', outcome_tag_source: 'workflow' });
      expect(await byId('old_none')).toMatchObject({ outcome_tag: null, outcome_tag_source: null });
      // existing rows can be checked like new ones
      expect(await store.saveEmptyResult('old_ok', [{ node: 'X', check: 'result', reason: 'no items' }])).toMatchObject({ outcome_tag: 'empty_result' });
      expect(await store.saveEmptyResult('old_custom', [{ node: 'X', check: 'result', reason: 'no items' }])).toMatchObject({ outcome_tag: 'fallback_triggered' });
      await store.init(); // runs once
      expect(await byId('old_ok')).toMatchObject({ outcome_tag: 'empty_result', outcome_tag_source: 'derived' });
      await store.close();
    });
  });

  describe.skipIf(!d.enabled)(`runs that never reported on ${d.name}`, () => {
    let store: SqlStore;
    beforeAll(async () => {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      store = new SqlStore(driver);
      await store.init();
    });
    afterAll(async () => store?.close());

    const poller = (n8n: N8nClient, resultWorkflows: ResultWorkflow[] = [{ workflow: 'Orders', node: null }]) => {
      const catalog = new WorkflowCatalog(n8n);
      const enricher = new Enricher(store, n8n, { delayMs: 0, maxAttempts: 1, captureWebhookData: true, emptyResultCheck: true, resultWorkflows, catalog });
      return new MissedRunPoller(store, n8n, catalog, enricher, { intervalMs: 300_000, lookbackMs: 86_400_000 });
    };

    it('imports finished production runs the sidecar has not seen, checks them, and skips the rest', async () => {
      const reported = execution('300', orders, { Webhook: [j({})], 'AI Agent': [j({ output: 'x' })], 'Format Reply': [j({ reply: 'ok' })] });
      const executions = [
        reported,
        execution('301', orders, { Webhook: [j({})], 'AI Agent': [j({ output: '' })], 'Format Reply': [j({ reply: 'x' })] }), // never reported, blank AI answer
        execution('302', orders, { Webhook: [j({})], 'AI Agent': [j({ output: 'x' })], 'Format Reply': [j({ reply: 'Shipped' })] }), // never reported, fine
        { ...execution('303', orders, { Webhook: [j({})] }), mode: 'manual' }, // editor test run
        { ...execution('304', telemetryWorkflow, {}), mode: 'integrated' }, // the telemetry sub-workflow itself
        { ...execution('305', errorWorkflow, {}), mode: 'error' }, // the error workflow
        { ...execution('306', orders, { Webhook: [j({})] }, 'running'), stoppedAt: null, finished: false }, // still going
        { ...execution('307', orders, { Webhook: [j({})] }, 'error'), data: { resultData: { lastNodeExecuted: 'AI Agent', error: { message: 'The resource you are requesting could not be found', description: 'The model `gpt-5-mini` has been deprecated' }, runData: {} } } },
      ];
      const n8n = fakeN8n({ executions });
      await store.upsert(normalizeRunPayload({ workflow_id: 'wf_orders', workflow_name: 'Orders', execution_id: '300', outcome_tag: 'vip' }, { highTokenThreshold: 1e9 }));
      const p = poller(n8n.client);

      const r = await p.pollOnce();
      expect(r).toMatchObject({ scanned: 8, imported: 3, known: 1, skippedManual: 1, skippedTelemetry: 2, unfinished: 1 });
      const byId = async (id: string) => store.getByExecutionId(id);
      expect(await byId('301')).toMatchObject({
        workflow_name: 'Orders',
        status: 'success',
        outcome_tag: 'empty_result',
        outcome_tag_source: 'derived',
        has_run_event: false,
        empty_result: [{ node: 'AI Agent', check: 'ai', reason: 'blank answer' }],
      });
      // a healthy run found by the poll is tagged ok
      expect(await byId('302')).toMatchObject({ status: 'success', outcome_tag: 'ok', outcome_tag_source: 'derived', empty_result: [] });
      // a failed one keeps n8n's detailed explanation next to the short message
      expect(await byId('307')).toMatchObject({
        status: 'error',
        outcome_tag: 'error',
        error_message: 'The resource you are requesting could not be found',
        error_description: 'The model `gpt-5-mini` has been deprecated',
        failed_node: 'AI Agent',
      });
      expect((await store.list({ limit: 5, offset: 0, q: 'deprecated' })).items.map((r) => r.execution_id)).toEqual(['307']);
      for (const id of ['303', '304', '305', '306']) {
        expect(await byId(id)).toBeNull();
      }
      expect(await byId('300')).toMatchObject({ outcome_tag: 'vip', empty_result: null }); // reported runs are left to enrichment
      expect(n8n.calls).not.toContain('full:300');

      // the next poll imports nothing twice; the running one is picked up once it has finished
      n8n.executions.set('306', execution('306', orders, { Webhook: [j({})], 'AI Agent': [j({ output: 'x' })], 'Format Reply': [] }));
      const again = await p.pollOnce(Date.now() + 1000);
      expect(again).toMatchObject({ imported: 1, known: 4 });
      expect(await byId('306')).toMatchObject({ outcome_tag: 'empty_result', empty_result: [{ node: 'Format Reply', check: 'result', reason: 'no items' }] });
      expect((await p.pollOnce(Date.now() + 2000)).imported).toBe(0);
      expect((await store.list({ limit: 50, offset: 0 })).total).toBe(5);
      expect(n8n.calls.filter((c) => c === 'full:301')).toHaveLength(1);
    });

    it('does not import a run that reports while the poll is running', async () => {
      const n8n = fakeN8n({ executions: [execution('400', orders, { Webhook: [j({})], 'AI Agent': [j({ output: 'x' })] })] });
      const listExecutions = n8n.client.listExecutions.bind(n8n.client);
      n8n.client.listExecutions = async (o) => {
        const page = await listExecutions(o);
        // the workflow's telemetry call lands between the list and the import
        await store.upsert(normalizeRunPayload({ workflow_id: 'wf_orders', execution_id: '400', outcome_tag: 'done' }, { highTokenThreshold: 1e9 }));
        return page;
      };
      expect(await poller(n8n.client).pollOnce()).toMatchObject({ imported: 0, known: 1 });
      expect(await store.getByExecutionId('400')).toMatchObject({ outcome_tag: 'done', has_run_event: true });
    });

    it('keeps paging past an empty page that still has a nextCursor (n8n 3.x)', async () => {
      const n8n = fakeN8n({ executions: [execution('450', orders, { Webhook: [j({})], 'AI Agent': [j({ output: 'x' })], 'Format Reply': [j({ reply: 'ok' })] })] });
      const listExecutions = n8n.client.listExecutions.bind(n8n.client);
      n8n.client.listExecutions = async (o) => (o.cursor === 'after-empty' ? listExecutions(o) : { data: [], nextCursor: 'after-empty' });
      expect(await poller(n8n.client).pollOnce()).toMatchObject({ scanned: 1, imported: 1 });
      expect(await store.getByExecutionId('450')).toMatchObject({ workflow_name: 'Orders', status: 'success' });

      // a cursor that only ever leads to empty pages ends the poll
      let pages = 0;
      n8n.client.listExecutions = async () => ({ data: [], nextCursor: `c${++pages}` });
      expect(await poller(n8n.client).pollOnce()).toMatchObject({ scanned: 0, imported: 0 });
      expect(pages).toBe(20);
    });

    it('does not call a run empty when n8n leaves out its data for being too large (n8n 3.x)', async () => {
      const big = { ...execution('460', orders, {}), data: undefined, dataTooLargeToDisplay: true };
      const n8n = fakeN8n({ executions: [big] });
      expect(await poller(n8n.client, [{ workflow: 'Orders', node: 'Format Reply' }]).pollOnce()).toMatchObject({ imported: 1 });
      const row = await store.getByExecutionId('460');
      expect(row).toMatchObject({ status: 'success', empty_result: null });
      expect(row?.outcome_tag).not.toBe('empty_result');
      expect(row?.data_read_at).not.toBeNull(); // not fetched again
    });
  });
}

describe('empty result check during enrichment (API)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('tags a reported run whose AI step answered nothing, and the panel can count and filter it', async () => {
    const full = execution('501', orders, { Webhook: [j({ body: {} })], 'AI Agent': [j({ output: '' })], 'Format Reply': [j({ reply: 'Sorry' })], 'Log Telemetry': [] });
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/executions/502')) {
        return new Response('{}', { status: 404 });
      }
      const body = url.includes('/workflows/tel1') ? telemetryWorkflow : url.includes('includeData=true') ? full : { ...full, data: undefined, workflowData: undefined };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const config: Config = {
      ...loadConfig({ EMPTY_RESULT_WORKFLOWS: 'Orders' }),
      sqlitePath: ':memory:',
      n8nBaseUrl: 'http://n8n:5678',
      n8nApiKey: 'k',
      enrichDelayMs: 5,
    };
    const store = await createStore(config);
    app = await buildApp({ config, store, n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: fetchMock }), logger: false });
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'wf_orders', workflow_name: 'Orders', execution_id: '501', duration_ms: 5, started_at: Date.now() } });
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'wf_orders', workflow_name: 'Orders', execution_id: '502', status: 'error', error_message: 'x' } });

    const end = Date.now() + 3000;
    while ((await store.getByExecutionId('501'))?.empty_result === null && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const res = (await app.inject('/api/executions?empty_result=true')).json();
    expect(res.total).toBe(1);
    expect(res.items[0]).toMatchObject({
      execution_id: '501',
      outcome_tag: 'empty_result',
      outcome_tag_source: 'derived',
      // the AI step was blank; the final result (Format Reply, not the telemetry call after it) was not
      empty_result: [{ node: 'AI Agent', check: 'ai', reason: 'blank answer' }],
    });
    expect((await app.inject('/api/stats')).json()).toMatchObject({ total: 2, empty_result_count: 1 });
    expect((await app.inject('/api/executions?empty_result=nope')).statusCode).toBe(400);
  });
});
