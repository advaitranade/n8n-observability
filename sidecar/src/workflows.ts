import type { N8nClient } from './n8n.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** An HTTP Request node posting to the sidecar (the Log Run Telemetry and Global Error Workflow templates). */
const INGEST_URL = /\/ingest\/(?:run|error)\b/;

export interface WorkflowKind {
  id: string | null;
  name: string | null;
  /** Sends run telemetry for other workflows (a sub-workflow that posts to /ingest/*), or listed in TELEMETRY_WORKFLOWS. */
  telemetry: boolean;
  /** Started only by an Error Trigger (a workflow with other triggers too is a normal workflow). */
  errorWorkflow: boolean;
  /** The Telescope Replay workflow: a webhook at the replay path (telescope-replay, or the one in REPLAY_WEBHOOK_URL). */
  replay: boolean;
}

/** Webhook path of the Telescope Replay template. */
export const REPLAY_PATH = 'telescope-replay';

/** The webhook path in an n8n production or test webhook URL (`.../webhook/<path>`), lower case. */
export function webhookPathOf(url: string | undefined): string | null {
  if (!url) {
    return null;
  }
  try {
    const m = /\/webhook(?:-test)?\/(.+?)\/*$/.exec(new URL(url).pathname);
    return m ? decodeURIComponent(m[1]!).toLowerCase() : null;
  } catch {
    return null;
  }
}

function isReplayWebhook(node: Obj, paths: string[]): boolean {
  if (!/\.webhook$/i.test(String(node.type ?? ''))) {
    return false;
  }
  const raw = isObj(node.parameters) && typeof node.parameters.path === 'string' ? node.parameters.path : '';
  const path = raw.replace(/^\/+|\/+$/g, '').toLowerCase();
  return path !== '' && paths.includes(path);
}

export const nodesOf = (wf: unknown): Obj[] => (isObj(wf) ? arr(wf.nodes).filter(isObj) : []);

function isIngestRequest(node: Obj): boolean {
  return /\.httpRequest$/i.test(String(node.type ?? '')) && INGEST_URL.test(JSON.stringify(isObj(node.parameters) ? node.parameters.url ?? '' : ''));
}

/** Telemetry and error workflows are plumbing: their runs are not imported and calls to them are not results. */
export function classifyWorkflow(wf: unknown, telemetryWorkflows: string[] = [], replayPaths: string[] = [REPLAY_PATH]): WorkflowKind {
  const id = isObj(wf) && wf.id !== undefined && wf.id !== null ? String(wf.id) : null;
  const name = isObj(wf) && typeof wf.name === 'string' ? wf.name : null;
  const nodes = nodesOf(wf);
  const types = nodes.map((n) => String(n.type ?? ''));
  const listed = (id !== null && telemetryWorkflows.includes(id)) || (name !== null && telemetryWorkflows.includes(name));
  const subWorkflow = types.some((t) => /\.executeWorkflowTrigger$/i.test(t));
  const triggers = types.filter((t) => /trigger$/i.test(t) || /\.(?:webhook|cron|interval|scheduleTrigger)$/i.test(t));
  return {
    id,
    name,
    telemetry: listed || (subWorkflow && nodes.some(isIngestRequest)),
    errorWorkflow: triggers.length > 0 && triggers.every((t) => /\.errorTrigger$/i.test(t)),
    replay: nodes.some((n) => isReplayWebhook(n, replayPaths)),
  };
}

/** Target of an Execute (Sub-)Workflow node: `{id, name}` from its workflowId parameter (plain id or resource locator). */
export function subWorkflowTarget(node: Obj): { id: string | null; name: string | null } | null {
  if (!/\.executeWorkflow$/i.test(String(node.type ?? ''))) {
    return null;
  }
  const p = isObj(node.parameters) ? node.parameters : {};
  const ref = p.workflowId;
  if (isObj(ref)) {
    const value = ref.value;
    return {
      id: typeof value === 'string' || typeof value === 'number' ? String(value) : null,
      name: typeof ref.cachedResultName === 'string' ? ref.cachedResultName : null,
    };
  }
  return { id: typeof ref === 'string' || typeof ref === 'number' ? String(ref) : null, name: null };
}

/**
 * Names of the nodes in a workflow that only report telemetry: HTTP requests to /ingest/* and calls to a
 * telemetry sub-workflow. `isTelemetryTarget` decides for sub-workflow calls.
 */
export function telemetryNodes(wf: unknown, isTelemetryTarget: (t: { id: string | null; name: string | null }) => boolean): Set<string> {
  const out = new Set<string>();
  for (const node of nodesOf(wf)) {
    const target = subWorkflowTarget(node);
    if (typeof node.name === 'string' && (isIngestRequest(node) || (target && isTelemetryTarget(target)))) {
      out.add(node.name);
    }
  }
  return out;
}

/** Workflow definitions by id, fetched from the n8n API on demand and cached for a few minutes. */
export class WorkflowCatalog {
  private readonly cache = new Map<string, { at: number; wf: Obj | null; kind: WorkflowKind | null }>();

  constructor(
    private readonly n8n: N8nClient,
    private readonly telemetryWorkflows: string[] = [],
    private readonly ttlMs = 600_000,
    private readonly replayPaths: string[] = [REPLAY_PATH]
  ) {}

  async get(id: string): Promise<{ wf: Obj | null; kind: WorkflowKind | null }> {
    const hit = this.cache.get(id);
    if (hit && Date.now() - hit.at < this.ttlMs) {
      return hit;
    }
    const wf = await this.n8n.getWorkflow(id);
    const entry = { at: Date.now(), wf, kind: wf ? this.classify(wf) : null };
    if (this.cache.size > 2000) {
      this.cache.clear();
    }
    this.cache.set(id, entry);
    return entry;
  }

  classify(wf: unknown): WorkflowKind {
    return classifyWorkflow(wf, this.telemetryWorkflows, this.replayPaths);
  }

  /**
   * Whether workflow `id` is a helper (a telemetry or error workflow, the ones the missed-run check skips).
   * null when n8n cannot be asked right now; a workflow n8n does not have is not a helper.
   */
  async isHelper(id: string): Promise<boolean | null> {
    if (this.telemetryWorkflows.includes(id)) {
      return true;
    }
    const hit = this.cache.get(id);
    if (hit && hit.wf && Date.now() - hit.at < this.ttlMs) {
      return isHelperKind(hit.kind);
    }
    if (!this.n8n.findWorkflow) {
      return isHelperKind((await this.get(id)).kind);
    }
    let wf: Obj | null;
    try {
      wf = await this.n8n.findWorkflow(id);
    } catch {
      return null;
    }
    const entry = { at: Date.now(), wf, kind: wf ? this.classify(wf) : null };
    this.cache.set(id, entry);
    return isHelperKind(entry.kind);
  }

  /** Telemetry nodes of `wf`, resolving the sub-workflows it calls (best effort). */
  async telemetryNodesOf(wf: unknown): Promise<Set<string>> {
    const telemetryTargets = new Set<string>();
    for (const node of nodesOf(wf)) {
      const t = subWorkflowTarget(node);
      if (t?.id && !telemetryTargets.has(t.id) && (await this.get(t.id)).kind?.telemetry) {
        telemetryTargets.add(t.id);
      }
    }
    return telemetryNodes(
      wf,
      (t) => (t.id !== null && (telemetryTargets.has(t.id) || this.telemetryWorkflows.includes(t.id))) || (t.name !== null && this.telemetryWorkflows.includes(t.name))
    );
  }
}

/** Telemetry, error and replay workflows: their runs are not results, so they are not saved or counted. */
export const isHelperKind = (kind: WorkflowKind | null | undefined): boolean => Boolean(kind?.telemetry || kind?.errorWorkflow || kind?.replay);

interface HelperRunStore {
  traceOnlyWorkflowIds(): Promise<string[]>;
  deleteTraceOnlyRuns(workflowIds: string[], opts?: { errorMode?: boolean }): Promise<string[]>;
}

interface Log {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

/**
 * Keeps runs of helper workflows (telemetry and error workflows) out of what n8n's traces report, like the
 * missed-run check does. `verdict` decides for a run as it arrives; `sweep` removes stored runs known only from a
 * trace whose workflow turned out to be a helper, and is retried while n8n cannot be asked.
 */
export class HelperRunFilter {
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<{ removed: number; unchecked: number }> | null = null;
  private closed = false;

  constructor(
    private readonly catalog: WorkflowCatalog,
    private readonly store: HelperRunStore,
    private readonly log: Log,
    private readonly opts: { enabled: boolean; retryMs?: number }
  ) {}

  /** true: a helper run, skip it. false: save it. null: n8n cannot be asked now; save it and sweep later. */
  async verdict(workflowId: string | null | undefined, mode: string | null | undefined): Promise<boolean | null> {
    if (mode === 'error') {
      return true;
    }
    if (!workflowId || !this.opts.enabled) {
      return false;
    }
    return this.catalog.isHelper(workflowId);
  }

  /** Sweeps again after `retryMs` (one timer at a time). */
  later(): void {
    if (this.closed || this.timer || !this.opts.enabled) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sweep().catch((err: unknown) => this.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'helper workflow check failed'));
    }, this.opts.retryMs ?? 60_000);
    this.timer.unref?.();
  }

  async sweep(): Promise<{ removed: number; unchecked: number }> {
    this.sweeping ??= this.runSweep().finally(() => (this.sweeping = null));
    return this.sweeping;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  private async runSweep(): Promise<{ removed: number; unchecked: number }> {
    if (!this.opts.enabled) {
      return { removed: 0, unchecked: 0 };
    }
    const helpers: string[] = [];
    let unchecked = 0;
    for (const id of await this.store.traceOnlyWorkflowIds()) {
      const helper = await this.catalog.isHelper(id);
      if (helper === null) {
        unchecked++;
      } else if (helper) {
        helpers.push(id);
      }
    }
    const removed = await this.store.deleteTraceOnlyRuns(helpers, { errorMode: true });
    if (removed.length) {
      this.log.info({ removed: removed.length, workflows: helpers.length }, 'removed trace-only runs of helper workflows');
    }
    if (unchecked) {
      this.log.warn({ workflows: unchecked }, 'n8n API unreachable: helper workflow check retried later');
      this.later();
    }
    return { removed: removed.length, unchecked };
  }
}
