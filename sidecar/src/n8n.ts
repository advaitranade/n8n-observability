export class UpstreamError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly upstreamStatus?: number
  ) {
    super(message);
  }
}

/** How the n8n API's rate limit has treated the sidecar (n8n 2.47+ can limit requests per API key). */
export interface RateLimitState {
  /** 429 responses since startup. */
  limited: number;
  /** Requests given up after waiting as long as allowed. */
  gaveUp: number;
  lastLimitedAt: number | null;
  /** Requests wait until then (ms), from Retry-After or a nearly used-up window. */
  pausedUntil: number | null;
}

export interface N8nClient {
  readonly configured: boolean;
  /** The rate limit as seen so far (absent on test doubles). */
  rateLimit?(): RateLimitState;
  getExecution(id: string): Promise<Record<string, unknown>>;
  /** Execution metadata only (status, startedAt, stoppedAt...), without node data. */
  getExecutionMeta(id: string): Promise<Record<string, unknown>>;
  /** Best-effort: returns null on any failure (used only to enrich node types/models). */
  getWorkflow(id: string): Promise<Record<string, unknown> | null>;
  /**
   * A workflow definition, or null when n8n says it does not exist. Throws (UpstreamError) when n8n cannot be
   * asked: unreachable, timed out, not configured, or the key is rejected.
   */
  findWorkflow?(id: string): Promise<Record<string, unknown> | null>;
  /** One page of executions, newest first, without node data (`{data, nextCursor}`). */
  listExecutions(opts: { limit: number; cursor?: string | null }): Promise<Record<string, unknown>>;
  /** One page of workflows (`{data, nextCursor}`). */
  listWorkflows(opts: { limit: number; cursor?: string | null }): Promise<Record<string, unknown>>;
}

function pageQuery(opts: { limit: number; cursor?: string | null }, extra = ''): string {
  const q = new URLSearchParams({ limit: String(Math.min(Math.max(opts.limit, 1), 250)) });
  if (opts.cursor) {
    q.set('cursor', opts.cursor);
  }
  return `?${q.toString()}${extra}`;
}

export interface N8nClientOptions {
  baseUrl?: string;
  apiKey?: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  /** Tries of one request that gets 429 (default 4). */
  maxTries?: number;
  /** Longest wait for a rate limit before a request gives up (default 60 s): the next poll tries again. */
  maxRateLimitWaitMs?: number;
  /** For tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

/** Seconds to wait from a Retry-After header: a number of seconds or an HTTP date. */
export function retryAfterMs(value: string | null, now: number): number | null {
  if (!value) {
    return null;
  }
  const s = Number(value);
  if (Number.isFinite(s)) {
    return Math.max(0, s * 1000);
  }
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/** The smallest set of API key scopes the sidecar needs: it only reads executions and workflows. */
export const API_KEY_SCOPES = ['execution:list', 'execution:read', 'workflow:list', 'workflow:read'] as const;

/** Slow down when a window has this few requests left (X-RateLimit-Remaining). */
const LOW_REMAINING = 2;

/** IDs are passed into a URL path; restrict them so a caller cannot traverse to other API routes. */
export const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function createN8nClient(opts: N8nClientOptions): N8nClient {
  const doFetch = opts.fetchImpl ?? fetch;
  const configured = Boolean(opts.baseUrl && opts.apiKey);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref()));
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;
  const maxTries = Math.max(1, opts.maxTries ?? 4);
  const maxWait = opts.maxRateLimitWaitMs ?? 60_000;
  // shared by every request of this client: the poller, enrichment and the panel's reads wait together
  const rate: RateLimitState = { limited: 0, gaveUp: 0, lastLimitedAt: null, pausedUntil: null };

  /** Waits while the rate limit asks to; false when that is longer than allowed. */
  async function waitForWindow(): Promise<boolean> {
    const wait = rate.pausedUntil === null ? 0 : rate.pausedUntil - now();
    if (wait <= 0) {
      rate.pausedUntil = null;
      return true;
    }
    if (wait > maxWait) {
      return false;
    }
    await sleep(wait);
    return true;
  }

  const rateLimited = (message: string) => {
    rate.gaveUp++;
    return new UpstreamError(message, 503, 429);
  };

  async function send(pathAndQuery: string): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      if (!(await waitForWindow())) {
        throw rateLimited(`n8n API rate limit: waiting until ${new Date(rate.pausedUntil!).toISOString()}`);
      }
      let res: Response;
      try {
        res = await doFetch(`${opts.baseUrl}/api/v1${pathAndQuery}`, {
          method: 'GET',
          headers: { 'X-N8N-API-KEY': opts.apiKey!, accept: 'application/json' },
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
      } catch (e) {
        const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
        const cause = e instanceof Error && e.cause instanceof Error ? (e.cause as Error & { code?: string }) : null;
        if (cause && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i.test(`${cause.code ?? ''} ${cause.message}`)) {
          // a company server signed by its own CA: Node must be told to trust it
          throw new UpstreamError(`n8n's HTTPS certificate is not trusted (${cause.code ?? cause.message}): mount your CA and set NODE_EXTRA_CA_CERTS`, 502);
        }
        throw new UpstreamError(timedOut ? 'n8n API request timed out' : 'n8n API is unreachable', timedOut ? 504 : 502);
      }
      const t = now();
      if (res.status === 429) {
        rate.limited++;
        rate.lastLimitedAt = t;
        const reset = Number(res.headers.get('x-ratelimit-reset'));
        const waitMs =
          retryAfterMs(res.headers.get('retry-after'), t) ?? (Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1000 - t) : 2 ** attempt * 1000);
        // a little random delay, so the sidecar's own requests don't all retry at once
        const until = t + waitMs + Math.floor(random() * 2000);
        rate.pausedUntil = Math.max(rate.pausedUntil ?? 0, until);
        await res.body?.cancel().catch(() => undefined);
        if (attempt >= maxTries) {
          throw rateLimited(`n8n API rate limit: still limited after ${attempt} tries`);
        }
        continue;
      }
      // nearly used up: wait for the window to end instead of running into 429s
      const remaining = res.headers.get('x-ratelimit-remaining');
      const resetAt = Number(res.headers.get('x-ratelimit-reset'));
      if (remaining !== null && Number(remaining) <= LOW_REMAINING && Number.isFinite(resetAt) && resetAt * 1000 > t) {
        rate.pausedUntil = Math.max(rate.pausedUntil ?? 0, resetAt * 1000);
      }
      return res;
    }
  }

  async function get(pathAndQuery: string): Promise<Record<string, unknown>> {
    if (!configured) {
      throw new UpstreamError('n8n API is not configured (set N8N_BASE_URL and N8N_API_KEY)', 503);
    }
    const res = await send(pathAndQuery);
    if (res.status === 404) {
      throw new UpstreamError('Execution not found in n8n (it may have been pruned)', 404, 404);
    }
    if (res.status === 401) {
      throw new UpstreamError('n8n rejected the API key', 502, res.status);
    }
    if (res.status === 403) {
      throw new UpstreamError(`n8n refused the request with this API key: give it the scopes ${API_KEY_SCOPES.join(', ')}`, 502, res.status);
    }
    if (!res.ok) {
      throw new UpstreamError(`n8n API responded with HTTP ${res.status}`, 502, res.status);
    }
    const body = (await res.json()) as unknown;
    if (typeof body !== 'object' || body === null) {
      throw new UpstreamError('n8n API returned an unexpected payload', 502, res.status);
    }
    return body as Record<string, unknown>;
  }

  return {
    configured,
    rateLimit: () => ({ ...rate }),
    getExecution(id) {
      if (!SAFE_ID.test(id)) {
        return Promise.reject(new UpstreamError('Invalid execution id', 400));
      }
      return get(`/executions/${encodeURIComponent(id)}?includeData=true`);
    },
    getExecutionMeta(id) {
      if (!SAFE_ID.test(id)) {
        return Promise.reject(new UpstreamError('Invalid execution id', 400));
      }
      return get(`/executions/${encodeURIComponent(id)}?includeData=false`);
    },
    async getWorkflow(id) {
      if (!SAFE_ID.test(id)) {
        return null;
      }
      try {
        return await get(`/workflows/${encodeURIComponent(id)}`);
      } catch {
        return null;
      }
    },
    async findWorkflow(id) {
      if (!SAFE_ID.test(id)) {
        return null;
      }
      try {
        return await get(`/workflows/${encodeURIComponent(id)}`);
      } catch (e) {
        if (e instanceof UpstreamError && e.upstreamStatus === 404) {
          return null;
        }
        throw e;
      }
    },
    listExecutions(opts) {
      return get(`/executions${pageQuery(opts, '&includeData=false')}`);
    },
    listWorkflows(opts) {
      return get(`/workflows${pageQuery(opts)}`);
    },
  };
}

export function n8nExecutionUrl(publicUrl: string | undefined, workflowId: string | null | undefined, executionId: string | null | undefined): string | null {
  if (!publicUrl || !workflowId || !executionId) {
    return null;
  }
  return `${publicUrl}/workflow/${encodeURIComponent(workflowId)}/executions/${encodeURIComponent(executionId)}`;
}
