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
}

export const nodesOf = (wf: unknown): Obj[] => (isObj(wf) ? arr(wf.nodes).filter(isObj) : []);

function isIngestRequest(node: Obj): boolean {
  return /\.httpRequest$/i.test(String(node.type ?? '')) && INGEST_URL.test(JSON.stringify(isObj(node.parameters) ? node.parameters.url ?? '' : ''));
}

/** Telemetry and error workflows are plumbing: their runs are not imported and calls to them are not results. */
export function classifyWorkflow(wf: unknown, telemetryWorkflows: string[] = []): WorkflowKind {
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
    private readonly ttlMs = 600_000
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
    return classifyWorkflow(wf, this.telemetryWorkflows);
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
