import type { FastifyBaseLogger } from 'fastify';
import type { Store } from './db/index.js';
import type { Enricher } from './enricher.js';
import { UpstreamError, type N8nClient } from './n8n.js';
import { normalizeN8nExecution } from './normalize.js';
import { isHelperKind, type WorkflowCatalog } from './workflows.js';

/** Empty pages in a row after which paging stops, though n8n still sends a cursor. */
const MAX_EMPTY_PAGES = 20;
/** Where the poller is kept across restarts (sidecar_meta). */
const STATE_KEY = 'missed_run_poll';
/** A warning stays shown this long after it was last seen. */
const WARNING_TTL_MS = 86_400_000;
/** At most this many unfinished parts of the list are remembered. */
const MAX_BACKLOG = 20;
/** Pages of n8n's list one poll reads at most (250 runs each), also when they are all known already. */
const MAX_PAGES_PER_POLL = 400;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface MissedRunOptions {
  /** Time between polls (MISSED_RUN_POLL_SECONDS). */
  intervalMs: number;
  /** How far back the first poll after startup looks. */
  lookbackMs: number;
  /** Most executions read from n8n per poll (MISSED_RUN_MAX_PER_POLL); the rest are read by the next polls. */
  maxPerPoll?: number;
}

export type PollWarningCode = 'deleted_before_read' | 'short_retention' | 'behind' | 'rate_limited' | 'poll_failed';

export interface PollWarning {
  code: PollWarningCode;
  message: string;
  /** When it was last seen. */
  at: number;
}

/** What the poller knows about reading n8n: shown in /api/polling and the panel. */
export interface PollStatus {
  enabled: boolean;
  interval_ms: number;
  last_poll_at: number | null;
  /** Parts of n8n's list still to be read (more runs than one poll reads). */
  backlog: number;
  /** n8n's oldest saved run, when the list was read to its end. */
  n8n_oldest_run_at: number | null;
  /** About how long n8n keeps runs, when it is seen deleting them (null: not known). */
  n8n_keeps_ms: number | null;
  warnings: PollWarning[];
}

interface Segment {
  /** n8n's cursor of the page where reading stopped (null: the first page). */
  cursor: string | null;
  /** Read down to runs that started then. */
  cutoff: number;
}

interface SavedState {
  last_poll_at: number | null;
  backlog: Segment[];
  warnings: PollWarning[];
  n8n_oldest_run_at: number | null;
  n8n_keeps_ms: number | null;
}

const hours = (ms: number) => (ms >= 7_200_000 ? `${Math.round(ms / 3_600_000)} hours` : `${Math.max(1, Math.round(ms / 60_000))} minutes`);
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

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
  /** The poll stopped at MISSED_RUN_MAX_PER_POLL; the next polls read on. */
  capped?: boolean;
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
  private backlog: Segment[] = [];
  private warnings = new Map<PollWarningCode, PollWarning>();
  private oldestRunAt: number | null = null;
  private keepsMs: number | null = null;
  private loaded = false;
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
      for (const w of this.status().warnings.filter((x) => x.at >= Date.now() - this.opts.intervalMs)) {
        this.log?.warn({ code: w.code }, w.message);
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

  /** What the poller knows now: warnings older than a day are dropped. */
  status(now = Date.now()): PollStatus {
    for (const [code, w] of this.warnings) {
      if (now - w.at > WARNING_TTL_MS) {
        this.warnings.delete(code);
      }
    }
    return {
      enabled: this.enabled,
      interval_ms: this.opts.intervalMs,
      last_poll_at: this.lastPollAt,
      backlog: this.backlog.length,
      n8n_oldest_run_at: this.oldestRunAt,
      n8n_keeps_ms: this.keepsMs,
      warnings: [...this.warnings.values()].sort((a, b) => b.at - a.at),
    };
  }

  private warn(code: PollWarningCode, message: string, now: number): void {
    this.warnings.set(code, { code, message, at: now });
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    try {
      const raw = await this.store.getMeta(STATE_KEY);
      const st = raw ? (JSON.parse(raw) as Partial<SavedState>) : null;
      if (st) {
        this.lastPollAt = typeof st.last_poll_at === 'number' ? st.last_poll_at : null;
        this.backlog = Array.isArray(st.backlog)
          ? st.backlog.filter((b) => (typeof b?.cursor === 'string' || b?.cursor === null) && typeof b?.cutoff === 'number').slice(0, MAX_BACKLOG)
          : [];
        this.oldestRunAt = typeof st.n8n_oldest_run_at === 'number' ? st.n8n_oldest_run_at : null;
        this.keepsMs = typeof st.n8n_keeps_ms === 'number' ? st.n8n_keeps_ms : null;
        for (const w of Array.isArray(st.warnings) ? st.warnings : []) {
          if (w && typeof w.code === 'string' && typeof w.message === 'string' && typeof w.at === 'number') {
            this.warnings.set(w.code, w);
          }
        }
      }
    } catch (err) {
      this.log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'saved poll state not read: starting from the lookback window');
    }
  }

  private async save(): Promise<void> {
    const st: SavedState = {
      last_poll_at: this.lastPollAt,
      backlog: this.backlog,
      warnings: [...this.warnings.values()],
      n8n_oldest_run_at: this.oldestRunAt,
      n8n_keeps_ms: this.keepsMs,
    };
    await this.store.setMeta(STATE_KEY, JSON.stringify(st)).catch((err: unknown) => this.log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'poll state not saved'));
  }

  private async poll(now: number): Promise<MissedRunResult> {
    await this.load();
    try {
      const r = await this.pollWindow(now);
      this.warnings.delete('poll_failed');
      return r;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.warn(
        err instanceof UpstreamError && err.upstreamStatus === 429 ? 'rate_limited' : 'poll_failed',
        `Reading n8n failed: ${message}. Runs are read by the next poll while n8n still has them.`,
        now
      );
      await this.save();
      throw err;
    } finally {
      const rl = this.n8n.rateLimit?.();
      if (rl && rl.lastLimitedAt !== null && rl.lastLimitedAt >= now - this.opts.intervalMs) {
        this.warn('rate_limited', `n8n's API rate limit slowed the sidecar down (${rl.limited} times since it started). It waits and retries; if this keeps happening, poll less often or raise the limit for this API key.`, now);
      }
    }
  }

  private async pollWindow(now: number): Promise<MissedRunResult> {
    const result: MissedRunResult = { scanned: 0, imported: 0, known: 0, skippedManual: 0, skippedTelemetry: 0, unfinished: 0 };
    // overlap: a run that started before the previous poll may have finished since
    const overlap = Math.max(2 * this.opts.intervalMs, 900_000);
    // After a restart, read on from where the last poll got to (however long ago); only a first start uses the lookback.
    const prev = this.lastPollAt;
    let cutoff = prev === null ? now - this.opts.lookbackMs : prev - overlap;
    // a part left unread from the top of the list is read by this poll's first pass, down to its older cutoff
    for (const seg of this.backlog.filter((b) => b.cursor === null)) {
      cutoff = Math.min(cutoff, seg.cutoff);
    }
    const segments = this.backlog.filter((b) => b.cursor !== null);
    this.backlog = [];
    // only runs the sidecar does not have yet count: re-reading known ones costs no calls per run
    const budget = { left: this.opts.maxPerPoll ?? 2000, pages: MAX_PAGES_PER_POLL };
    const scannedIds = new Set<string>();

    const first = await this.scan(null, cutoff, budget, result, now, scannedIds);
    if (first.stopped) {
      this.backlog.push({ cursor: first.cursor, cutoff });
    }
    if (first.endedAt !== null) {
      await this.checkRetention(first.endedAt, prev, now);
    }
    // read on in the parts earlier polls did not finish
    const kept: Segment[] = [];
    for (const [i, seg] of segments.entries()) {
      if (budget.left <= 0 || budget.pages <= 0 || this.stopped) {
        kept.push(seg);
        continue;
      }
      try {
        const r = await this.scan(seg.cursor, seg.cutoff, budget, result, now, scannedIds);
        if (r.stopped) {
          kept.push({ cursor: r.cursor, cutoff: seg.cutoff });
        }
        if (r.endedAt !== null) {
          await this.checkRetention(r.endedAt, prev, now);
        }
      } catch (err) {
        if (err instanceof UpstreamError && err.upstreamStatus === 400) {
          this.log?.warn({ cutoff: seg.cutoff }, 'n8n no longer accepts a saved list position: that part is not read');
          continue;
        }
        // keep this part and the ones not reached yet for the next poll
        this.backlog = [...this.backlog, ...kept, ...segments.slice(i)].slice(0, MAX_BACKLOG);
        throw err;
      }
    }
    this.backlog = [...this.backlog, ...kept].slice(0, MAX_BACKLOG);
    result.capped = this.backlog.length > 0;
    if (result.capped) {
      this.warn(
        'behind',
        `More runs than one poll reads (MISSED_RUN_MAX_PER_POLL = ${this.opts.maxPerPoll ?? 2000}): the sidecar is catching up over the next polls. If this lasts, older runs may be deleted from n8n before they are read: raise MISSED_RUN_MAX_PER_POLL or poll more often.`,
        now
      );
    } else {
      this.warnings.delete('behind');
    }
    await this.recheckPending(result, now, scannedIds);
    this.lastPollAt = now;
    await this.save();
    return result;
  }

  /**
   * Reads n8n's list newest first from a cursor down to runs that started at the cutoff, until the budget of new
   * runs is used. stopped: the budget ran out; cursor is the page to read again from (known runs are skipped).
   * endedAt: the oldest run's start when the list ran out before the cutoff (n8n has nothing older).
   */
  private async scan(
    startCursor: string | null,
    cutoff: number,
    budget: { left: number; pages: number },
    result: MissedRunResult,
    now: number,
    scannedIds: Set<string>
  ): Promise<{ stopped: boolean; cursor: string | null; endedAt: number | null }> {
    let cursor = startCursor;
    let emptyPages = 0;
    let oldest: number | null = null;
    for (;;) {
      if (budget.left <= 0 || budget.pages <= 0 || this.stopped) {
        return { stopped: true, cursor, endedAt: null };
      }
      budget.pages--;
      const body = await this.n8n.listExecutions({ limit: 250, cursor });
      const page = Array.isArray(body.data) ? body.data.filter(isObj) : [];
      const rows: Obj[] = [];
      let reachedCutoff = false;
      for (const raw of page) {
        const startedAt = Date.parse(String(raw.startedAt ?? raw.createdAt ?? ''));
        if (Number.isFinite(startedAt) && startedAt < cutoff) {
          reachedCutoff = true; // newest first
          break;
        }
        if (Number.isFinite(startedAt)) {
          oldest = oldest === null ? startedAt : Math.min(oldest, startedAt);
        }
        rows.push(raw);
      }
      const idOf = (r: Obj) => (r.id === undefined || r.id === null ? '' : String(r.id));
      const known = await this.store.knownExecutionIds(rows.map(idOf).filter(Boolean));
      const take: Obj[] = [];
      let full = false;
      for (const raw of rows) {
        if (!known.has(idOf(raw))) {
          if (budget.left <= 0) {
            full = true;
            break;
          }
          budget.left--;
        }
        take.push(raw);
      }
      result.scanned += take.length;
      take.forEach((r) => scannedIds.add(idOf(r)));
      await this.consider(take, result, now);
      if (full) {
        return { stopped: true, cursor, endedAt: null };
      }
      if (reachedCutoff) {
        return { stopped: false, cursor: null, endedAt: null };
      }
      const next = typeof body.nextCursor === 'string' && body.nextCursor ? body.nextCursor : null;
      // n8n 3.x can return an empty page that still has a nextCursor: keep going, but not forever.
      emptyPages = page.length === 0 ? emptyPages + 1 : 0;
      if (!next || emptyPages >= MAX_EMPTY_PAGES) {
        // an empty n8n (or one that saves no runs) says nothing about how long it keeps them
        return { stopped: false, cursor: null, endedAt: emptyPages >= MAX_EMPTY_PAGES ? null : oldest };
      }
      cursor = next;
    }
  }

  /**
   * n8n's list ran out before the cutoff: n8n has no runs older than oldestAt. When the sidecar holds older runs,
   * n8n deleted them, so it keeps runs for about now - oldestAt. Warns when that is short for the poll interval,
   * and when runs that started after the previous poll may already be gone.
   */
  private async checkRetention(oldestAt: number, prev: number | null, now: number): Promise<void> {
    this.oldestRunAt = oldestAt;
    if (!(await this.store.hasRunBefore(oldestAt - 60_000))) {
      return; // nothing older was ever seen: a young n8n, or the sidecar is new
    }
    const keeps = Math.max(0, now - oldestAt);
    this.keepsMs = keeps;
    if (prev !== null && oldestAt > prev + 60_000) {
      this.warn(
        'deleted_before_read',
        `n8n no longer has runs that started before ${iso(oldestAt)}, but the sidecar last read n8n at ${iso(prev)}: runs that started in between may have been deleted before the sidecar read them. Poll more often (MISSED_RUN_POLL_SECONDS) or keep runs longer in n8n.`,
        now
      );
    } else if (keeps < 3 * this.opts.intervalMs) {
      this.warn(
        'short_retention',
        `n8n keeps runs for only about ${hours(keeps)} (it deletes the oldest by age or by count), and the sidecar reads every ${hours(this.opts.intervalMs)}: runs may be deleted before they are read. Poll more often (MISSED_RUN_POLL_SECONDS) or keep more runs in n8n.`,
        now
      );
    } else {
      this.warnings.delete('short_retention');
    }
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
    if (raw.mode === 'error' || isHelperKind(kind)) {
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
