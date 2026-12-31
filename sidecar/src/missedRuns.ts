import type { FastifyBaseLogger } from 'fastify';
import type { Store } from './db/index.js';
import type { Enricher } from './enricher.js';
import { UpstreamError, type N8nClient } from './n8n.js';
import { normalizeN8nExecution } from './normalize.js';
import type { WorkflowCatalog } from './workflows.js';

/** Empty pages in a row after which paging stops, though n8n still sends a cursor. */
const MAX_EMPTY_PAGES = 20;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface MissedRunOptions {
  /** Time between polls (MISSED_RUN_POLL_SECONDS). */
  intervalMs: number;
  /** How far back the first poll after startup looks. */
  lookbackMs: number;
  /** Most executions read from n8n per poll. */
  maxPerPoll?: number;
}

export interface MissedRunResult {
  scanned: number;
  imported: number;
  /** Already stored (reported by the workflow, or imported earlier). */
  known: number;
  skippedManual: number;
  /** Runs of telemetry and error workflows. */
  skippedTelemetry: number;
  /** Still running: looked at again by the next polls. */
  unfinished: number;
}

const FINISHED = new Set(['success', 'error', 'crashed', 'canceled']);

/**
 * Finds production runs that finished without reporting to the sidecar (no Log Run Telemetry call, no Error
 * Trigger: a workflow without the call, a branch that skipped it, a crash) and imports them from the n8n API.
 * Each poll reads executions newest first back to the previous poll (with overlap); runs still going are
 * remembered and looked up again until they finish. Manual runs and the telemetry and error workflows are
 * skipped. Stored execution ids are never imported twice.
 */
export class MissedRunPoller {
  private timer: NodeJS.Timeout | undefined;
  private lastPollAt: number | null = null;
  /** Unfinished execution id -> when first seen. */
  private readonly pending = new Map<string, number>();
  private running: Promise<MissedRunResult> | null = null;
  private stopped = false;

  constructor(
    private readonly store: Store,
    private readonly n8n: N8nClient,
    private readonly catalog: WorkflowCatalog,
    private readonly enricher: Enricher,
    private readonly opts: MissedRunOptions,
    private readonly log?: FastifyBaseLogger
  ) {}

  get enabled(): boolean {
    return this.n8n.configured && this.opts.intervalMs > 0;
  }

  start(): void {
    if (!this.enabled || this.timer) {
      return;
    }
    this.stopped = false;
    const tick = async () => {
      try {
        const r = await this.pollOnce();
        if (r.imported) {
          this.log?.info(r, 'imported runs that did not report to the sidecar');
        }
      } catch (err) {
        this.log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'missed run poll failed');
      }
      if (!this.stopped) {
        this.timer = setTimeout(() => void tick(), this.opts.intervalMs);
        this.timer.unref();
      }
    };
    this.timer = setTimeout(() => void tick(), this.opts.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** One poll; concurrent calls share the poll in progress. */
  pollOnce(now = Date.now()): Promise<MissedRunResult> {
    this.running ??= this.poll(now).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async poll(now: number): Promise<MissedRunResult> {
    const result: MissedRunResult = { scanned: 0, imported: 0, known: 0, skippedManual: 0, skippedTelemetry: 0, unfinished: 0 };
    // overlap: a run that started before the previous poll may have finished since
    const overlap = Math.max(2 * this.opts.intervalMs, 900_000);
    const cutoff = this.lastPollAt === null ? now - this.opts.lookbackMs : Math.max(now - this.opts.lookbackMs, this.lastPollAt - overlap);
    const maxPerPoll = this.opts.maxPerPoll ?? 2000;

    const scannedIds = new Set<string>();
    let cursor: string | null = null;
    let emptyPages = 0;
    let reachedCutoff = false;
    while (!reachedCutoff && result.scanned < maxPerPoll && !this.stopped) {
      const body = await this.n8n.listExecutions({ limit: 250, cursor });
      const page = Array.isArray(body.data) ? body.data.filter(isObj) : [];
      const candidates: Obj[] = [];
      for (const raw of page) {
        const startedAt = Date.parse(String(raw.startedAt ?? raw.createdAt ?? ''));
        if (Number.isFinite(startedAt) && startedAt < cutoff) {
          reachedCutoff = true; // newest first
          break;
        }
        result.scanned++;
        candidates.push(raw);
      }
      candidates.forEach((r) => scannedIds.add(String(r.id ?? '')));
      await this.consider(candidates, result, now);
      cursor = typeof body.nextCursor === 'string' && body.nextCursor ? body.nextCursor : null;
      // n8n 3.x can return an empty page that still has a nextCursor: keep going, but not forever.
      emptyPages = page.length === 0 ? emptyPages + 1 : 0;
      if (!cursor || emptyPages >= MAX_EMPTY_PAGES) {
        break;
      }
    }
    await this.recheckPending(result, now, scannedIds);
    this.lastPollAt = now;
    return result;
  }

  private async consider(raws: Obj[], result: MissedRunResult, now: number): Promise<void> {
    const ids = raws.map((r) => (r.id === undefined || r.id === null ? '' : String(r.id))).filter(Boolean);
    const known = await this.store.knownExecutionIds(ids);
    for (const raw of raws) {
      const id = raw.id === undefined || raw.id === null ? '' : String(raw.id);
      if (!id) {
        continue;
      }
      if (known.has(id)) {
        result.known++;
        this.pending.delete(id);
        continue;
      }
      if (raw.mode === 'manual') {
        result.skippedManual++;
        continue;
      }
      const status = typeof raw.status === 'string' ? raw.status : raw.finished === true ? 'success' : '';
      if (!FINISHED.has(status)) {
        if (!this.pending.has(id)) {
          this.pending.set(id, now);
        }
        result.unfinished++;
        continue;
      }
      await this.importRun(raw, result);
    }
  }

  private async importRun(raw: Obj, result: MissedRunResult): Promise<void> {
    const id = String(raw.id);
    this.pending.delete(id);
    const workflowId = raw.workflowId !== undefined && raw.workflowId !== null ? String(raw.workflowId) : null;
    const kind = workflowId ? (await this.catalog.get(workflowId)).kind : null;
    if (raw.mode === 'error' || kind?.telemetry || kind?.errorWorkflow) {
      result.skippedTelemetry++;
      return;
    }
    const ev = normalizeN8nExecution(raw);
    if (!ev) {
      return;
    }
    // re-check right before writing: the run may have reported while this poll was reading n8n
    if ((await this.store.knownExecutionIds([id])).has(id)) {
      result.known++;
      return;
    }
    const row = await this.store.upsert({ ...ev, workflow_name: kind?.name ?? null });
    result.imported++;
    await this.enricher.inspect(id, row);
  }

  /** Runs that were still going in an earlier poll and are now older than the window: look them up one by one. */
  private async recheckPending(result: MissedRunResult, now: number, scannedIds: Set<string>): Promise<void> {
    let budget = 200;
    for (const [id, firstSeen] of [...this.pending]) {
      if (scannedIds.has(id)) {
        continue; // seen in this poll's window already
      }
      if (budget-- <= 0 || this.stopped) {
        break;
      }
      if (now - firstSeen > this.opts.lookbackMs) {
        this.pending.delete(id); // a run going for longer than the window is left to the next startup
        continue;
      }
      try {
        const raw = await this.n8n.getExecutionMeta(id);
        const status = typeof raw.status === 'string' ? raw.status : raw.finished === true ? 'success' : '';
        if (!FINISHED.has(status)) {
          continue;
        }
        if ((await this.store.knownExecutionIds([id])).has(id)) {
          this.pending.delete(id);
          result.known++;
          continue;
        }
        await this.importRun(raw, result);
      } catch (err) {
        if (err instanceof UpstreamError && err.statusCode === 404) {
          this.pending.delete(id); // deleted, or not saved
        }
      }
    }
  }

  get pendingCount(): number {
    return this.pending.size;
  }
}
