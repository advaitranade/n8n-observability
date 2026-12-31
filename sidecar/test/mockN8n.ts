/**
 * A small stand-in for the n8n public API (/api/v1), over HTTP or HTTPS: executions newest first with
 * cursors, one execution with or without data, workflows, the API key header, and rate limiting (429 with
 * Retry-After and X-RateLimit-* headers, as n8n 2.47+ sends). Runs can be added and deleted while it runs,
 * as n8n prunes them.
 */
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';

type Obj = Record<string, unknown>;

export interface MockRun {
  id: string;
  workflowId: string;
  status: 'success' | 'error' | 'running' | 'canceled' | 'crashed';
  mode?: string;
  /** ms */
  startedAt: number;
  stoppedAt?: number | null;
  error?: { message: string; node?: string };
}

export interface MockN8nOptions {
  apiKey: string;
  workflows: Obj[];
  runs?: MockRun[];
  tls?: { key: string; cert: string };
}

export interface MockN8n {
  url: string;
  runs: MockRun[];
  /** Paths asked for, in order. */
  requests: string[];
  /** The next n requests get 429 with this Retry-After (seconds). */
  rateLimitNext(n: number, retryAfterSeconds: number): void;
  /** Send X-RateLimit-Remaining/Reset on successful responses. */
  rateHeaders: { remaining: number; resetAt: number } | null;
  close(): Promise<void>;
}

const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

export async function startMockN8n(opts: MockN8nOptions): Promise<MockN8n> {
  const runs: MockRun[] = [...(opts.runs ?? [])];
  const requests: string[] = [];
  let limited = { n: 0, retryAfter: 0 };
  const state: Pick<MockN8n, 'rateHeaders'> = { rateHeaders: null };

  const meta = (r: MockRun): Obj => ({
    id: r.id,
    workflowId: r.workflowId,
    mode: r.mode ?? 'webhook',
    status: r.status,
    finished: r.status === 'success',
    startedAt: iso(r.startedAt),
    createdAt: iso(r.startedAt),
    stoppedAt: r.status === 'running' ? null : iso(r.stoppedAt ?? r.startedAt + 1500),
  });

  const full = (r: MockRun): Obj => ({
    ...meta(r),
    workflowData: opts.workflows.find((w) => w.id === r.workflowId) ?? null,
    data: {
      resultData: {
        runData: { Webhook: [{ startTime: r.startedAt, executionTime: 5, source: [], data: { main: [[{ json: { ok: true } }]] } }] },
        ...(r.error ? { lastNodeExecuted: r.error.node ?? 'Webhook', error: { message: r.error.message, node: { name: r.error.node ?? 'Webhook' } } } : {}),
      },
    },
  });

  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://n8n');
    requests.push(`${url.pathname}${url.search}`);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.headers['x-n8n-api-key'] !== opts.apiKey) {
      return send(401, { message: 'unauthorized' });
    }
    if (limited.n > 0) {
      limited.n--;
      return send(429, { message: 'Too Many Requests' }, { 'retry-after': String(limited.retryAfter), 'x-ratelimit-remaining': '0' });
    }
    const rate: Record<string, string> = state.rateHeaders
      ? { 'x-ratelimit-limit': '1200', 'x-ratelimit-remaining': String(state.rateHeaders.remaining), 'x-ratelimit-reset': String(Math.floor(state.rateHeaders.resetAt / 1000)) }
      : {};
    const parts = url.pathname.replace(/^\/api\/v1\//, '').split('/');
    if (parts[0] === 'executions' && parts.length === 1) {
      const limit = Math.min(250, Number(url.searchParams.get('limit') ?? 100));
      const after = url.searchParams.get('cursor');
      const sorted = [...runs].sort((a, b) => Number(b.id) - Number(a.id));
      const from = after ? sorted.findIndex((r) => Number(r.id) < Number(Buffer.from(after, 'base64url').toString())) : 0;
      if (after && Number.isNaN(Number(Buffer.from(after, 'base64url').toString()))) {
        return send(400, { message: 'invalid cursor' });
      }
      const page = from < 0 ? [] : sorted.slice(from, from + limit);
      const more = from >= 0 && from + limit < sorted.length;
      return send(200, { data: page.map(meta), nextCursor: more ? Buffer.from(page[page.length - 1]!.id).toString('base64url') : null }, rate);
    }
    if (parts[0] === 'executions' && parts[1]) {
      const r = runs.find((x) => x.id === parts[1]);
      if (!r) {
        return send(404, { message: 'Not Found' });
      }
      return send(200, url.searchParams.get('includeData') === 'true' ? full(r) : meta(r), rate);
    }
    if (parts[0] === 'workflows' && parts[1]) {
      const wf = opts.workflows.find((w) => w.id === parts[1]);
      return wf ? send(200, wf, rate) : send(404, { message: 'Not Found' });
    }
    if (parts[0] === 'workflows') {
      return send(200, { data: opts.workflows, nextCursor: null }, rate);
    }
    return send(404, { message: 'Not Found' });
  };

  const server = opts.tls ? https.createServer({ key: opts.tls.key, cert: opts.tls.cert }, handler) : http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `${opts.tls ? 'https' : 'http'}://127.0.0.1:${port}`,
    runs,
    requests,
    rateLimitNext(n, retryAfterSeconds) {
      limited = { n, retryAfter: retryAfterSeconds };
    },
    get rateHeaders() {
      return state.rateHeaders;
    },
    set rateHeaders(v) {
      state.rateHeaders = v;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
