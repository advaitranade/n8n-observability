import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { Enricher } from '../src/enricher.js';
import { UpstreamError, type N8nClient } from '../src/n8n.js';
import { normalizeRunPayload } from '../src/normalize.js';

type Obj = Record<string, unknown>;
const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1'];
const opts = { highTokenThreshold: 100_000 };
const t0 = 1_766_224_800_000;

const workflow = {
  id: 'wf_tok',
  name: 'Tokens',
  nodes: [
    { name: 'Webhook', type: 'n8n-nodes-base.webhook' },
    { name: 'AI step', type: '@n8n/n8n-nodes-langchain.chainLlm' },
    { name: 'OpenAI model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi' },
  ],
  connections: {
    Webhook: { main: [[{ node: 'AI step', type: 'main', index: 0 }]] },
    'OpenAI model': { ai_languageModel: [[{ node: 'AI step', type: 'ai_languageModel', index: 0 }]] },
  },
};

/** A finished AI run shaped like n8n's, with the model node's usage reported or estimated. */
function aiExecution(id: string, usage: { reported?: Obj; estimate?: Obj }): Obj {
  const reported = usage.reported !== undefined;
  const t = (usage.reported ?? usage.estimate)!;
  return {
    id,
    workflowId: workflow.id,
    status: 'success',
    mode: 'webhook',
    finished: true,
    startedAt: new Date(t0 - 2000).toISOString(),
    stoppedAt: new Date(t0).toISOString(),
    workflowData: workflow,
    data: {
      resultData: {
        runData: {
          Webhook: [{ startTime: 1, executionIndex: 0, source: [], data: { main: [[{ json: { body: {} } }]] } }],
          'AI step': [
            {
              startTime: 2,
              executionIndex: 1,
              source: [{ previousNode: 'Webhook' }],
              metadata: { tracing: { 'llm.tokens.in': t.promptTokens, 'llm.tokens.out': t.completionTokens, 'llm.tokens.total': t.totalTokens, 'llm.tokens.estimated': !reported } },
              data: { main: [[{ json: { text: 'hi' } }]] },
            },
          ],
          'OpenAI model': [
            {
              startTime: 3,
              executionIndex: 2,
              source: [],
              metadata: { tracing: { 'n8n.llm.usage_reported': reported } },
              data: { ai_languageModel: [[{ json: { response: { generations: [[{ text: 'hi' }]] }, [reported ? 'tokenUsage' : 'tokenUsageEstimate']: t } }]] },
            },
          ],
        },
      },
    },
  };
}

/** An AI step whose model node ran once per call; a call with `error` failed (no usage), and so did the run. */
function callsExecution(id: string, calls: Array<{ reported?: Obj; estimate?: Obj; error?: string }>): Obj {
  const failed = calls.some((c) => c.error);
  const sum = (k: string) => calls.reduce((a, c) => a + Number((c.reported ?? c.estimate ?? {})[k] ?? 0), 0);
  const base = aiExecution(id, { estimate: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
  const runData = (base.data as { resultData: { runData: Record<string, Obj[]> } }).resultData.runData;
  runData['AI step']![0]!.metadata = {
    tracing: { 'llm.tokens.in': sum('promptTokens'), 'llm.tokens.out': sum('completionTokens'), 'llm.tokens.total': sum('totalTokens'), 'llm.tokens.estimated': calls.some((c) => c.estimate) },
  };
  if (failed) {
    runData['AI step']![0]!.executionStatus = 'error';
    runData['AI step']![0]!.error = { message: 'The resource you are requesting could not be found' };
    delete runData['AI step']![0]!.data;
  }
  runData['OpenAI model'] = calls.map((c, i) => ({
    startTime: 3 + i,
    executionIndex: 2 + i,
    source: [],
    executionStatus: c.error ? 'error' : 'success',
    metadata: { tracing: { 'n8n.llm.usage_reported': c.reported !== undefined } },
    ...(c.error
      ? { error: { message: c.error } }
      : { data: { ai_languageModel: [[{ json: { response: { generations: [[{ text: 'hi' }]] }, ...(c.reported ? { tokenUsage: c.reported } : { tokenUsageEstimate: c.estimate }) } }]] } }),
  }));
  return { ...base, status: failed ? 'error' : 'success', finished: !failed };
}

/** A run without any AI step. */
function plainExecution(id: string): Obj {
  return {
    id,
    workflowId: 'wf_plain',
    status: 'success',
    mode: 'webhook',
    finished: true,
    startedAt: new Date(t0 - 2000).toISOString(),
    stoppedAt: new Date(t0).toISOString(),
    workflowData: { id: 'wf_plain', name: 'Plain', nodes: [{ name: 'Webhook', type: 'n8n-nodes-base.webhook' }, { name: 'Set', type: 'n8n-nodes-base.set' }], connections: { Webhook: { main: [[{ node: 'Set', type: 'main', index: 0 }]] } } },
    data: { resultData: { runData: { Webhook: [{ startTime: 1, source: [], data: { main: [[{ json: {} }]] } }], Set: [{ startTime: 2, source: [{ previousNode: 'Webhook' }], data: { main: [[{ json: { max_tokens: 2000, total_tokens: 5 } }]] } }] } } },
  };
}

function fakeN8n(executions: Obj[]) {
  const byId = new Map(executions.map((e) => [String(e.id), e]));
  const calls: string[] = [];
  const get = (id: string) => {
    const e = byId.get(id);
    if (!e) {
      throw new UpstreamError('not found', 404, 404);
    }
    return e;
  };
  const client: N8nClient = {
    configured: true,
    async getExecution(id) {
      calls.push(`full:${id}`);
      return get(id);
    },
    async getExecutionMeta(id) {
      calls.push(`meta:${id}`);
      const { data: _d, workflowData: _w, ...rest } = get(id);
      return rest;
    },
    async getWorkflow() {
      return workflow;
    },
    async listExecutions() {
      return { data: [], nextCursor: null };
    },
    async listWorkflows() {
      return { data: [workflow], nextCursor: null };
    },
  };
  return { client, calls };
}

async function freshStore(d: { make: () => Driver }): Promise<SqlStore> {
  const driver = d.make();
  for (const t of TABLES) {
    await driver.exec(`DROP TABLE IF EXISTS ${t}`);
  }
  const store = new SqlStore(driver);
  await store.init();
  return store;
}

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`estimated token counts on ${d.name}`, () => {
    let store: SqlStore;
    const run = (id: string, extra: Obj = {}) => store.upsert(normalizeRunPayload({ workflow_id: 'wf_tok', workflow_name: 'Tokens', execution_id: id, ...extra }, opts, t0));

    beforeAll(async () => {
      store = await freshStore(d);
    });
    afterAll(async () => store?.close());

    it('stores the flag a workflow sends with token_count', async () => {
      expect(await run('s1', { token_count: 11, token_count_estimated: true })).toMatchObject({ token_count: 11, token_count_estimated: true });
      expect(await run('s2', { token_count: 200, tokens_estimated: 'false' })).toMatchObject({ token_count: 200, token_count_estimated: false });
      expect(await run('s3', { token_count: 50 })).toMatchObject({ token_count: 50, token_count_estimated: null });
      // no count, no flag
      expect(await run('s4', { token_count_estimated: true })).toMatchObject({ token_count: null, token_count_estimated: null });
    });

    it('keeps the flag across later events for the same count, and drops it when the count changes', async () => {
      expect(await run('s1')).toMatchObject({ token_count: 11, token_count_estimated: true });
      expect(await run('s1', { token_count: 11 })).toMatchObject({ token_count: 11, token_count_estimated: true });
      expect(await run('s1', { token_count: 400 })).toMatchObject({ token_count: 400, token_count_estimated: null });
    });

    it('marks the token total estimated when any run in it is', async () => {
      const stats = await store.stats({});
      expect(stats.total_tokens).toBe(400 + 200 + 50);
      expect(stats.total_tokens_estimated).toBe(false); // s1 changed to an unknown count
      await run('s5', { token_count: 10, token_count_estimated: true });
      const after = await store.stats({});
      expect(after.total_tokens_estimated).toBe(true);
      expect(after.workflows.find((w) => w.workflow_id === 'wf_tok')).toMatchObject({ total_tokens: 660, total_tokens_estimated: true });
    });

    it("works out from the run's data whether a saved count is an estimate", async () => {
      const n8n = fakeN8n([
        aiExecution('e1', { estimate: { promptTokens: 10, completionTokens: 1, totalTokens: 11 } }),
        aiExecution('e2', { reported: { promptTokens: 120, completionTokens: 80, totalTokens: 200 } }),
        aiExecution('e3', { estimate: { promptTokens: 12, completionTokens: 0, totalTokens: 12 } }),
      ]);
      const enricher = new Enricher(store, n8n.client, { delayMs: 0, maxAttempts: 1, emptyResultCheck: false });
      // the workflow sent the model node's count, without saying it is an estimate
      const e1 = await run('e1', { token_count: 11 });
      expect(enricher.needsTokenCheck(e1)).toBe(true);
      expect((await enricher.inspect('e1', e1)).tokensEstimated).toBe(true);
      expect(await store.getByExecutionId('e1')).toMatchObject({ token_count: 11, token_count_estimated: true });

      const e2 = await run('e2', { token_count: 200 });
      expect((await enricher.inspect('e2', e2)).tokensEstimated).toBe(false);
      expect(await store.getByExecutionId('e2')).toMatchObject({ token_count_estimated: false });

      // a flag the workflow sent is not second-guessed (the data is still read once, for the waiting time)
      const e3 = await run('e3', { token_count: 12, token_count_estimated: false });
      expect(enricher.needsTokenCheck(e3)).toBe(false);
      const r3 = await enricher.inspect('e3', e3);
      expect(r3).toMatchObject({ tokensEstimated: null, tokenCount: 'skipped', waitMs: 0 });
      expect(await store.getByExecutionId('e3')).toMatchObject({ token_count_estimated: false });
    });

    it('adds the column to an older database and keeps its token counts', async () => {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      await driver.exec(`CREATE TABLE executions (
        id ${d.name === 'postgres' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT'}, execution_id TEXT, workflow_id TEXT, workflow_name TEXT,
        status TEXT NOT NULL, outcome_tag TEXT, failed_node TEXT, error_message TEXT, error_stack TEXT, error_signature TEXT, duration_ms BIGINT,
        token_count BIGINT, mode TEXT, execution_url TEXT, retry_of TEXT, correlation_id TEXT, correlation_source TEXT, metadata_json TEXT,
        has_error_event INTEGER NOT NULL DEFAULT 0, has_run_event INTEGER NOT NULL DEFAULT 0, started_at BIGINT, finished_at BIGINT,
        ts BIGINT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`);
      await driver.exec('CREATE UNIQUE INDEX ux_executions_execution_id ON executions (execution_id)');
      await driver.query(
        `INSERT INTO executions (execution_id, workflow_id, status, outcome_tag, token_count, ts, created_at, updated_at) VALUES ('old', 'w', 'success', 'ok', 321, 1, 1, 1)`
      );
      const old = new SqlStore(driver);
      await old.init();
      expect(await old.getByExecutionId('old')).toMatchObject({ token_count: 321, token_count_estimated: null, outcome_tag: 'ok' });
      expect((await old.stats({})).total_tokens).toBe(321);
      await old.saveTokenCountEstimated('old', 321, true);
      expect(await old.getByExecutionId('old')).toMatchObject({ token_count_estimated: true });
      // only for the count it was worked out for
      await old.saveTokenCountEstimated('old', 999, false);
      expect(await old.getByExecutionId('old')).toMatchObject({ token_count_estimated: true });
      await old.close();
    });
  });

  describe.skipIf(!d.enabled)(`token counts filled in by the sidecar on ${d.name}`, () => {
    let store: SqlStore;
    const est = (p: number, c: number) => ({ estimate: { promptTokens: p, completionTokens: c, totalTokens: p + c } });
    const executions = [
      callsExecution('one', [est(10, 1)]),
      callsExecution('many', [est(9, 1), { reported: { promptTokens: 100, completionTokens: 50, totalTokens: 150 } }, est(20, 5)]),
      plainExecution('plain'),
      callsExecution('failed', [{ error: 'The model `gpt-5-mini` has been deprecated' }]),
      callsExecution('failed_late', [est(30, 4), { error: 'Rate limit reached' }]),
      callsExecution('sent', [est(10, 1)]),
    ];
    const n8n = fakeN8n(executions);
    const enricher = () => new Enricher(store, n8n.client, { delayMs: 0, maxAttempts: 1, emptyResultCheck: false });
    const report = (id: string, extra: Obj = {}) =>
      store.upsert(normalizeRunPayload({ workflow_id: 'wf_tok', workflow_name: 'Tokens', execution_id: id, status: id.startsWith('failed') ? 'error' : 'success', ...extra }, opts, t0));
    const check = async (id: string, extra: Obj = {}) => {
      const row = await report(id, extra);
      const r = await enricher().inspect(id, row);
      return { r, row: (await store.getByExecutionId(id))! };
    };

    beforeAll(async () => {
      store = await freshStore(d);
    });
    afterAll(async () => store?.close());

    it('shows no token total until a run has a count', async () => {
      await report('none_yet');
      expect(await store.stats({})).toMatchObject({ total_tokens: 0, token_count_runs: 0 });
    });

    it('saves the total of one AI call, marked estimated', async () => {
      const { r, row } = await check('one');
      expect(r.tokenCount).toBe('derived');
      expect(row).toMatchObject({ token_count: 11, token_count_estimated: true, token_count_source: 'derived', outcome_tag: 'ok' });
      expect(await store.stats({})).toMatchObject({ total_tokens: 11, token_count_runs: 1, total_tokens_estimated: true });
    });

    it('adds up several calls once each (not the AI step again); estimated when any is', async () => {
      const { row } = await check('many');
      expect(row).toMatchObject({ token_count: 10 + 150 + 25, token_count_estimated: true, token_count_source: 'derived' });
    });

    it('leaves it empty for a run without an AI step', async () => {
      const { r, row } = await check('plain');
      expect(r.tokenCount).toBe('none');
      // a node field named total_tokens is not usage
      expect(row).toMatchObject({ token_count: null, token_count_estimated: null, token_count_source: 'none' });
      expect(enricher().needsTokenCheck(row)).toBe(false); // not read again
    });

    it('leaves it empty for a failed AI call, and counts the calls that finished before it', async () => {
      expect((await check('failed')).row).toMatchObject({ status: 'error', token_count: null, token_count_source: 'none', outcome_tag: 'error' });
      expect((await check('failed_late')).row).toMatchObject({ status: 'error', token_count: 34, token_count_estimated: true, token_count_source: 'derived' });
    });

    it('never overwrites a count the workflow sent', async () => {
      // sent first: kept, only the estimate flag is worked out
      const { r, row } = await check('sent', { token_count: 500 });
      expect(r.tokenCount).toBe('workflow');
      expect(row).toMatchObject({ token_count: 500, token_count_source: 'workflow' });
      expect(await store.saveDerivedTokens('sent', 11, true)).toBeNull();
      expect(await store.getByExecutionId('sent')).toMatchObject({ token_count: 500, token_count_source: 'workflow' });
      // sent after the sidecar counted: the workflow's count replaces it
      expect(await report('one', { token_count: 42 })).toMatchObject({ token_count: 42, token_count_source: 'workflow', token_count_estimated: null });
    });

  });

  describe.skipIf(!d.enabled)(`token counts for existing runs on ${d.name}`, () => {
    it('fills in runs n8n still has without touching their tags', async () => {
      const store = await freshStore(d);
      const n8n = fakeN8n([callsExecution('old1', [{ reported: { promptTokens: 7, completionTokens: 3, totalTokens: 10 } }]), plainExecution('old2')]);
      const add = (id: string, extra: Obj) => store.upsert(normalizeRunPayload({ workflow_id: 'wf_tok', execution_id: id, ...extra }, opts, t0));
      await add('old1', { outcome_tag: 'refund_issued' });
      await add('old2', { outcome_tag: 'fallback_triggered' });
      await add('old3', {}); // pruned from n8n
      await add('old4', { token_count: 77 }); // sent by the workflow
      await store.saveEmptyResult('old1', [{ node: 'AI step', check: 'ai', reason: 'blank answer' }]);
      const before = await store.getByExecutionId('old1');
      const enricher = new Enricher(store, n8n.client, { delayMs: 0, maxAttempts: 1, emptyResultCheck: true });
      expect(await enricher.backfillExecutionData()).toEqual({ checked: 2, counted: 1, waiting: 0, missing: 2, failed: 0 });
      expect(await store.getByExecutionId('old1')).toMatchObject({
        token_count: 10,
        token_count_estimated: false,
        token_count_source: 'derived',
        outcome_tag: before!.outcome_tag,
        outcome_tag_source: before!.outcome_tag_source,
        empty_result: before!.empty_result,
      });
      expect(await store.getByExecutionId('old2')).toMatchObject({ token_count: null, token_count_source: 'none', outcome_tag: 'fallback_triggered', empty_result: null });
      expect(await store.getByExecutionId('old3')).toMatchObject({ token_count: null, token_count_source: 'none' });
      expect(await store.getByExecutionId('old4')).toMatchObject({ token_count: 77, token_count_source: 'workflow' });
      // done once: nothing left to read
      expect(await enricher.backfillExecutionData()).toEqual({ checked: 0, counted: 0, waiting: 0, missing: 0, failed: 0 });
      await store.close();
    });
  });
}
