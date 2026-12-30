import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createStore } from '../src/db/index.js';
import { createN8nClient } from '../src/n8n.js';
import { normalizeRunPayload } from '../src/normalize.js';

const load = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8');
const API_KEY = 'n8n_api_super_secret_key';

type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>;

async function setup(overrides: Partial<Config> = {}, fetchImpl?: FetchMock) {
  const config: Config = {
    ...loadConfig({}),
    sqlitePath: ':memory:',
    n8nBaseUrl: 'http://n8n:5678',
    n8nPublicUrl: 'http://localhost:5678',
    n8nApiKey: API_KEY,
    corsOrigins: ['http://localhost:3000'],
    ...overrides,
  };
  const store = await createStore(config);
  const fetchMock: FetchMock =
    fetchImpl ??
    vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/executions/1042')) {
        return new Response(load('execution-ai.json'), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/workflows/wf_ai_1')) {
        return new Response(load('workflow-ai.json'), { status: 200 });
      }
      return new Response('{"message":"not found"}', { status: 404 });
    });
  const n8n = createN8nClient({ baseUrl: config.n8nBaseUrl, apiKey: config.n8nApiKey, timeoutMs: 1000, fetchImpl: fetchMock });
  const app = await buildApp({ config, store, n8n, logger: false });
  return { app, store, fetchMock };
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const errorItem = (id: string, message: string, wf = { id: 'wf1', name: 'Orders Sync' }) => ({
  execution: { id, url: `http://localhost:5678/execution/${id}`, error: { message, stack: 'at x' }, lastNodeExecuted: 'HTTP Request', mode: 'trigger' },
  workflow: wf,
});

describe('ingestion', () => {
  it('stores Error Trigger payloads and returns 202', async () => {
    ({ app } = await setup());
    const res = await app.inject({ method: 'POST', url: '/ingest/error', payload: [errorItem('100', 'Request failed with status code 503')] });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ ok: true, count: 1, results: [{ execution_id: '100', status: 'error', outcome_tag: 'error' }] });

    const list = (await app.inject('/api/executions')).json();
    expect(list.total).toBe(1);
    expect(list.items[0]).toMatchObject({
      execution_id: '100',
      workflow_name: 'Orders Sync',
      failed_node: 'HTTP Request',
      error_signature: 'Request failed with status code 503', // the status code is the cause, so it is kept
      has_error_event: true,
      n8n_url: 'http://localhost:5678/workflow/wf1/executions/100',
    });
  });

  it('stores run telemetry with metadata and token counts', async () => {
    ({ app } = await setup());
    const res = await app.inject({
      method: 'POST',
      url: '/ingest/run',
      payload: {
        workflow_id: 'wf2',
        workflow_name: 'Support Bot',
        execution_id: '200',
        status: 'success',
        duration_ms: 1234,
        outcome_tag: 'fallback_triggered',
        token_count: 812,
        metadata_json: { model: 'gpt-4o-mini', customer: 'acme' },
      },
    });
    expect(res.statusCode).toBe(202);
    const row = (await app.inject('/api/executions/200')).json();
    expect(row).toMatchObject({ status: 'success', outcome_tag: 'fallback_triggered', token_count: 812, duration_ms: 1234, has_run_event: true });
    expect(row.metadata).toEqual({ model: 'gpt-4o-mini', customer: 'acme' });
  });

  it('merges run + error events for the same execution and keeps error sticky', async () => {
    ({ app } = await setup());
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'wf1', execution_id: '300', status: 'success', token_count: 50, duration_ms: 900 } });
    await app.inject({ method: 'POST', url: '/ingest/error', payload: errorItem('300', 'Timeout after 30000ms') });
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'wf1', execution_id: '300', status: 'success', outcome_tag: 'ok' } });

    const { items, total } = (await app.inject('/api/executions')).json();
    expect(total).toBe(1);
    expect(items[0]).toMatchObject({
      execution_id: '300',
      status: 'error',
      outcome_tag: 'error',
      token_count: 50,
      duration_ms: 900,
      workflow_name: 'Orders Sync',
      error_message: 'Timeout after 30000ms',
      has_error_event: true,
      has_run_event: true,
    });
  });

  it('accepts batches on /ingest/run', async () => {
    ({ app } = await setup());
    const payload = [1, 2, 3].map((i) => ({ workflow_id: 'wf', execution_id: `b${i}`, status: 'success' }));
    const res = await app.inject({ method: 'POST', url: '/ingest/run', payload });
    expect(res.json().count).toBe(3);
  });

  it('rejects invalid payloads with 400', async () => {
    ({ app } = await setup());
    expect((await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'x' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/ingest/error', payload: { foo: 1 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/ingest/run', payload: 'not json', headers: { 'content-type': 'application/json' } })).statusCode).toBe(400);
  });

  it('enforces INGEST_TOKEN when configured', async () => {
    ({ app } = await setup({ ingestToken: 's3cret' }));
    const payload = { workflow_id: 'wf', execution_id: '1' };
    expect((await app.inject({ method: 'POST', url: '/ingest/run', payload })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/ingest/run', payload, headers: { authorization: 'Bearer wrong' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/ingest/run', payload, headers: { authorization: 'Bearer s3cret' } })).statusCode).toBe(202);
    expect((await app.inject({ method: 'POST', url: '/ingest/run', payload, headers: { 'x-ingest-token': 's3cret' } })).statusCode).toBe(202);
    // read API is not protected by the ingest token
    expect((await app.inject('/api/executions')).statusCode).toBe(200);
  });
});

describe('read API', () => {
  async function seed(a: FastifyInstance) {
    const t0 = Date.parse('2025-12-20T10:00:00Z');
    const runs = [
      { workflow_id: 'wf1', workflow_name: 'Orders Sync', execution_id: '1', status: 'success', duration_ms: 100, token_count: 10, finished_at: t0 },
      { workflow_id: 'wf1', workflow_name: 'Orders Sync', execution_id: '2', status: 'success', duration_ms: 300, token_count: 5000, finished_at: t0 + 1000 },
      { workflow_id: 'wf2', workflow_name: 'Support Bot', execution_id: '3', status: 'success', outcome_tag: 'fallback_triggered', finished_at: t0 + 2000 },
    ];
    for (const payload of runs) {
      await a.inject({ method: 'POST', url: '/ingest/run', payload });
    }
    await a.inject({ method: 'POST', url: '/ingest/error', payload: { ...errorItem('4', 'Item 17 not found'), finished_at: t0 + 3000 } });
    await a.inject({ method: 'POST', url: '/ingest/error', payload: { ...errorItem('5', 'Item 99 not found', { id: 'wf2', name: 'Support Bot' }), finished_at: t0 + 4000 } });
    return t0;
  }

  it('filters by status, workflow, outcome, signature, search and time; sorts newest first', async () => {
    ({ app } = await setup());
    const t0 = await seed(app);
    const ids = async (qs: string) => ((await app!.inject(`/api/executions?${qs}`)).json().items as Array<{ execution_id: string }>).map((i) => i.execution_id);

    expect(await ids('')).toEqual(['5', '4', '3', '2', '1']);
    expect(await ids('status=error')).toEqual(['5', '4']);
    expect(await ids('status=error,success&workflow=Support%20Bot')).toEqual(['5', '3']);
    expect(await ids('workflow=wf1')).toEqual(['4', '2', '1']);
    expect(await ids('outcome_tag=high_tokens')).toEqual(['2']);
    expect(await ids(`error_signature=${encodeURIComponent('Item <n> not found')}`)).toEqual(['5', '4']);
    expect(await ids('q=NOT%20FOUND')).toEqual(['5', '4']);
    expect(await ids(`error_signature=${encodeURIComponent('Item <n> not found')}&error_item=17`)).toEqual(['4']);
    expect(await ids('error_item=1')).toEqual([]); // exact item, not a substring of 17
    expect(await ids(`error_signature=${encodeURIComponent('Item <n> not found')}&failed_node=HTTP%20Request`)).toEqual(['5', '4']);
    expect(await ids(`error_signature=${encodeURIComponent('Item <n> not found')}&failed_node=Other`)).toEqual([]);
    expect(await ids('q=50%25')).toEqual([]); // LIKE wildcards are escaped
    expect(await ids(`from=${t0 + 1000}&to=${t0 + 3000}`)).toEqual(['4', '3', '2']);
    expect(await ids('from=2025-12-20T10:00:03Z')).toEqual(['5', '4']);
    expect(await ids('limit=2&offset=1')).toEqual(['4', '3']);
  });

  it('computes stats and error groups', async () => {
    ({ app } = await setup());
    await seed(app);
    const stats = (await app.inject('/api/stats')).json();
    expect(stats.total).toBe(5);
    expect(stats.total_tokens).toBe(5010);
    expect(stats.by_status).toEqual([
      { status: 'success', count: 3 },
      { status: 'error', count: 2 },
    ]);
    expect(stats.by_outcome).toEqual(
      expect.arrayContaining([
        { outcome_tag: 'error', count: 2 },
        { outcome_tag: 'ok', count: 1 },
        { outcome_tag: 'high_tokens', count: 1 },
        { outcome_tag: 'fallback_triggered', count: 1 },
      ])
    );
    expect(stats.error_groups).toEqual([
      expect.objectContaining({
        error_signature: 'Item <n> not found',
        count: 2,
        workflow_count: 2,
        distinct_items: 2,
        top_items: [
          { item: '17', count: 1, kind: 'message' },
          { item: '99', count: 1, kind: 'message' },
        ],
        peak_per_minute: 2,
        unidentified_count: 0,
      }),
    ]);
    expect(stats.error_groups[0].first_seen).toBeLessThan(stats.error_groups[0].last_seen);
    expect(stats.workflows.find((w: { workflow_id: string }) => w.workflow_id === 'wf1')).toMatchObject({
      workflow_name: 'Orders Sync',
      count: 3,
      error_count: 1,
      avg_duration_ms: 200,
      total_tokens: 5010,
    });
  });

  it('validates query params', async () => {
    ({ app } = await setup());
    expect((await app.inject('/api/executions?limit=5000')).statusCode).toBe(400);
    expect((await app.inject('/api/executions?from=yesterday')).statusCode).toBe(400);
    expect((await app.inject('/api/executions/does-not-exist')).statusCode).toBe(404);
  });

  it('enforces READ_TOKEN and answers CORS preflight for the Grafana origin', async () => {
    ({ app } = await setup({ readToken: 'r' }));
    expect((await app.inject('/api/executions')).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/executions', headers: { 'x-read-token': 'r' } })).statusCode).toBe(200);
    const pre = await app.inject({
      method: 'OPTIONS',
      url: '/api/executions',
      headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-read-token' },
    });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    const evil = await app.inject({ url: '/health', headers: { origin: 'http://evil.example' } });
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('reports health', async () => {
    ({ app } = await setup());
    expect((await app.inject('/health')).json()).toEqual({ ok: true, db: true, n8n_configured: true, enrich_pending: 0, missed_run_poll: true, traces: true });
  });
});

describe('n8n execution proxy', () => {
  it('fetches includeData=true with the API key server-side and returns an inspection', async () => {
    let fetchMock: FetchMock;
    ({ app, fetchMock } = await setup());
    const res = await app.inject('/api/n8n/execution/1042');
    expect(res.statusCode).toBe(200);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('http://n8n:5678/api/v1/executions/1042?includeData=true');
    expect((init!.headers as Record<string, string>)['X-N8N-API-KEY']).toBe(API_KEY);
    expect(String(fetchMock.mock.calls[1]![0])).toBe('http://n8n:5678/api/v1/workflows/wf_ai_1');

    const body = res.json();
    expect(body.execution.workflow_name).toBe('Support Bot');
    expect(body.nodes).toHaveLength(4);
    expect(body.n8n_url).toBe('http://localhost:5678/workflow/wf_ai_1/executions/1042');
    expect(body.raw).toBeUndefined();
    expect(res.body).not.toContain(API_KEY);
    expect(JSON.stringify(res.headers)).not.toContain(API_KEY);
  });

  it('includes the raw payload only when asked', async () => {
    ({ app } = await setup());
    const body = (await app.inject('/api/n8n/execution/1042?raw=true')).json();
    expect(body.raw.id).toBe('1042');
  });

  it('rejects ids that could alter the upstream path', async () => {
    let fetchMock: FetchMock;
    ({ app, fetchMock } = await setup());
    for (const id of ['..%2F..%2Fworkflows', 'a%3Fb%3D1', 'x'.repeat(65)]) {
      expect((await app.inject(`/api/n8n/execution/${id}`)).statusCode).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps upstream failures', async () => {
    ({ app } = await setup());
    const nf = await app.inject('/api/n8n/execution/999');
    expect(nf.statusCode).toBe(404);
    expect(nf.json().message).toMatch(/pruned/);
    await app.close();

    ({ app } = await setup({}, vi.fn<typeof fetch>(async () => new Response('{}', { status: 401 }))));
    const unauth = await app.inject('/api/n8n/execution/1');
    expect(unauth.statusCode).toBe(502);
    expect(unauth.json()).toMatchObject({ upstream_status: 401 });
    await app.close();

    ({ app } = await setup({}, vi.fn<typeof fetch>(async () => { throw new TypeError('fetch failed'); })));
    expect((await app.inject('/api/n8n/execution/1')).statusCode).toBe(502);
    await app.close();

    ({ app } = await setup({ n8nApiKey: undefined }));
    expect((await app.inject('/api/n8n/execution/1')).statusCode).toBe(503);
  });
});

describe('execution enrichment from the n8n API', () => {
  const waitFor = async (fn: () => Promise<boolean>, ms = 2000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) {
        return;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('condition not met');
  };

  it('back-fills duration, start time and final status after ingestion', async () => {
    let fetchMock: FetchMock;
    ({ app, fetchMock } = await setup({ enrichDelayMs: 5 }));
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'wf_ai_1', execution_id: '1042', status: 'success', outcome_tag: 'ok' } });
    await waitFor(async () => (await app!.inject('/api/executions/1042')).json().duration_ms !== null);

    const row = (await app.inject('/api/executions/1042')).json();
    expect(row).toMatchObject({
      duration_ms: 2500,
      started_at: Date.parse('2025-12-20T10:00:00.000Z'),
      finished_at: Date.parse('2025-12-20T10:00:02.500Z'),
      status: 'error', // n8n says the execution ultimately failed
      outcome_tag: 'error',
      mode: 'webhook',
    });
    expect(String(fetchMock.mock.calls[0]![0])).toBe('http://n8n:5678/api/v1/executions/1042?includeData=false');
  });

  it('retries while the execution is still running', async () => {
    const statuses = ['running', 'running', 'success'];
    const fetchMock = vi.fn<typeof fetch>(async () => {
      const status = statuses.shift() ?? 'success';
      return new Response(JSON.stringify({ id: '7', workflowId: 'w', status, startedAt: '2025-12-20T10:00:00Z', stoppedAt: status === 'success' ? '2025-12-20T10:00:01Z' : null }));
    });
    ({ app } = await setup({ enrichDelayMs: 5, enrichMaxAttempts: 5 }, fetchMock));
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'w', execution_id: '7' } });
    await waitFor(async () => (await app!.inject('/api/executions/7')).json().duration_ms === 1000);
    const urls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(urls.filter((u) => u.includes('includeData=false'))).toHaveLength(3); // 2 x running, then success
    await waitFor(async () => fetchMock.mock.calls.some(([u]) => String(u).includes('includeData=true')));
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('includeData=true'))).toHaveLength(1); // webhook capture, once
  });

  it('resumes enrichment for stored rows without timing on startup', async () => {
    const config = { ...loadConfig({}), sqlitePath: ':memory:' };
    const store = await createStore(config);
    await store.upsert(normalizeRunPayload({ workflow_id: 'wf_ai_1', execution_id: '1042' }, { highTokenThreshold: 1 }));
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(load('execution-ai.json')));
    const n8n = createN8nClient({ baseUrl: 'http://n8n:5678', apiKey: 'k', timeoutMs: 1000, fetchImpl: fetchMock });
    app = await buildApp({ config: { ...config, enrichDelayMs: 5 }, store, n8n, logger: false });
    await app.ready();
    await waitFor(async () => (await store.getByExecutionId('1042'))?.duration_ms === 2500);
  });

  it('does nothing when the API key is not configured, or when the record has timing and capture and checks are off', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('{}'));
    ({ app } = await setup({ enrichDelayMs: 5, n8nApiKey: undefined }, fetchMock));
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'w', execution_id: '8' } });
    await app.close();

    ({ app } = await setup({ enrichDelayMs: 5, captureWebhookData: false, emptyResultCheck: false, tokenCountCheck: false, waitTimeCheck: false }, fetchMock));
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'w', execution_id: '9', duration_ms: 5, started_at: Date.now() - 5 } });
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('index route', () => {
  it('describes the service instead of returning 404', async () => {
    ({ app } = await setup());
    const res = await app.inject('/');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ service: 'n8n-telemetry-sidecar', n8n_api_configured: true });
    expect(res.body).not.toContain(API_KEY);
  });
});

describe('webhook data capture', () => {
  const waitFor = async (fn: () => Promise<boolean>, ms = 2000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) {
        return;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('timed out');
  };
  const meta = { id: '77', workflowId: 'w', status: 'success', mode: 'webhook', startedAt: '2025-12-20T10:00:00Z', stoppedAt: '2025-12-20T10:00:02Z' };
  const full = {
    ...meta,
    data: {
      resultData: {
        runData: {
          Webhook: [
            {
              startTime: 1,
              data: { main: [[{ json: { headers: { authorization: 'Bearer zzzzzzzzzz', 'content-type': 'application/json' }, params: {}, query: { q: '1' }, body: { password: 'p', x: 1 } } }]] },
            },
          ],
        },
      },
    },
    workflowData: { nodes: [{ name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: { httpMethod: 'POST' } }] },
  };
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

  it('stores the redacted webhook request during enrichment and serves it to the panel', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (u) => json(String(u).includes('includeData=true') ? full : meta));
    ({ app } = await setup({ enrichDelayMs: 5, readToken: 'r' }, fetchMock));
    await app.inject({ method: 'POST', url: '/ingest/error', payload: { execution: { id: '77', error: { message: 'x' } }, workflow: { id: 'w', name: 'W' } } });

    await waitFor(async () => (await app!.inject({ url: '/api/executions/77/webhook', headers: { 'x-read-token': 'r' } })).statusCode === 200);
    const res = await app.inject({ url: '/api/executions/77/webhook', headers: { 'x-read-token': 'r' } });
    expect(res.json()).toMatchObject({
      execution_id: '77',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      query: { q: '1' },
      body: { password: '[REDACTED]', x: 1 },
    });
    expect(res.body).not.toContain('zzzzzzzzzz');
    expect((await app.inject('/api/executions/77/webhook')).statusCode).toBe(401); // read token applies
    expect((await app.inject({ url: '/api/executions/nope/webhook', headers: { 'x-read-token': 'r' } })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/executions/..%2Fx/webhook', headers: { 'x-read-token': 'r' } })).statusCode).toBe(400);

    // a second event for the same execution does not fetch the full data again
    const fullCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).includes('includeData=true')).length;
    expect(fullCalls()).toBe(1);
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'w', execution_id: '77', outcome_tag: 'ok' } });
    await new Promise((r) => setTimeout(r, 60));
    expect(fullCalls()).toBe(1);
  });

  it('skips capture without breaking enrichment when the full fetch fails', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (u) => (String(u).includes('includeData=true') ? json({ message: 'boom' }, 500) : json(meta)));
    ({ app } = await setup({ enrichDelayMs: 5 }, fetchMock));
    const ing = await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'w', execution_id: '77' } });
    expect(ing.statusCode).toBe(202);
    await waitFor(async () => (await app!.inject('/api/executions/77')).json().duration_ms === 2000);
    await waitFor(async () => fetchMock.mock.calls.some(([u]) => String(u).includes('includeData=true')));
    expect((await app.inject('/api/executions/77/webhook')).statusCode).toBe(404);
    expect((await app.inject('/api/executions/77')).json()).toMatchObject({ status: 'success', duration_ms: 2000 });
  });

  it('does not fetch full execution data when capture and the empty result check are disabled', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (u) => json(String(u).includes('includeData=true') ? full : meta));
    ({ app } = await setup({ enrichDelayMs: 5, captureWebhookData: false, emptyResultCheck: false, tokenCountCheck: false, waitTimeCheck: false }, fetchMock));
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'w', execution_id: '77' } });
    await waitFor(async () => (await app!.inject('/api/executions/77')).json().duration_ms === 2000);
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('includeData=true'))).toBe(false);
  });
});

describe('correlation ids', () => {
  const waitFor = async (fn: () => Promise<boolean>, ms = 2000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) {
        return;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('timed out');
  };

  it('accepts correlation_id on /ingest/error and /ingest/run and filters executions by it', async () => {
    ({ app } = await setup());
    await app.inject({ method: 'POST', url: '/ingest/error', payload: { ...errorItem('c1', 'Payment gateway timeout'), correlation_id: 'ORD-1' } });
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'wf1', execution_id: 'c2', status: 'error', error_message: 'Payment gateway timeout', correlation_id: 'ORD-1' } });
    await app.inject({ method: 'POST', url: '/ingest/run', payload: { workflow_id: 'wf1', execution_id: 'c3', correlation_id: 'ORD-2' } });

    const res = await app.inject('/api/executions?correlation_id=ORD-1');
    expect(res.json().items.map((r: { execution_id: string }) => r.execution_id).sort()).toEqual(['c1', 'c2']);
    expect(res.json().items[0]).toMatchObject({ correlation_id: 'ORD-1', correlation_source: 'ingest' });
    // the search box also finds it
    expect((await app.inject('/api/executions?q=ord-2')).json().items.map((r: { execution_id: string }) => r.execution_id)).toEqual(['c3']);
    expect((await app.inject(`/api/executions?correlation_id=${'x'.repeat(201)}`)).statusCode).toBe(400);
  });

  it('reads the id from captured webhook requests, so a redelivered webhook counts as one item', async () => {
    const meta = (id: string) => ({ id, workflowId: 'w', status: 'error', mode: 'webhook', startedAt: '2025-12-20T10:00:00Z', stoppedAt: '2025-12-20T10:00:02Z' });
    const full = (id: string) => ({
      ...meta(id),
      data: {
        resultData: {
          runData: {
            Webhook: [{ startTime: 1, data: { main: [[{ json: { headers: { 'x-api-key': 'k-1' }, params: {}, query: {}, body: { token: 't-secret', order_id: 'ORD-77' } } }]] } }],
          },
        },
      },
      workflowData: { nodes: [{ name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: { httpMethod: 'POST' } }] },
    });
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    const fetchMock = vi.fn<typeof fetch>(async (u) => {
      const id = /executions\/(\w+)/.exec(String(u))![1]!;
      return json(String(u).includes('includeData=true') ? full(id) : meta(id));
    });
    ({ app } = await setup({ enrichDelayMs: 5, correlationIdPaths: [['headers', 'x-api-key'], ['body', 'token'], ['body', 'order_id']] }, fetchMock));
    for (const id of ['81', '82']) {
      await app.inject({ method: 'POST', url: '/ingest/error', payload: { execution: { id, error: { message: 'Payment gateway timeout' } }, workflow: { id: 'w', name: 'W' } } });
    }
    await waitFor(async () => (await app!.inject('/api/executions?correlation_id=ORD-77')).json().total === 2);
    expect((await app.inject('/api/executions/81')).json()).toMatchObject({ correlation_id: 'ORD-77', correlation_source: 'webhook' });
    expect((await app.inject('/api/executions/81/webhook')).json()).toMatchObject({ correlation_id: 'ORD-77', body: { token: '[REDACTED]' } });
    const [group] = (await app.inject('/api/stats')).json().error_groups;
    expect(group).toMatchObject({ count: 2, distinct_items: 1, top_items: [{ item: 'ORD-77', count: 2, kind: 'correlation' }] });
  });
});
