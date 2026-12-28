import type { FastifyBaseLogger } from 'fastify';
import type { Store } from './db/index.js';
import { UpstreamError, type N8nClient } from './n8n.js';
import { normalizeN8nExecution } from './normalize.js';
import { extractWebhookPayload } from './webhook.js';

export interface EnricherOptions {
  delayMs: number;
  maxAttempts: number;
  maxPending?: number;
  /** Also fetch the execution with includeData=true and store its webhook request. */
  captureWebhookData?: boolean;
  webhookMaxBodyBytes?: number;
}

/**
 * Neither the Error Trigger payload nor a telemetry sub-workflow call knows when the execution started
 * or how long it ran. Shortly after an event arrives, fetch the execution's metadata from the n8n API
 * (no node data) and back-fill duration, start/stop time and the final status. Retries with linear
 * backoff while the execution is still running. Best effort: failures are logged and dropped.
 */
export class Enricher {
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly maxPending: number;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly n8n: N8nClient,
    private readonly opts: EnricherOptions,
    private readonly log?: FastifyBaseLogger
  ) {
    this.maxPending = opts.maxPending ?? 5000;
  }

  get enabled(): boolean {
    return this.n8n.configured && this.opts.delayMs > 0 && !this.closed;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  schedule(executionId: string, attempt = 1): void {
    if (!this.enabled || (attempt === 1 && this.pending.has(executionId))) {
      return;
    }
    if (attempt === 1 && this.pending.size >= this.maxPending) {
      this.log?.warn({ executionId }, 'enrichment queue full, skipping');
      return;
    }
    const timer = setTimeout(() => void this.run(executionId, attempt), this.opts.delayMs * attempt);
    timer.unref();
    this.pending.set(executionId, timer);
  }

  private async run(executionId: string, attempt: number): Promise<void> {
    this.pending.delete(executionId);
    if (this.closed) {
      return;
    }
    try {
      const meta = await this.n8n.getExecutionMeta(executionId);
      const ev = normalizeN8nExecution(meta);
      if (!ev) {
        if (attempt < this.opts.maxAttempts) {
          this.schedule(executionId, attempt + 1);
        }
        return;
      }
      await this.store.upsert(ev);
      await this.captureWebhook(executionId);
    } catch (err) {
      const status = err instanceof UpstreamError ? err.statusCode : 0;
      // 404: execution not saved or already pruned. 4xx: don't retry. 5xx/network: retry.
      if (status >= 500 && attempt < this.opts.maxAttempts) {
        this.schedule(executionId, attempt + 1);
        return;
      }
      if (status !== 404) {
        this.log?.warn({ executionId, err: err instanceof Error ? err.message : String(err) }, 'execution enrichment failed');
      }
    }
  }

  /**
   * Stores the webhook request that started the execution (redacted), once per execution.
   * Never throws: a failure here must not affect enrichment or ingestion.
   */
  async captureWebhook(executionId: string): Promise<'saved' | 'none' | 'exists' | 'failed' | 'disabled'> {
    if (!this.opts.captureWebhookData) {
      return 'disabled';
    }
    try {
      if (await this.store.hasPayload(executionId)) {
        return 'exists';
      }
      const full = await this.n8n.getExecution(executionId);
      const wf = full.workflowData ?? (typeof full.workflowId === 'string' ? await this.n8n.getWorkflow(full.workflowId) : null);
      const payload = extractWebhookPayload(full, wf, { maxBodyBytes: this.opts.webhookMaxBodyBytes ?? 262_144 });
      if (!payload) {
        return 'none';
      }
      await this.store.savePayload(payload);
      return 'saved';
    } catch (err) {
      this.log?.warn({ executionId, err: err instanceof Error ? err.message : String(err) }, 'webhook data capture skipped');
      return 'failed';
    }
  }

  close(): void {
    this.closed = true;
    for (const t of this.pending.values()) {
      clearTimeout(t);
    }
    this.pending.clear();
  }
}
