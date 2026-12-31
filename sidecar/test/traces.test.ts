import { gzipSync } from 'node:zlib';
import { SpanKind, SpanStatusCode, TraceFlags, type Attributes as OtelAttributes } from '@opentelemetry/api';
import { JsonTraceSerializer, ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { resourceFromAttributes } from '@opentelemetry/resources';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { Enricher } from '../src/enricher.js';
import { createN8nClient } from '../src/n8n.js';
import { decodeTraceJson, decodeTraceProtobuf, decodeTraceRequest } from '../src/otlp.js';
import { groupSpans, traceTokens, type TraceIdentity } from '../src/traces.js';
import type { TraceNode } from '../src/types.js';

// Spans shaped like n8n 3.7.6 and 3.7.9 send them (modules/otel): attribute names from its otel.constants.ts and the
// OpenTelemetry GenAI conventions, encoded with OpenTelemetry's own OTLP serializers.

const TRACE = '5b8efff798038103d269b633813fc60c';
const T0 = 1_797_000_000_000;
const hr = (ms: number): [number, number] => [Math.floor(ms / 1000), (ms % 1000) * 1_000_000];
let nextSpan = 1;
const spanId = () => (nextSpan++).toString(16).padStart(16, '0');

interface SpanSpec {
  name: string;
  start: number;
  end: number;
  attributes: OtelAttributes;
  status?: SpanStatusCode;
  exception?: { type: string; message: string; stack?: string };
  parent?: string;
  id?: string;
  resume?: boolean;
}

function span(s: SpanSpec): ReadableSpan {
  const id = s.id ?? spanId();
  return {
    name: s.name,
    kind: SpanKind.INTERNAL,
    spanContext: () => ({ traceId: TRACE, spanId: id, traceFlags: TraceFlags.SAMPLED }),
    parentSpanContext: s.parent ? { traceId: TRACE, spanId: s.parent, traceFlags: TraceFlags.SAMPLED } : undefined,
    startTime: hr(s.start),
    endTime: hr(s.end),
    duration: hr(s.end - s.start),
    ended: true,
    status: { code: s.status ?? SpanStatusCode.OK },
    attributes: s.attributes,
    links: s.resume
      ? [{ context: { traceId: TRACE, spanId: '00000000000000ff', traceFlags: TraceFlags.SAMPLED }, attributes: { 'n8n.continuation.reason': 'resume' } }]
      : [],
    events: s.exception
      ? [
          {
            name: 'exception',
            time: hr(s.end),
            attributes: { 'exception.type': s.exception.type, 'exception.message': s.exception.message, 'exception.stacktrace': s.exception.stack ?? `${s.exception.type}: ${s.exception.message}\n    at x` },
          },
        ]
      : [],
    resource: resourceFromAttributes({ 'service.name': 'n8n', 'n8n.instance.role': 'main' }),
    instrumentationScope: { name: 'n8n-workflow' },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}

const identity = (executionId: string) => ({
  'n8n.execution.id': executionId,
  'n8n.workflow.id': 'wf_traced',
  'n8n.workflow.name': 'Traced Orders',
  'n8n.project.id': 'p1',
});

function workflowSpan(executionId: string, status: string, o: Partial<SpanSpec> & { mode?: string; extra?: OtelAttributes } = {}): ReadableSpan {
  return span({
    name: 'workflow.execute',
    start: o.start ?? T0,
    end: o.end ?? T0 + 1500,
    status: o.status ?? (['error', 'crashed'].includes(status) ? SpanStatusCode.ERROR : SpanStatusCode.OK),
    exception: o.exception,
    resume: o.resume,
    id: o.id,
    attributes: {
      ...identity(executionId),
      'n8n.workflow.version_id': 'v7',
      'n8n.workflow.node_count': 4,
      'n8n.execution.mode': o.mode ?? 'webhook',
      'n8n.execution.status': status,
      'n8n.execution.is_retry': o.mode === 'retry',
      ...o.extra,
    },
  });
}

function nodeSpan(executionId: string, node: string, o: Partial<SpanSpec> & { type?: string; itemsIn?: number; itemsOut?: number; extra?: OtelAttributes } = {}): ReadableSpan {
  return span({
    name: 'node.execute',
    start: o.start ?? T0 + 100,
    end: o.end ?? T0 + 400,
    status: o.status ?? (o.exception ? SpanStatusCode.ERROR : SpanStatusCode.OK),
    exception: o.exception,
    parent: o.parent,
    id: o.id,
    attributes: {
      ...identity(executionId),
      'n8n.node.id': `id-${node}`,
      'n8n.node.name': node,
      'n8n.node.type': o.type ?? 'n8n-nodes-base.set',
      'n8n.node.type_version': 1,
      'n8n.node.items.input': o.itemsIn ?? 1,
      'n8n.node.items.output': o.itemsOut ?? 1,
      ...o.extra,
    },
  });
}

const protobuf = (spans: ReadableSpan[]) => Buffer.from(ProtobufTraceSerializer.serializeRequest(spans)!);
const json = (spans: ReadableSpan[]) => Buffer.from(JsonTraceSerializer.serializeRequest(spans)!);

describe('OTLP decoding', () => {
  const sample = () => {
    const agent = spanId();
    return [
      workflowSpan('901', 'error', { exception: { type: 'NodeApiError', message: 'Bad request - please check your parameters' }, extra: { 'n8n.execution.error_type': 'NodeApiError' } }),
      nodeSpan('901', 'AI Agent', { id: agent, type: '@n8n/n8n-nodes-langchain.agent', extra: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.usage.input_tokens': 120, 'gen_ai.usage.output_tokens': 30 } }),
      nodeSpan('901', 'OpenAI Chat Model', {
        parent: agent,
        extra: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'gpt-4o-mini', 'gen_ai.response.model': 'gpt-4o-mini-2024-07-18', 'gen_ai.usage.input_tokens': 120, 'gen_ai.usage.output_tokens': 30, 'n8n.test.score': 0.25, 'n8n.test.tags': ['a', 'b'] },
      }),
    ];
  };

  it('reads the protobuf n8n sends: names, ids, times, attributes of every type, events, links and status', () => {
    const spans = decodeTraceProtobuf(protobuf([...sample(), workflowSpan('902', 'success', { resume: true })]));
    expect(spans).toHaveLength(4);
    const [wf, agent, model, resumed] = spans;
    expect(wf).toMatchObject({
      name: 'workflow.execute',
      traceId: TRACE,
      parentSpanId: null,
      startMs: T0,
      endMs: T0 + 1500,
      statusCode: 2,
      scope: 'n8n-workflow',
      resource: { 'service.name': 'n8n', 'n8n.instance.role': 'main' },
      attributes: { 'n8n.execution.id': '901', 'n8n.workflow.node_count': 4, 'n8n.execution.is_retry': false, 'n8n.execution.status': 'error' },
    });
    expect(wf!.events[0]).toMatchObject({ name: 'exception', timeMs: T0 + 1500, attributes: { 'exception.type': 'NodeApiError', 'exception.message': 'Bad request - please check your parameters' } });
    expect(model!.parentSpanId).toBe(agent!.spanId);
    expect(model!.attributes).toMatchObject({ 'gen_ai.usage.input_tokens': 120, 'n8n.test.score': 0.25, 'n8n.test.tags': ['a', 'b'] });
    expect(resumed!.links).toEqual([{ 'n8n.continuation.reason': 'resume' }]);
  });

  it('reads OTLP/JSON the same way', () => {
    const spans = sample();
    const fromProto = decodeTraceProtobuf(protobuf(spans));
    const fromJson = decodeTraceJson(JSON.parse(json(spans).toString('utf8')));
    expect(fromJson).toEqual(fromProto);
  });

  it('reads gzip bodies and refuses what it cannot read', () => {
    const body = protobuf(sample());
    expect(decodeTraceRequest(gzipSync(body), 'application/x-protobuf', 'gzip').spans).toHaveLength(3);
    expect(() => decodeTraceRequest(body.subarray(0, body.length - 7), 'application/x-protobuf', undefined)).toThrow(/Truncated|Invalid/);
    expect(() => decodeTraceRequest(body, 'text/plain', undefined)).toThrow(/Unsupported Content-Type/);
    expect(() => decodeTraceRequest(body, 'application/x-protobuf', 'br')).toThrow(/Content-Encoding/);
  });
});

describe('tokens from node spans', () => {
  const node = (operation: string, input: number | null, output: number | null, usage_reported: boolean | null = null): TraceNode =>
    ({ operation, input_tokens: input, output_tokens: output, usage_reported }) as TraceNode;

  it('sums model calls, and falls back to the agent totals', () => {
    expect(traceTokens([node('invoke_agent', 300, 40), node('chat', 100, 20), node('chat', 200, 20)])).toBe(340);
    expect(traceTokens([node('invoke_agent', 300, 40)])).toBe(340);
  });

  it('gives no count when a call reported no usage, so the run is counted from its data instead', () => {
    expect(traceTokens([node('chat', 100, 20), node('chat', null, null, false)])).toBeNull();
    expect(traceTokens([node('invoke_agent', 100, 20, false)])).toBeNull();
    expect(traceTokens([node('execute_tool', null, null)])).toBeNull();
  });

  it('keeps the workflow id and name from node spans when the run span has not come yet', () => {
    const batch = groupSpans(decodeTraceProtobuf(protobuf([nodeSpan('903', 'Set')])));
    expect(batch.identity.get('903')).toEqual<TraceIdentity>({ workflow_id: 'wf_traced', workflow_name: 'Traced Orders' });
    expect(batch.workflowSpans.size).toBe(0);
  });
});

const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];
const TABLES = ['executions', 'webhook_payloads', 'sidecar_meta', 'signature_backup_v1', 'signature_backup_v2', 'daily_workflow_totals', 'reviews', 'error_group_state', 'trace_nodes'];

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`POST /v1/traces on ${d.name}`, () => {
    let app: FastifyInstance | undefined;
    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    async function start(overrides: Partial<Config> = {}) {
      const driver = d.make();
      for (const t of TABLES) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      const store = new SqlStore(driver);
      await store.init();
      const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', enrichDelayMs: 60_000, missedRunPollMs: 0, highTokenThreshold: 100, ...overrides };
      const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}', { status: 404 }));
      app = await buildApp({ config, store, n8n: createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: fetchMock }), logger: false });
      return { app, store };
    }

    const post = (a: FastifyInstance, body: Buffer, headers: Record<string, string> = {}) =>
      a.inject({ method: 'POST', url: '/v1/traces', payload: body, headers: { 'content-type': 'application/x-protobuf', ...headers } });

    it('saves a run from its trace right away: status, workflow, mode, timing, failed node, error, crash facts and node runs', async () => {
      const { app: a, store } = await start();
      const agent = spanId();
      const res = await post(
        a,
        protobuf([
          nodeSpan('1001', 'Webhook', { type: 'n8n-nodes-base.webhook', start: T0, end: T0 + 5, itemsIn: 0, itemsOut: 1 }),
          nodeSpan('1001', 'AI Agent', { id: agent, start: T0 + 10, end: T0 + 900, itemsIn: 1, itemsOut: 0, type: '@n8n/n8n-nodes-langchain.agent', exception: { type: 'NodeApiError', message: 'Bad request - please check your parameters' }, extra: { 'gen_ai.operation.name': 'invoke_agent' } }),
          nodeSpan('1001', 'OpenAI Chat Model', { parent: agent, start: T0 + 20, end: T0 + 800, extra: { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai', 'gen_ai.request.model': 'gpt-4o-mini', 'gen_ai.usage.input_tokens': 150, 'gen_ai.usage.output_tokens': 25 } }),
          workflowSpan('1001', 'error', { start: T0, end: T0 + 1000, exception: { type: 'NodeApiError', message: 'Bad request - please check your parameters' }, extra: { 'n8n.execution.error_type': 'NodeApiError' } }),
        ])
      );
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('application/x-protobuf');
      expect(res.rawPayload.length).toBe(0);

      const row = (await store.getByExecutionId('1001'))!;
      expect(row).toMatchObject({
        workflow_id: 'wf_traced',
        workflow_name: 'Traced Orders',
        status: 'error',
        mode: 'webhook',
        outcome_tag: 'error',
        failed_node: 'AI Agent',
        error_message: 'Bad request - please check your parameters',
        duration_ms: 1000,
        started_at: T0,
        finished_at: T0 + 1000,
        token_count: 175,
        token_count_estimated: false,
        token_count_source: 'trace',
        has_trace_event: true,
        has_error_event: false,
        trace: { trace_id: TRACE, error_type: 'NodeApiError', is_retry: false, workflow_version_id: 'v7', instance_role: 'main' },
      });
      expect(row.error_signature).toBe('Bad request - please check your parameters');

      const detail = (await a.inject({ method: 'GET', url: '/api/executions/1001' })).json();
      expect(detail.trace_nodes.map((n: TraceNode) => [n.node_name, n.items_in, n.items_out, n.status, n.parent_node])).toEqual([
        ['Webhook', 0, 1, 'ok', null],
        ['AI Agent', 1, 0, 'error', null],
        ['OpenAI Chat Model', 1, 1, 'ok', 'AI Agent'],
      ]);
      expect(detail.trace_nodes[2]).toMatchObject({ model: 'gpt-4o-mini', provider: 'openai', input_tokens: 150, output_tokens: 25, operation: 'chat' });
      expect(detail.trace_nodes[1]).toMatchObject({ error_type: 'NodeApiError', error_message: 'Bad request - please check your parameters' });
    });

    it('never saves a run twice: a resent trace, the Error Trigger report and the run report all land on one row', async () => {
      const { app: a, store } = await start();
      const body = protobuf([nodeSpan('1002', 'HTTP Request', { exception: { type: 'NodeApiError', message: 'Service unavailable' } }), workflowSpan('1002', 'error')]);
      await post(a, body);
      await post(a, body);
      await a.inject({
        method: 'POST',
        url: '/ingest/error',
        payload: { execution: { id: '1002', error: { message: 'Service unavailable', description: 'The service is down', httpCode: '503' }, lastNodeExecuted: 'HTTP Request', mode: 'webhook' }, workflow: { id: 'wf_traced', name: 'Traced Orders' } },
      });
      const list = await store.list({ limit: 50, offset: 0 });
      expect(list.total).toBe(1);
      expect(list.items[0]).toMatchObject({ execution_id: '1002', has_trace_event: true, has_error_event: true, failed_node: 'HTTP Request', error_description: 'The service is down', error_code: '503' });
      expect(list.items[0]!.error_signature).toContain('The service is down');
      expect(await store.traceNodes('1002')).toHaveLength(1);
    });

    it('works out the run from node spans that came in an earlier request than its run span', async () => {
      const { app: a, store } = await start();
      await post(a, protobuf([nodeSpan('1003', 'Set', { extra: { 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 90, 'gen_ai.usage.output_tokens': 20 } })]));
      expect(await store.getByExecutionId('1003')).toMatchObject({ status: 'running', workflow_name: 'Traced Orders', token_count: 110 });
      await post(a, protobuf([workflowSpan('1003', 'success')]));
      expect(await store.getByExecutionId('1003')).toMatchObject({ status: 'success', outcome_tag: 'high_tokens', token_count: 110, duration_ms: 1500 });
    });

    it('saves crashes, retries and resumed runs', async () => {
      const { app: a, store } = await start();
      await post(
        a,
        protobuf([
          workflowSpan('1004', 'crashed', {
            exception: { type: 'WorkflowCrashedError', message: 'Workflow did not finish, possible out-of-memory issue' },
            extra: { 'n8n.execution.error_type': 'WorkflowCrashedError', 'n8n.execution.crash.detector': 'startup_recovery', 'n8n.execution.reconstructed': true },
          }),
          nodeSpan('1004', 'Code', { status: SpanStatusCode.ERROR, extra: { 'n8n.node.termination_reason': 'workflow_crashed' } }),
          workflowSpan('1005', 'success', { mode: 'retry', extra: { 'n8n.execution.retry_of': '1004' } }),
        ])
      );
      expect(await store.getByExecutionId('1004')).toMatchObject({
        status: 'crashed',
        outcome_tag: 'error',
        // the node was ended by the crash, not by its own error
        failed_node: null,
        error_message: 'Workflow did not finish, possible out-of-memory issue',
        trace: { error_type: 'WorkflowCrashedError', crash_detector: 'startup_recovery', reconstructed: true },
      });
      expect(await store.getByExecutionId('1005')).toMatchObject({ status: 'success', mode: 'retry', retry_of: '1004', trace: { is_retry: true } });

      // A run that waited: the first part sets the start, the resumed part the end (its duration comes from n8n).
      await post(a, protobuf([workflowSpan('1006', 'waiting', { start: T0, end: T0 + 100 })]));
      expect(await store.getByExecutionId('1006')).toMatchObject({ status: 'waiting', started_at: T0, finished_at: null, duration_ms: null });
      await post(a, protobuf([workflowSpan('1006', 'success', { start: T0 + 60_000, end: T0 + 61_000, resume: true })]));
      expect(await store.getByExecutionId('1006')).toMatchObject({ status: 'success', started_at: T0, finished_at: T0 + 61_000, duration_ms: null });
    });

    it('keeps a token count the workflow sent', async () => {
      const { app: a, store } = await start();
      await a.inject({ method: 'POST', url: '/ingest/run', payload: { execution_id: '1007', workflow_id: 'wf_traced', workflow_name: 'Traced Orders', token_count: 999 } });
      await post(a, protobuf([nodeSpan('1007', 'Model', { extra: { 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 10, 'gen_ai.usage.output_tokens': 5 } }), workflowSpan('1007', 'success')]));
      expect(await store.getByExecutionId('1007')).toMatchObject({ token_count: 999, token_count_source: 'workflow', has_run_event: true, has_trace_event: true });
    });

    it('accepts OTLP/JSON and gzip, and rejects bodies it cannot read', async () => {
      const { app: a, store } = await start();
      const resJson = await a.inject({ method: 'POST', url: '/v1/traces', payload: json([workflowSpan('1008', 'success')]), headers: { 'content-type': 'application/json' } });
      expect(resJson.statusCode).toBe(200);
      expect(resJson.json()).toEqual({});
      const resGz = await post(a, gzipSync(protobuf([workflowSpan('1009', 'success')])), { 'content-encoding': 'gzip' });
      expect(resGz.statusCode).toBe(200);
      expect((await store.list({ limit: 10, offset: 0 })).total).toBe(2);
      expect((await post(a, Buffer.from([0x0a, 0xff, 0xff]))).statusCode).toBe(400);
    });

    describe('helper workflows (telemetry and error workflows)', () => {
      const post2 = (a: FastifyInstance, spans: ReadableSpan[]) => post(a, protobuf(spans));
      const WORKFLOWS: Record<string, unknown> = {
        wf_log: { id: 'wf_log', name: 'Log Run Telemetry (sub-workflow)', nodes: [
          { name: 'When Executed by Another Workflow', type: 'n8n-nodes-base.executeWorkflowTrigger' },
          { name: 'Send to Sidecar', type: 'n8n-nodes-base.httpRequest', parameters: { url: 'http://sidecar:4000/ingest/run' } },
        ] },
        wf_err: { id: 'wf_err', name: 'Global Error Workflow', nodes: [
          { name: 'Error Trigger', type: 'n8n-nodes-base.errorTrigger' },
          { name: 'Report', type: 'n8n-nodes-base.httpRequest', parameters: { url: 'http://sidecar:4000/ingest/error' } },
        ] },
        wf_traced: { id: 'wf_traced', name: 'Traced Orders', nodes: [{ name: 'Webhook', type: 'n8n-nodes-base.webhook' }, { name: 'Set', type: 'n8n-nodes-base.set' }] },
        wf_sub: { id: 'wf_sub', name: 'Price Lookup (sub-workflow)', nodes: [
          { name: 'When Executed by Another Workflow', type: 'n8n-nodes-base.executeWorkflowTrigger' },
          { name: 'Lookup', type: 'n8n-nodes-base.httpRequest', parameters: { url: 'https://prices.example.com/v1' } },
        ] },
      };
      const n8nState = { down: false };
      const n8nFetch = vi.fn<typeof fetch>(async (input) => {
        if (n8nState.down) {
          throw new TypeError('fetch failed');
        }
        const m = /\/api\/v1\/workflows\/([^/?]+)/.exec(String(input));
        const wf = m ? WORKFLOWS[decodeURIComponent(m[1]!)] : undefined;
        return wf ? new Response(JSON.stringify(wf), { status: 200, headers: { 'content-type': 'application/json' } }) : new Response('{}', { status: 404 });
      });
      const of = (workflowId: string) => ({ 'n8n.workflow.id': workflowId, 'n8n.workflow.name': String((WORKFLOWS[workflowId] as { name?: string } | undefined)?.name ?? workflowId) });
      const run = (id: string, workflowId: string, mode = 'webhook') => [
        nodeSpan(id, 'First', { extra: of(workflowId) }),
        workflowSpan(id, 'success', { mode, extra: of(workflowId) }),
      ];

      async function startWith(store: SqlStore, overrides: Partial<Config> = {}) {
        const config: Config = { ...loadConfig({}), sqlitePath: ':memory:', enrichDelayMs: 60_000, missedRunPollMs: 0, ...overrides };
        const n8n = createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: n8nFetch });
        const a = await buildApp({ config, store, n8n, logger: false, helperRetryMs: 20 });
        await a.ready();
        return a;
      }
      async function freshStore() {
        const driver = d.make();
        for (const t of TABLES) {
          await driver.exec(`DROP TABLE IF EXISTS ${t}`);
        }
        const store = new SqlStore(driver);
        await store.init();
        return store;
      }
      afterEach(() => {
        n8nState.down = false;
      });

      it('skips runs of telemetry and error workflows with their node runs, and keeps normal workflows and sub-workflows', async () => {
        const store = await freshStore();
        app = await startWith(store);
        expect((await post2(app, [...run('2001', 'wf_log', 'integrated'), ...run('2002', 'wf_err'), ...run('2003', 'wf_traced'), ...run('2004', 'wf_sub', 'integrated')])).statusCode).toBe(200);
        // node spans first, the run span in a later request: still recognised from the node spans' identity
        expect((await post2(app, [nodeSpan('2005', 'Send to Sidecar', { extra: of('wf_log') })])).statusCode).toBe(200);
        expect((await post2(app, [workflowSpan('2005', 'success', { mode: 'integrated', extra: of('wf_log') })])).statusCode).toBe(200);
        // n8n's error mode is a helper run whatever the workflow
        expect((await post2(app, run('2006', 'wf_unknown', 'error'))).statusCode).toBe(200);

        for (const id of ['2001', '2002', '2005', '2006']) {
          expect(await store.getByExecutionId(id)).toBeNull();
          expect(await store.traceNodes(id)).toEqual([]);
        }
        expect(await store.getByExecutionId('2003')).toMatchObject({ workflow_id: 'wf_traced', has_trace_event: true });
        expect(await store.getByExecutionId('2004')).toMatchObject({ workflow_id: 'wf_sub', mode: 'integrated', has_trace_event: true });
        expect((await store.traceNodes('2004')).map((n) => n.node_name)).toEqual(['First']);
      });

      it('saves the run while n8n is unreachable and removes it once n8n says it was a helper', async () => {
        const store = await freshStore();
        n8nState.down = true;
        app = await startWith(store);
        await post2(app, [...run('2101', 'wf_log', 'integrated'), ...run('2102', 'wf_traced'), ...run('2103', 'wf_sub', 'integrated')]);
        expect(await store.getByExecutionId('2101')).toMatchObject({ workflow_id: 'wf_log' });
        expect(await store.traceNodes('2101')).toHaveLength(1);

        n8nState.down = false; // the retry runs on its own
        await vi.waitFor(async () => expect(await store.getByExecutionId('2101')).toBeNull(), { timeout: 3000, interval: 20 });
        expect(await store.traceNodes('2101')).toEqual([]);
        expect(await store.getByExecutionId('2102')).not.toBeNull();
        expect(await store.getByExecutionId('2103')).not.toBeNull();
      });

      it('removes stored trace-only runs of helper workflows at startup, and keeps runs a workflow also reported', async () => {
        const store = await freshStore();
        n8nState.down = true;
        app = await startWith(store);
        await post2(app, [...run('2201', 'wf_log', 'integrated'), ...run('2202', 'wf_err'), ...run('2203', 'wf_traced'), ...run('2204', 'wf_log', 'integrated')]);
        await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'wf_log', execution_id: '2204', status: 'success' } });
        await app.close();

        n8nState.down = false;
        app = await startWith(store);
        await vi.waitFor(async () => expect(await store.getByExecutionId('2201')).toBeNull(), { timeout: 3000, interval: 20 });
        expect(await store.getByExecutionId('2202')).toBeNull();
        expect(await store.getByExecutionId('2203')).toMatchObject({ workflow_id: 'wf_traced' });
        expect(await store.getByExecutionId('2204')).toMatchObject({ has_run_event: true, has_trace_event: true });
        expect(await store.traceOnlyWorkflowIds()).toEqual(['wf_traced']);
      });

      it('answers n8n\'s HEAD check with 200, without a token', async () => {
        const store = await freshStore();
        app = await startWith(store, { ingestToken: 'secret-ingest' });
        expect((await app.inject({ method: 'HEAD', url: '/v1/traces' })).statusCode).toBe(200);
        await app.close();
        app = await startWith(store, { tracesEnabled: false });
        expect((await app.inject({ method: 'HEAD', url: '/v1/traces' })).statusCode).toBe(404);
      });
    });

    it('is protected by INGEST_TOKEN, and can be turned off', async () => {
      const { app: a } = await start({ ingestToken: 'secret-ingest' });
      const body = protobuf([workflowSpan('1010', 'success')]);
      expect((await post(a, body)).statusCode).toBe(401);
      expect((await post(a, body, { 'x-ingest-token': 'wrong' })).statusCode).toBe(401);
      expect((await post(a, body, { 'x-ingest-token': 'secret-ingest' })).statusCode).toBe(200);
      await a.close();
      const { app: off, store } = await start({ tracesEnabled: false });
      expect((await post(off, body)).statusCode).toBe(404);
      expect(await store.getByExecutionId('1010')).toBeNull();
    });
  });
}

describe('error details for runs seen only in the trace', () => {
  it('reads n8n’s description and code once, since the trace has only the message', () => {
    const enricher = new Enricher({} as never, { configured: true } as never, { delayMs: 1, maxAttempts: 1 });
    const row = { status: 'error' as const, has_error_event: false, has_trace_event: true, error_message: 'Service unavailable', error_description: null, error_code: null };
    expect(enricher.needsErrorDetails(row)).toBe(true);
    expect(enricher.needsErrorDetails({ ...row, error_code: '503' })).toBe(false);
    expect(enricher.needsErrorDetails({ ...row, has_error_event: true })).toBe(false);
    expect(enricher.needsErrorDetails({ ...row, has_trace_event: false })).toBe(false);
    expect(enricher.needsErrorDetails({ ...row, status: 'success' })).toBe(false);
  });
});
