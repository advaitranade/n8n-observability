/**
 * Time an execution spent waiting: Wait nodes, forms and "send and wait" approvals.
 *
 * n8n records waiting in two ways:
 *  * a short Wait (under about a minute) sleeps inside the node, so the Wait node's executionTime is the wait;
 *  * a longer wait, or one that resumes on a webhook, form or approval, parks the execution ("waiting") and
 *    resumes it later, which leaves a gap with no node running next to the waiting node.
 * Both are counted. Gaps that are not next to a waiting node (n8n's own overhead between nodes) are not.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** A node that pauses the execution until a time, a webhook call, a form submission or an approval. */
export function isWaitingNode(node: Obj | undefined): boolean {
  if (!node) {
    return false;
  }
  const type = typeof node.type === 'string' ? node.type : '';
  const params = isObj(node.parameters) ? node.parameters : {};
  return /\.wait$/i.test(type) || /^n8n-nodes-base\.form$/i.test(type) || params.operation === 'sendAndWait';
}

interface Interval {
  start: number;
  end: number;
  waiting: boolean;
}

/**
 * Waiting time in ms within the execution's run time, or null when the execution has no node run data
 * (the data was not saved). 0 for a run without any waiting node.
 */
export function waitTimeOf(execution: Obj, workflow?: Obj | null): number | null {
  const data = isObj(execution.data) ? execution.data : null;
  const resultData = data && isObj(data.resultData) ? data.resultData : data;
  const runData = resultData && isObj(resultData.runData) ? resultData.runData : null;
  if (!runData || Object.keys(runData).length === 0) {
    return null;
  }
  const wf = isObj(execution.workflowData) ? execution.workflowData : (workflow ?? null);
  const nodes = new Map<string, Obj>();
  for (const n of arr(wf?.nodes)) {
    if (isObj(n) && typeof n.name === 'string') {
      nodes.set(n.name, n);
    }
  }

  const intervals: Interval[] = [];
  for (const [name, runs] of Object.entries(runData)) {
    const waiting = isWaitingNode(nodes.get(name));
    for (const r of arr(runs)) {
      const start = isObj(r) ? num(r.startTime) : null;
      if (start === null) {
        continue;
      }
      intervals.push({ start, end: start + Math.max(0, num((r as Obj).executionTime) ?? 0), waiting });
    }
  }
  if (!intervals.some((i) => i.waiting)) {
    return 0;
  }
  intervals.sort((a, b) => a.start - b.start || a.end - b.end);

  let wait = 0;
  // in-process waits: the waiting node's own run time
  for (const i of intervals) {
    if (i.waiting) {
      wait += i.end - i.start;
    }
  }
  // parked waits: idle gaps that start after or end at a waiting node
  let end = intervals[0]!.end;
  let endsWithWait = intervals[0]!.waiting;
  for (const i of intervals.slice(1)) {
    if (i.start > end && (endsWithWait || i.waiting)) {
      wait += i.start - end;
    }
    if (i.end >= end) {
      end = i.end;
      endsWithWait = i.waiting;
    }
  }

  const started = typeof execution.startedAt === 'string' ? Date.parse(execution.startedAt) : NaN;
  const stopped = typeof execution.stoppedAt === 'string' ? Date.parse(execution.stoppedAt) : NaN;
  const duration = Number.isFinite(started) && Number.isFinite(stopped) ? Math.max(0, stopped - started) : null;
  return Math.round(duration !== null ? Math.min(wait, duration) : wait);
}
