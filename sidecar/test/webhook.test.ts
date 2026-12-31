import { describe, expect, it } from 'vitest';
import { DEFAULT_CORRELATION_ID_PATHS, findCorrelationId, parseCorrelationPaths } from '../src/correlation.js';
import { loadConfig } from '../src/config.js';
import { REDACTED, extractWebhookPayload, redact, redactHeaders } from '../src/webhook.js';

const opts = { maxBodyBytes: 10_000, now: 1_766_224_900_000 };

function execution(webhookJson: unknown, extra: Record<string, unknown> = {}) {
  return {
    id: '501',
    workflowId: 'wf1',
    startedAt: '2025-12-20T10:00:00.000Z',
    data: {
      resultData: {
        runData: {
          'Fetch Order': [{ startTime: 1_766_224_800_500, data: { main: [[{ json: { headers: { a: 1 }, body: 'response, not the trigger' } }]] } }],
          Webhook: [{ startTime: 1_766_224_800_000, data: { main: [[{ json: webhookJson, ...extra }]] } }],
        },
      },
    },
    workflowData: {
      nodes: [
        { name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: { httpMethod: 'POST', path: 'orders' } },
        { name: 'Fetch Order', type: 'n8n-nodes-base.httpRequest', parameters: {} },
      ],
    },
  };
}

const request = {
  headers: {
    host: 'n8n.example.com',
    'content-type': 'application/json',
    authorization: 'Bearer abc.def.ghi-secret',
    cookie: 'n8n-auth=xyz',
    'x-api-key': 'k-123',
    'x-custom-auth-token': 'tok',
    'x-hub-signature-256': 'sha256=deadbeef',
    'user-agent': 'curl/8',
  },
  params: { id: '42' },
  query: { page: '2', access_token: 'qtoken', debug: 'true' },
  body: {
    customer: { email: 'a@b.co', password: 'hunter2', profile: { apiKey: 'sk-proj-abcdefghijklmnopqrstuvwxyz' } },
    note: 'call me with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlLXZhbHVl please',
    items: [{ sku: 'A-1', qty: 2 }],
    author: 'Jane', // must NOT be masked just because it contains "auth"
  },
  webhookUrl: 'https://n8n.example.com/webhook/orders?token=urlsecret',
  executionMode: 'production',
};

describe('extractWebhookPayload', () => {
  it('captures the trigger request, removes auth headers and masks secrets', () => {
    const p = extractWebhookPayload(execution(request), null, opts)!;
    expect(p).toMatchObject({
      execution_id: '501',
      workflow_id: 'wf1',
      node_name: 'Webhook',
      node_type: 'n8n-nodes-base.webhook',
      method: 'POST',
      params: { id: '42' },
      truncated: false,
      ts: Date.parse('2025-12-20T10:00:00.000Z'),
      captured_at: opts.now,
    });
    expect(p.headers).toEqual({
      host: 'n8n.example.com',
      'content-type': 'application/json',
      'x-hub-signature-256': REDACTED,
      'user-agent': 'curl/8',
    });
    expect(p.query).toEqual({ page: '2', access_token: REDACTED, debug: 'true' });
    expect(p.body).toEqual({
      customer: { email: 'a@b.co', password: REDACTED, profile: { apiKey: REDACTED } },
      note: `call me with Bearer ${REDACTED} please`,
      items: [{ sku: 'A-1', qty: 2 }],
      author: 'Jane',
    });
    expect(p.webhook_url).toBe(`https://n8n.example.com/webhook/orders?token=${REDACTED}`);

    const json = JSON.stringify(p);
    for (const secret of ['abc.def', 'xyz', 'k-123', 'hunter2', 'sk-proj', 'qtoken', 'urlsecret', 'eyJhbGci', 'deadbeef']) {
      expect(json).not.toContain(secret);
    }
  });

  it('uses the per-output method when the webhook accepts several methods', () => {
    const ex = execution(request);
    ex.workflowData.nodes[0]!.parameters = { multipleMethods: true, httpMethod: ['GET', 'POST'], path: 'orders' } as never;
    (ex.data.resultData.runData.Webhook[0]!.data.main as unknown[]) = [[], [{ json: request }]];
    expect(extractWebhookPayload(ex, null, opts)?.method).toBe('POST');
  });

  it("defaults to GET for a Webhook node without httpMethod (n8n's default)", () => {
    const ex = execution(request);
    ex.workflowData.nodes[0]!.parameters = { path: 'orders' } as never;
    expect(extractWebhookPayload(ex, null, opts)?.method).toBe('GET');
  });

  it('keeps pinned/test webhook data (no headers) as the body', () => {
    const p = extractWebhookPayload(execution({ event: 'won', body: { id: 1 }, secret: 's' }), null, opts)!;
    expect(p).toMatchObject({ headers: null, query: null, params: null, body: { event: 'won', body: { id: 1 }, secret: REDACTED } });
  });

  it('stores binary metadata, never the bytes', () => {
    const p = extractWebhookPayload(
      execution(request, { binary: { file: { data: 'QUJDREVG', fileName: 'a.pdf', mimeType: 'application/pdf', fileSize: '6 B' } } }),
      null,
      opts
    )!;
    expect(p.binary).toEqual({ file: { fileName: 'a.pdf', mimeType: 'application/pdf', fileSize: '6 B', fileExtension: null } });
    expect(JSON.stringify(p)).not.toContain('QUJDREVG');
  });

  it('keeps only a preview of oversized bodies', () => {
    const p = extractWebhookPayload(execution({ ...request, body: { blob: 'x'.repeat(20_000) } }), null, opts)!;
    expect(p.truncated).toBe(true);
    expect(p.body).toMatchObject({ _truncated: true });
    expect(JSON.stringify(p.body).length).toBeLessThan(3_000);
  });

  it('falls back to the request shape when node types are unknown, and uses a fetched workflow', () => {
    const ex = execution(request) as Record<string, unknown>;
    delete ex.workflowData;
    // without types: both nodes look like requests; the earliest (the trigger) wins
    expect(extractWebhookPayload(ex, null, opts)?.node_name).toBe('Webhook');
    expect(extractWebhookPayload(ex, null, opts)?.method).toBeNull();
    // with a workflow passed in, the method is known
    expect(extractWebhookPayload(ex, execution(request).workflowData, opts)?.method).toBe('POST');
  });

  it('returns null for executions not started by a webhook', () => {
    const ex = {
      id: '9',
      data: { resultData: { runData: { 'Schedule Trigger': [{ startTime: 1, data: { main: [[{ json: { timestamp: 'now' } }]] } }] } } },
      workflowData: { nodes: [{ name: 'Schedule Trigger', type: 'n8n-nodes-base.scheduleTrigger', parameters: {} }] },
    };
    expect(extractWebhookPayload(ex, null, opts)).toBeNull();
    expect(extractWebhookPayload({ id: '9' }, null, opts)).toBeNull();
    expect(extractWebhookPayload(null, null, opts)).toBeNull();
  });
});

describe('redaction helpers', () => {
  it('drops auth headers case-insensitively', () => {
    expect(redactHeaders({ Authorization: 'x', 'X-N8N-API-KEY': 'y', Accept: '*/*' })).toEqual({ Accept: '*/*' });
  });
  it('masks known token formats inside arbitrary strings', () => {
    expect(redact('key ghp_abcdefghijklmnopqrstuvwxyz0123 and AKIAABCDEFGHIJKLMNOP')).toBe(`key ${REDACTED} and ${REDACTED}`);
    expect(redact({ list: [{ client_secret: 'c' }, { token: null }] })).toEqual({ list: [{ client_secret: REDACTED }, { token: null }] });
  });
});

describe('correlation id from the webhook request', () => {
  const paths = parseCorrelationPaths('headers.x-correlation-id, body.order_id, body.id');

  it('parses CORRELATION_ID_PATHS and ignores paths outside the request', () => {
    expect(parseCorrelationPaths(' headers.X-Correlation-Id ,body.order.id, data.id, body, query.ref ')).toEqual([
      ['headers', 'X-Correlation-Id'],
      ['body', 'order', 'id'],
      ['query', 'ref'],
    ]);
    expect(parseCorrelationPaths('')).toEqual([]);
  });

  it('uses the first configured path that holds a value', () => {
    expect(findCorrelationId({ headers: { 'X-Correlation-ID': ' c-1 ' }, body: { order_id: 'ORD-1' } }, paths)).toBe('c-1');
    expect(findCorrelationId({ headers: {}, body: { order_id: 4417, id: 'x' } }, paths)).toBe('4417');
    expect(findCorrelationId({ headers: {}, body: { order_id: '', id: 'evt_1' } }, paths)).toBe('evt_1');
    expect(findCorrelationId({ body: { order: { lines: [{ sku: 'A-1' }] } } }, parseCorrelationPaths('body.order.lines.0.sku'))).toBe('A-1');
    expect(findCorrelationId({ body: { order_id: { nested: true } } }, paths)).toBeNull();
    expect(findCorrelationId({}, paths)).toBeNull();
  });

  it('never uses a secret field or a credential-looking value', () => {
    const p = parseCorrelationPaths('headers.authorization, headers.x-api-key, body.customer.password, body.session_id, body.note, body.order_id');
    const req = {
      headers: { authorization: 'Bearer abcdefghijkl', 'x-api-key': 'k-123' },
      body: { customer: { password: 'hunter2' }, session_id: 's-1', note: 'Bearer abcdefghijklmnop', order_id: 'ORD-5' },
    };
    expect(findCorrelationId(req, p)).toBe('ORD-5');
    expect(findCorrelationId({ body: { order_id: REDACTED } }, p)).toBeNull();
  });

  it('reads the id from the raw request during extraction, with the same result as from the redacted copy', () => {
    const correlationPaths = parseCorrelationPaths('body.customer.password, headers.x-request-ref, body.items.0.sku');
    const raw = { ...request, headers: { ...request.headers, 'x-request-ref': 'REF-9' } };
    const p = extractWebhookPayload(execution(raw), null, { ...opts, correlationPaths })!;
    expect(p.correlation_id).toBe('REF-9');
    expect(findCorrelationId({ headers: p.headers, query: p.query, params: p.params, body: p.body }, correlationPaths)).toBe('REF-9');
    // pinned test data without request shape is read as the body
    expect(extractWebhookPayload(execution({ order_id: 12 }), null, { ...opts, correlationPaths: parseCorrelationPaths('body.order_id') })!.correlation_id).toBe('12');
    expect(extractWebhookPayload(execution(request), null, opts)!.correlation_id).toBeNull(); // no paths configured
  });
});

describe('default CORRELATION_ID_PATHS: the business id comes before a per-delivery header', () => {
  const correlationPaths = loadConfig({}).correlationIdPaths;
  // a sender that puts a new X-Correlation-Id on every delivery
  const delivery = (n: number, body: unknown) => ({ headers: { 'content-type': 'application/json', 'X-Correlation-Id': `delivery-${n}` }, body });
  const idOf = (webhookJson: unknown) => extractWebhookPayload(execution(webhookJson), null, { ...opts, correlationPaths })!.correlation_id;

  it('uses the documented default order', () => {
    expect(DEFAULT_CORRELATION_ID_PATHS).toBe('body.order_id,body.order.id,body.correlation_id,headers.x-correlation-id,body.id');
    expect(correlationPaths).toEqual(parseCorrelationPaths(DEFAULT_CORRELATION_ID_PATHS));
  });

  it('gives 20 deliveries of one order with different headers 1 id', () => {
    const flat = new Set(Array.from({ length: 20 }, (_, n) => idOf(delivery(n, { order_id: 'ORD-1001', status: 'paid' }))));
    expect([...flat]).toEqual(['ORD-1001']);
    const nested = new Set(Array.from({ length: 20 }, (_, n) => idOf(delivery(n, { order: { id: 'ORD-1001', total: 49.5 } }))));
    expect([...nested]).toEqual(['ORD-1001']);
  });

  it('gives 20 different orders 20 ids', () => {
    const ids = new Set(Array.from({ length: 20 }, (_, n) => idOf(delivery(n, { order: { id: `ORD-${2000 + n}` } }))));
    expect(ids.size).toBe(20);
    expect(ids.has('ORD-2000')).toBe(true);
  });

  it('still uses the header when the request has no business id', () => {
    expect(idOf(delivery(7, { event: 'ping' }))).toBe('delivery-7');
    expect(findCorrelationId({ headers: { 'x-correlation-id': 'c-9' } }, correlationPaths)).toBe('c-9');
    // body.id is the last resort, after the header
    expect(findCorrelationId({ headers: { 'x-correlation-id': 'c-9' }, body: { id: 'evt_1' } }, correlationPaths)).toBe('c-9');
    expect(findCorrelationId({ body: { id: 'evt_1' } }, correlationPaths)).toBe('evt_1');
  });
});
