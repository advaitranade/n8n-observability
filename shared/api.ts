import type {
  BlindItems,
  PollingStatus,
  ComparisonCost,
  CostReport,
  CostSummary,
  PriceRefreshResult,
  Comparison,
  ComparisonCase,
  ComparisonPlan,
  ComparisonScore,
  JudgePlan,
  ComparisonVariant,
  ExecutionList,
  ExecutionQuery,
  Inspection,
  Replay,
  ReplayRequest,
  ReplaySource,
  ReplayStatus,
  ToolKind,
  Review,
  ReviewInput,
  Stats,
  WebhookPayload,
} from './types';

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

  private get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.request<T>('GET', path, undefined, signal);
  }

  /** Marks an error group fixed (its next failure reopens it and sends an alert, if set up), or open again. */
  setGroupFixed(
    errorSignature: string,
    failedNode: string | null,
    fixed: boolean
  ): Promise<{ status: 'open' | 'fixed'; fixed_at: number | null }> {
    return this.request('PUT', '/api/error-groups/state', {
      error_signature: errorSignature,
      failed_node: failedNode,
      fixed,
    });
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.opts.readToken) {
      headers['X-Read-Token'] = this.opts.readToken;
    }
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        signal,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') {
        throw e;
      }
      throw new SidecarError(
        `Cannot reach the telemetry sidecar at ${this.baseUrl}. Check the panel's "Sidecar URL" option and the sidecar's CORS_ORIGINS.`,
        0
      );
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

  async reviews(executionId: string, signal?: AbortSignal): Promise<Review[]> {
    const res = await this.get<{ items?: Review[] }>(
      `/api/executions/${encodeURIComponent(executionId)}/reviews`,
      signal
    );
    return Array.isArray(res.items) ? res.items : [];
  }

  saveReview(executionId: string, review: ReviewInput): Promise<Review> {
    return this.request('PUT', `/api/executions/${encodeURIComponent(executionId)}/reviews`, review);
  }

  async deleteReview(executionId: string, nodeName: string, runIndex: number): Promise<void> {
    await this.request(
      'DELETE',
      `/api/executions/${encodeURIComponent(executionId)}/reviews${buildQueryString({ node_name: nodeName, run_index: runIndex })}`
    );
  }

  /** Whether replay is set up on the sidecar, and why not. */
  replayStatus(signal?: AbortSignal): Promise<ReplayStatus> {
    return this.get('/api/replay/status', signal);
  }

  /** The prompt, model and tools of one AI step, to fill the replay form. */
  replaySource(executionId: string, nodeName: string, runIndex: number, signal?: AbortSignal): Promise<ReplaySource> {
    return this.get(
      `/api/executions/${encodeURIComponent(executionId)}/replay-source${buildQueryString({ node_name: nodeName, run_index: runIndex })}`,
      signal
    );
  }

  /**
   * Sends the prompt to the model through the Telescope Replay webhook: one call, or for an agent with saved tool
   * calls several, each tool call answered from the saved responses (no tool is run).
   */
  replay(req: ReplayRequest): Promise<Replay> {
    return this.request('POST', '/api/replay', req);
  }

  async replays(executionId: string, nodeName: string, runIndex: number, signal?: AbortSignal): Promise<Replay[]> {
    const res = await this.get<{ items?: Replay[] }>(
      `/api/executions/${encodeURIComponent(executionId)}/replays${buildQueryString({ node_name: nodeName, run_index: runIndex })}`,
      signal
    );
    return Array.isArray(res.items) ? res.items : [];
  }

  /** Every review, newest first: the answers a comparison can be made of. */
  async allReviews(signal?: AbortSignal): Promise<Review[]> {
    const res = await this.get<{ items?: Review[] }>('/api/reviews?limit=500', signal);
    return Array.isArray(res.items) ? res.items : [];
  }

  /** How many model calls a comparison would make, and which answers can be replayed. Calls nothing. */
  planComparison(cases: ComparisonCase[], variants: ComparisonVariant[], baseline = true): Promise<ComparisonPlan> {
    return this.request('POST', '/api/comparisons/plan', { cases, variants, baseline });
  }

  /** Starts a comparison; confirmCalls must be the number of calls the user agreed to. */
  startComparison(
    name: string,
    cases: ComparisonCase[],
    variants: ComparisonVariant[],
    confirmCalls: number,
    baseline = true
  ): Promise<Comparison> {
    return this.request('POST', '/api/comparisons', {
      ...(name.trim() ? { name: name.trim() } : {}),
      cases,
      variants,
      baseline,
      confirm_calls: confirmCalls,
    });
  }

  /** Labels a workflow's tool read or write for replays; null goes back to the automatic label. */
  setToolKind(
    workflowId: string,
    toolName: string,
    kind: ToolKind | null
  ): Promise<{ name: string; kind: ToolKind | null; kind_source: 'auto' | 'yours' }> {
    return this.request(
      'PUT',
      `/api/workflows/${encodeURIComponent(workflowId)}/tools/${encodeURIComponent(toolName)}/kind`,
      { kind }
    );
  }

  async comparisons(signal?: AbortSignal): Promise<Comparison[]> {
    const res = await this.get<{ items?: Comparison[] }>('/api/comparisons', signal);
    return Array.isArray(res.items) ? res.items : [];
  }

  comparison(id: string, signal?: AbortSignal): Promise<Comparison> {
    return this.get(`/api/comparisons/${encodeURIComponent(id)}`, signal);
  }

  polling(signal?: AbortSignal): Promise<PollingStatus> {
    return this.get('/api/polling', signal);
  }

  cost(q: Pick<ExecutionQuery, 'from' | 'to' | 'workflow'>, signal?: AbortSignal): Promise<CostReport> {
    return this.get(`/api/cost${buildQueryString({ ...q })}`, signal);
  }

  /** Downloads the automatic prices now (needs READ_TOKEN on the sidecar). */
  refreshPrices(): Promise<PriceRefreshResult> {
    return this.request('POST', '/api/prices/refresh');
  }

  executionCost(executionId: string, signal?: AbortSignal): Promise<CostSummary> {
    return this.get(`/api/executions/${encodeURIComponent(executionId)}/cost`, signal);
  }

  comparisonCost(id: string, signal?: AbortSignal): Promise<ComparisonCost> {
    return this.get(`/api/comparisons/${encodeURIComponent(id)}/cost`, signal);
  }

  score(id: string, signal?: AbortSignal): Promise<ComparisonScore> {
    return this.get(`/api/comparisons/${encodeURIComponent(id)}/score`, signal);
  }

  blind(id: string, signal?: AbortSignal): Promise<BlindItems> {
    return this.get(`/api/comparisons/${encodeURIComponent(id)}/blind`, signal);
  }

  async rateBlind(id: string, token: string, rating: 'good' | 'bad' | null): Promise<void> {
    await this.request('PUT', `/api/comparisons/${encodeURIComponent(id)}/blind`, { token, rating });
  }

  /** How many model calls the AI judge would make. Calls nothing. */
  planJudge(id: string, provider: string, model: string): Promise<JudgePlan> {
    return this.request('POST', `/api/comparisons/${encodeURIComponent(id)}/judge/plan`, { provider, model });
  }

  async startJudge(id: string, provider: string, model: string, confirmCalls: number): Promise<void> {
    await this.request('POST', `/api/comparisons/${encodeURIComponent(id)}/judge`, {
      provider,
      model,
      confirm_calls: confirmCalls,
    });
  }

  async deleteComparison(id: string): Promise<void> {
    await this.request('DELETE', `/api/comparisons/${encodeURIComponent(id)}`);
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
