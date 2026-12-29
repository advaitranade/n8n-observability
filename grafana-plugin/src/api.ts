import type { ExecutionList, ExecutionQuery, Inspection, Stats, WebhookPayload } from './types';

export class SidecarError extends Error {
  constructor(
    message: string,
    public readonly status: number
  ) {
    super(message);
  }
}

export interface SidecarClientOptions {
  baseUrl: string;
  readToken?: string;
  fetchImpl?: typeof fetch;
}

export function buildQueryString(q: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null || v === '') {
      continue;
    }
    if (Array.isArray(v)) {
      if (v.length) {
        params.set(k, v.join(','));
      }
      continue;
    }
    params.set(k, String(v));
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

/**
 * Talks to the telemetry sidecar. The n8n API key lives only in the sidecar; the browser only ever
 * sees the sidecar's read API (optionally protected by READ_TOKEN).
 */
export class SidecarClient {
  private readonly baseUrl: string;
  private readonly doFetch: typeof fetch;

  constructor(private readonly opts: SidecarClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.doFetch = opts.fetchImpl ?? ((...args) => fetch(...args));
  }

  private async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.opts.readToken) {
      headers['X-Read-Token'] = this.opts.readToken;
    }
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}${path}`, { headers, signal });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') {
        throw e;
      }
      throw new SidecarError(`Cannot reach the telemetry sidecar at ${this.baseUrl}. Check the panel's "Sidecar URL" option and the sidecar's CORS_ORIGINS.`, 0);
    }
    if (!res.ok) {
      let message = `Sidecar responded with HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { message?: string; error?: string };
        message = body.message ?? body.error ?? message;
      } catch {
        // ignore non-JSON error bodies
      }
      throw new SidecarError(message, res.status);
    }
    return (await res.json()) as T;
  }

  executions(q: ExecutionQuery, signal?: AbortSignal): Promise<ExecutionList> {
    const { failed_node, ...rest } = q;
    let qs = buildQueryString({ ...rest });
    if (failed_node !== undefined) {
      // an empty value selects executions without a failed node, so it is sent even when null
      qs += `${qs ? '&' : '?'}failed_node=${encodeURIComponent(failed_node ?? '')}`;
    }
    return this.get(`/api/executions${qs}`, signal);
  }

  stats(q: Pick<ExecutionQuery, 'from' | 'to' | 'workflow'>, signal?: AbortSignal): Promise<Stats> {
    return this.get(`/api/stats${buildQueryString({ ...q })}`, signal);
  }

  inspect(executionId: string, signal?: AbortSignal): Promise<Inspection> {
    return this.get(`/api/n8n/execution/${encodeURIComponent(executionId)}`, signal);
  }

  /** The stored webhook request of an execution, or null when none was captured. */
  async webhook(executionId: string, signal?: AbortSignal): Promise<WebhookPayload | null> {
    try {
      return await this.get<WebhookPayload>(`/api/executions/${encodeURIComponent(executionId)}/webhook`, signal);
    } catch (e) {
      if (e instanceof SidecarError && e.status === 404) {
        return null;
      }
      throw e;
    }
  }
}
