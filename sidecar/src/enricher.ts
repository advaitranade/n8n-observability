import type { FastifyBaseLogger } from 'fastify';
import type { Store } from './db/index.js';
import { findEmptyResults, type ResultWorkflow } from './emptyResult.js';
import { modelTokensOf } from './cost.js';
import { hasTokenUsage, inspectExecution, tokenCountEstimated } from './inspector.js';
import { UpstreamError, type N8nClient } from './n8n.js';
import { errorEventFromExecution, normalizeN8nExecution } from './normalize.js';
import { extractToolCalls, type HashKey } from './tools.js';
import type { ExecutionRow } from './types.js';
import { extractWebhookPayload } from './webhook.js';
import { waitTimeOf } from './waiting.js';
import { WorkflowCatalog } from './workflows.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface EnricherOptions {
  delayMs: number;
  maxAttempts: number;
  maxPending?: number;
  /** Also fetch the execution with includeData=true and store its webhook request. */
  captureWebhookData?: boolean;
  webhookMaxBodyBytes?: number;
  correlationPaths?: string[][];
  /** Extra field names masked in saved webhook requests (MASK_FIELDS). */
  maskFields?: string[];
  /** Check successful runs for empty AI answers (all workflows) and empty final results (resultWorkflows). */
  emptyResultCheck?: boolean;
  resultWorkflows?: ResultWorkflow[];
  /** Count tokens from the execution data (default true). */
  tokenCountCheck?: boolean;
  /** Read each finished run's data once for its waiting time (default true). */
  waitTimeCheck?: boolean;
  /** Items read per node when working out whether a saved token_count is an estimate (default 50). */
  maxItemsPerNode?: number;
  /** Shared workflow cache; one is created when not given. */
  catalog?: WorkflowCatalog;
  /** Save agents' tool calls for replays, masked and cut at this many bytes (none saved without a hash key). */
  toolCallMaxBytes?: number;
  /** The key for hashes of tool call arguments (loaded from the database). */
  hashKey?: () => Promise<HashKey>;
}

/** What one full read of an execution did. */
export interface InspectResult {
  webhook: 'saved' | 'none' | 'exists' | 'failed' | 'disabled';
  emptyResult: 'checked' | 'skipped' | 'failed';
  errorDetails: boolean;
  /** Whether the saved token_count was found to be an n8n estimate (null: not checked or can't be told). */
  tokensEstimated: boolean | null;
  /** derived: the sidecar saved the run's token total; none: no AI usage in the data; workflow: the workflow sent it; skipped: not looked at. */
  tokenCount: 'derived' | 'none' | 'workflow' | 'skipped';
  /** Waiting time saved from the data (null: not read, or n8n saved no node data). */
  waitMs: number | null;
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
  readonly catalog: WorkflowCatalog;

  constructor(
    private readonly store: Store,
    private readonly n8n: N8nClient,
    private readonly opts: EnricherOptions,
    private readonly log?: FastifyBaseLogger
  ) {
    this.maxPending = opts.maxPending ?? 5000;
    this.catalog = opts.catalog ?? new WorkflowCatalog(n8n);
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
      await this.inspect(executionId, await this.store.upsert(ev));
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

  /** True when a successful run still has to be checked for an empty result. */
  needsEmptyCheck(row: Pick<ExecutionRow, 'status' | 'empty_result'>): boolean {
    return Boolean(this.opts.emptyResultCheck) && row.status === 'success' && row.empty_result === null;
  }

  /**
   * True when the run's token count has not been worked out from its data yet, or the workflow sent one and it
   * is not known yet whether it is an n8n estimate.
   */
  needsTokenCheck(row: Pick<ExecutionRow, 'token_count' | 'token_count_estimated' | 'token_count_source'>): boolean {
    if (this.opts.tokenCountCheck === false) {
      return false;
    }
    if (row.token_count !== null && row.token_count_source !== 'derived') {
      return row.token_count_estimated === null;
    }
    return row.token_count_source === null;
  }

  /** True when the run's execution data was never read (its waiting time is not known yet). */
  /**
   * True for a failed run whose error the Global Error Workflow did not report: with no message at all, or seen
   * only in n8n's trace, which has the message but not n8n's description and code (both part of the group).
   */
  needsErrorDetails(row: Pick<ExecutionRow, 'status' | 'has_error_event' | 'has_trace_event' | 'error_message' | 'error_description' | 'error_code'>): boolean {
    if ((row.status !== 'error' && row.status !== 'crashed') || row.has_error_event) {
      return false;
    }
    return !row.error_message || (row.has_trace_event && row.error_description === null && row.error_code === null);
  }

  needsDataRead(row: Pick<ExecutionRow, 'data_read_at' | 'status'>): boolean {
    return this.opts.waitTimeCheck !== false && row.data_read_at === null && !['running', 'waiting', 'unknown'].includes(row.status);
  }

  /**
   * Reads the finished execution with its data once (only when something needs it) and:
   *  * stores the webhook request that started it (redacted), once per execution;
   *  * checks a successful run for empty AI answers and an empty final result;
   *  * records the error of a failed run that the Global Error Workflow did not report;
   *  * saves the run's token total, or works out whether a token_count the workflow sent is an n8n estimate;
   *  * saves the time it spent waiting (Wait nodes, forms, approvals);
   *  * fills in a missing workflow name while at it.
   * Never throws: a failure here must not affect enrichment or ingestion.
   */
  async inspect(executionId: string, known?: ExecutionRow | null): Promise<InspectResult> {
    const result: InspectResult = {
      webhook: this.opts.captureWebhookData ? 'exists' : 'disabled',
      emptyResult: 'skipped',
      errorDetails: false,
      tokensEstimated: null,
      tokenCount: 'skipped',
      waitMs: null,
    };
    try {
      const row = known ?? (await this.store.getByExecutionId(executionId));
      const needWebhook = Boolean(this.opts.captureWebhookData) && !(await this.store.hasPayload(executionId));
      const needEmpty = row !== null && this.needsEmptyCheck(row);
      const needError = row !== null && this.needsErrorDetails(row);
      const needName = row !== null && !row.workflow_name;
      const needTokens = row !== null && this.needsTokenCheck(row);
      const needData = row !== null && this.needsDataRead(row);
      if (!needWebhook && !needEmpty && !needError && !needTokens && !needData) {
        return result;
      }
      const full = await this.n8n.getExecution(executionId);
      // n8n 3.x returns a run over EXECUTIONS_DATA_MAX_DISPLAY_SIZE without its data: nothing to read or check,
      // and a missing result must not count as an empty one. It is not read again.
      if (full.dataTooLargeToDisplay === true) {
        this.log?.info({ executionId }, 'execution data is over n8n\'s EXECUTIONS_DATA_MAX_DISPLAY_SIZE: not read');
        if (row && row.data_read_at === null) {
          await this.store.saveExecutionData(executionId, null);
          await this.store.markModelTokensRead(executionId);
          await this.store.markToolCallsRead(executionId);
        }
        return result;
      }
      const workflowId = full.workflowId !== undefined && full.workflowId !== null ? String(full.workflowId) : null;
      const wf = isObj(full.workflowData) ? full.workflowData : workflowId ? (await this.catalog.get(workflowId)).wf : null;
      const workflowName = isObj(wf) && typeof wf.name === 'string' ? wf.name : null;

      if (needWebhook) {
        result.webhook = await this.saveWebhook(full, wf);
      }
      if (row && needName && workflowName) {
        const ev = normalizeN8nExecution(full);
        if (ev) {
          await this.store.upsert({ ...ev, workflow_name: workflowName });
        }
      }
      if (row && needEmpty) {
        result.emptyResult = await this.checkEmpty(executionId, full, wf);
      }
      if (row && needError) {
        await this.store.upsert(errorEventFromExecution(full, { ...row, workflow_name: row.workflow_name ?? workflowName }));
        result.errorDetails = true;
      }
      if (row && needTokens) {
        Object.assign(result, await this.checkTokens(executionId, row, full, wf));
      }
      if (row && row.data_read_at === null) {
        await this.saveModelTokens(executionId, full, wf);
        await this.saveToolCalls(executionId, full, wf).catch((err: unknown) =>
          this.log?.warn({ executionId, err: err instanceof Error ? err.message : String(err) }, 'saving tool calls skipped')
        );
        result.waitMs = waitTimeOf(full, wf);
        await this.store.saveExecutionData(executionId, result.waitMs);
      }
    } catch (err) {
      this.log?.warn({ executionId, err: err instanceof Error ? err.message : String(err) }, 'reading execution data skipped');
      if (result.webhook === 'exists' && this.opts.captureWebhookData) {
        result.webhook = 'failed';
      }
      if (result.emptyResult === 'skipped') {
        result.emptyResult = 'failed';
      }
    }
    return result;
  }

  /** Stores the webhook request that started the execution (redacted), once per execution. Never throws. */
  async captureWebhook(executionId: string): Promise<InspectResult['webhook']> {
    if (!this.opts.captureWebhookData) {
      return 'disabled';
    }
    try {
      if (await this.store.hasPayload(executionId)) {
        return 'exists';
      }
      const full = await this.n8n.getExecution(executionId);
      const wf = full.workflowData ?? (typeof full.workflowId === 'string' ? await this.n8n.getWorkflow(full.workflowId) : null);
      return await this.saveWebhook(full, wf);
    } catch (err) {
      this.log?.warn({ executionId, err: err instanceof Error ? err.message : String(err) }, 'webhook data capture skipped');
      return 'failed';
    }
  }

  private async saveWebhook(full: Obj, wf: unknown): Promise<InspectResult['webhook']> {
    try {
      const payload = extractWebhookPayload(full, wf, {
        maxBodyBytes: this.opts.webhookMaxBodyBytes ?? 262_144,
        correlationPaths: this.opts.correlationPaths,
        maskFields: this.opts.maskFields,
      });
      if (!payload) {
        return 'none';
      }
      await this.store.savePayload(payload);
      return 'saved';
    } catch (err) {
      this.log?.warn({ executionId: full.id, err: err instanceof Error ? err.message : String(err) }, 'webhook data capture skipped');
      return 'failed';
    }
  }

  private async checkEmpty(executionId: string, full: Obj, wf: Obj | null): Promise<InspectResult['emptyResult']> {
    if (full.status !== undefined && full.status !== 'success') {
      return 'skipped';
    }
    if (!wf) {
      return 'skipped'; // node types and connections are needed to tell AI steps and the result node apart
    }
    const id = wf.id !== undefined && wf.id !== null ? String(wf.id) : full.workflowId !== undefined ? String(full.workflowId) : null;
    const name = typeof wf.name === 'string' ? wf.name : null;
    const listed = (this.opts.resultWorkflows ?? []).find((r) => r.workflow === id || r.workflow === name);
    const findings = findEmptyResults(full, wf, {
      telemetry: await this.catalog.telemetryNodesOf(wf),
      resultNode: listed ? listed.node : undefined,
    });
    await this.store.saveEmptyResult(executionId, findings);
    if (findings.length) {
      this.log?.info({ executionId, findings }, 'successful run returned an empty result');
    }
    return 'checked';
  }

  /**
   * A count the workflow sent is kept; only whether it is an estimate is worked out. Otherwise the run's total is
   * the drawer's "Total tokens" (each LLM call counted once), or none when no AI step reported usage.
   */
  private async checkTokens(
    executionId: string,
    row: ExecutionRow,
    full: Obj,
    wf: Obj | null
  ): Promise<Pick<InspectResult, 'tokensEstimated' | 'tokenCount'>> {
    const inspection = inspectExecution(full, { maxItemsPerNode: this.opts.maxItemsPerNode ?? 50, n8nUrl: null, workflow: wf });
    if (row.token_count !== null && row.token_count_source !== 'derived') {
      const estimated = tokenCountEstimated(row.token_count, inspection);
      if (estimated !== null) {
        await this.store.saveTokenCountEstimated(executionId, row.token_count, estimated);
      }
      return { tokensEstimated: estimated, tokenCount: 'workflow' };
    }
    const s = inspection.llm_summary;
    // a step that failed before the model answered can still report a total of 0: that is no usage either
    if (!hasTokenUsage(inspection) || s.total_tokens <= 0) {
      await this.store.saveDerivedTokens(executionId, null, false);
      return { tokensEstimated: null, tokenCount: 'none' };
    }
    const saved = await this.store.saveDerivedTokens(executionId, s.total_tokens, s.tokens_estimated);
    // null: the workflow's own count arrived meanwhile and was kept
    return saved ? { tokensEstimated: s.tokens_estimated, tokenCount: 'derived' } : { tokensEstimated: null, tokenCount: 'workflow' };
  }

  /** Saves the tool calls of the run's agents, for replays (masked, hashed, cut at the size limit). Returns how many. */
  private async saveToolCalls(executionId: string, full: Obj, wf: Obj | null): Promise<number> {
    if (!this.opts.hashKey) {
      return 0;
    }
    const runs = extractToolCalls(full, wf, { maskFields: this.opts.maskFields ?? [], maxBytes: this.opts.toolCallMaxBytes ?? 16384, key: await this.opts.hashKey() });
    const workflowId = full.workflowId !== undefined && full.workflowId !== null ? String(full.workflowId) : null;
    await this.store.saveAgentToolRuns(executionId, workflowId, runs);
    return runs.reduce((n, r) => n + r.calls.length, 0);
  }

  /**
   * Saves the tool calls of stored runs read before tool calls were saved, that n8n still has, once each.
   * Sequential, newest first; stops on close().
   */
  async backfillToolCalls(limit = 5000): Promise<{ checked: number; with_calls: number; missing: number; failed: number }> {
    const out = { checked: 0, with_calls: 0, missing: 0, failed: 0 };
    if (!this.n8n.configured || !this.opts.hashKey) {
      return out;
    }
    for (const row of await this.store.needingToolCalls(limit)) {
      if (this.closed) {
        break;
      }
      const id = row.execution_id!;
      try {
        const full = await this.n8n.getExecution(id);
        if (full.dataTooLargeToDisplay === true) {
          await this.store.markToolCallsRead(id);
          continue;
        }
        const workflowId = full.workflowId !== undefined && full.workflowId !== null ? String(full.workflowId) : null;
        const wf = isObj(full.workflowData) ? full.workflowData : workflowId ? (await this.catalog.get(workflowId)).wf : null;
        if ((await this.saveToolCalls(id, full, wf)) > 0) {
          out.with_calls++;
        }
        out.checked++;
      } catch (err) {
        if (err instanceof UpstreamError && err.statusCode === 404) {
          await this.store.markToolCallsRead(id);
          out.missing++;
        } else {
          out.failed++;
          this.log?.warn({ executionId: id, err: err instanceof Error ? err.message : String(err) }, 'tool call backfill skipped');
        }
      }
    }
    return out;
  }

  /** Saves the run's input and output tokens per model, for cost. */
  private async saveModelTokens(executionId: string, full: Obj, wf: Obj | null): Promise<number> {
    const inspection = inspectExecution(full, { maxItemsPerNode: this.opts.maxItemsPerNode ?? 50, n8nUrl: null, workflow: wf });
    const rows = modelTokensOf(inspection);
    await this.store.saveModelTokens(executionId, rows, 'execution');
    return rows.length;
  }

  /**
   * Reads the tokens per model of stored runs that have tokens and were read before cost existed, once each.
   * Runs n8n no longer has keep what their traces gave, and are not asked for again. Sequential; stops on close().
   */
  async backfillModelTokens(limit = 5000): Promise<{ checked: number; with_tokens: number; missing: number; failed: number }> {
    const out = { checked: 0, with_tokens: 0, missing: 0, failed: 0 };
    if (!this.n8n.configured) {
      return out;
    }
    for (const row of await this.store.needingModelTokens(limit)) {
      if (this.closed) {
        break;
      }
      const id = row.execution_id!;
      if (row.data_read_at === null) {
        continue; // its first read saves them
      }
      try {
        const full = await this.n8n.getExecution(id);
        if (full.dataTooLargeToDisplay === true) {
          await this.store.markModelTokensRead(id);
          continue;
        }
        const workflowId = full.workflowId !== undefined && full.workflowId !== null ? String(full.workflowId) : null;
        const wf = isObj(full.workflowData) ? full.workflowData : workflowId ? (await this.catalog.get(workflowId)).wf : null;
        if ((await this.saveModelTokens(id, full, wf)) > 0) {
          out.with_tokens++;
        }
        out.checked++;
      } catch (err) {
        if (err instanceof UpstreamError && err.statusCode === 404) {
          await this.store.markModelTokensRead(id);
          out.missing++;
        } else {
          out.failed++;
          this.log?.warn({ executionId: id, err: err instanceof Error ? err.message : String(err) }, 'model token backfill skipped');
        }
      }
    }
    return out;
  }

  /**
   * Reads the data of stored runs that n8n still has, once each (existing rows, and runs whose enrichment was lost
   * on a restart), for their token count and waiting time. Only those columns change: no empty-result check, no
   * tag changes. Runs n8n no longer has are marked as read, so they are not asked for again. Sequential, newest
   * first; stops on close().
   */
  async backfillExecutionData(limit = 5000): Promise<{ checked: number; counted: number; waiting: number; missing: number; failed: number }> {
    const out = { checked: 0, counted: 0, waiting: 0, missing: 0, failed: 0 };
    if (!this.n8n.configured || (this.opts.tokenCountCheck === false && this.opts.waitTimeCheck === false)) {
      return out;
    }
    for (const row of await this.store.needingDataRead(limit)) {
      if (this.closed) {
        break;
      }
      const id = row.execution_id!;
      try {
        const full = await this.n8n.getExecution(id);
        const workflowId = full.workflowId !== undefined && full.workflowId !== null ? String(full.workflowId) : null;
        const wf = isObj(full.workflowData) ? full.workflowData : workflowId ? (await this.catalog.get(workflowId)).wf : null;
        if (this.needsTokenCheck(row)) {
          const r = await this.checkTokens(id, row, full, wf);
          if (r.tokenCount === 'derived') {
            out.counted++;
          }
        }
        await this.saveModelTokens(id, full, wf);
        const waitMs = waitTimeOf(full, wf);
        await this.store.saveExecutionData(id, waitMs);
        out.checked++;
        if (waitMs) {
          out.waiting++;
        }
      } catch (err) {
        if (err instanceof UpstreamError && err.statusCode === 404) {
          if (row.token_count === null && this.needsTokenCheck(row)) {
            await this.store.saveDerivedTokens(id, null, false);
          }
          await this.store.saveExecutionData(id, null);
          await this.store.markModelTokensRead(id);
          out.missing++;
        } else {
          out.failed++;
          this.log?.warn({ executionId: id, err: err instanceof Error ? err.message : String(err) }, 'execution data backfill skipped');
        }
      }
    }
    return out;
  }

  close(): void {
    this.closed = true;
    for (const t of this.pending.values()) {
      clearTimeout(t);
    }
    this.pending.clear();
  }
}
