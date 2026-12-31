export class UpstreamError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly upstreamStatus?: number
  ) {
    super(message);
  }
}

export interface N8nClient {
  readonly configured: boolean;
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
}

/** IDs are passed into a URL path; restrict them so a caller cannot traverse to other API routes. */
export const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function createN8nClient(opts: N8nClientOptions): N8nClient {
  const doFetch = opts.fetchImpl ?? fetch;
  const configured = Boolean(opts.baseUrl && opts.apiKey);

  async function get(pathAndQuery: string): Promise<Record<string, unknown>> {
    if (!configured) {
      throw new UpstreamError('n8n API is not configured (set N8N_BASE_URL and N8N_API_KEY)', 503);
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
      throw new UpstreamError(timedOut ? 'n8n API request timed out' : 'n8n API is unreachable', timedOut ? 504 : 502);
    }
    if (res.status === 404) {
      throw new UpstreamError('Execution not found in n8n (it may have been pruned)', 404, 404);
    }
    if (res.status === 401 || res.status === 403) {
      throw new UpstreamError('n8n rejected the API key', 502, res.status);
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
