import type { Store } from './db/store.js';
import type { N8nClient } from './n8n.js';
import { normalizeErrorPayload, normalizeN8nExecution } from './normalize.js';
import { extractWebhookPayload } from './webhook.js';

export interface BackfillOptions {
  /** Import executions that started within this many days. */
  days: number;
  /** Include runs started from the editor (mode "manual"). Default false: they are test runs. */
  includeManual?: boolean;
  /** Safety cap on the number of executions read from n8n. */
  maxExecutions?: number;
  /** Cap on failed executions whose full data is fetched for error details. */
  maxErrorDetails?: number;
  /** Also fetch each execution with includeData=true and store its (redacted) webhook request. */
  webhookData?: boolean;
  webhookMaxBodyBytes?: number;
  log?: (msg: string) => void;
}

export interface BackfillResult {
  scanned: number;
  imported: number;
  errors: number;
  skippedManual: number;
  skippedUnfinished: number;
  webhookPayloads: number;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

async function workflowNames(n8n: N8nClient): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    const body = await n8n.listWorkflows({ limit: 250, cursor });
    for (const w of Array.isArray(body.data) ? body.data : []) {
      if (isObj(w) && typeof w.id === 'string' && typeof w.name === 'string') {
        names.set(w.id, w.name);
      }
    }
    cursor = typeof body.nextCursor === 'string' && body.nextCursor ? body.nextCursor : null;
    if (!cursor) {
      break;
    }
  }
  return names;
}

/**
 * Imports existing n8n execution history (still held by n8n) into the telemetry store, so the
 * dashboard is useful immediately instead of only showing executions that happen after setup.
 * Re-running it is safe: rows merge by execution_id.
 */
export async function runBackfill(store: Store, n8n: N8nClient, opts: BackfillOptions): Promise<BackfillResult> {
  if (!n8n.configured) {
    throw new Error('n8n API is not configured (set N8N_BASE_URL and N8N_API_KEY)');
  }
  const log = opts.log ?? (() => {});
  const cutoff = Date.now() - opts.days * 86_400_000;
  const maxExecutions = opts.maxExecutions ?? 20_000;
  let errorDetailBudget = opts.maxErrorDetails ?? 1_000;
  const names = await workflowNames(n8n);
  const result: BackfillResult = { scanned: 0, imported: 0, errors: 0, skippedManual: 0, skippedUnfinished: 0, webhookPayloads: 0 };

  let cursor: string | null = null;
  let reachedCutoff = false;
  while (!reachedCutoff && result.scanned < maxExecutions) {
    const body = await n8n.listExecutions({ limit: 250, cursor });
    const page = Array.isArray(body.data) ? body.data.filter(isObj) : [];
    for (const raw of page) {
      const startedAt = Date.parse(String(raw.startedAt ?? raw.createdAt ?? ''));
      if (Number.isFinite(startedAt) && startedAt < cutoff) {
        reachedCutoff = true; // newest first: everything after this is older
        break;
      }
      result.scanned++;
      if (raw.mode === 'manual' && !opts.includeManual) {
        result.skippedManual++;
        continue;
      }
      const ev = normalizeN8nExecution(raw);
      if (!ev) {
        result.skippedUnfinished++;
        continue;
      }
      ev.workflow_name = (ev.workflow_id && names.get(ev.workflow_id)) || null;
      await store.upsert(ev);
      result.imported++;

      if ((ev.status === 'error' || ev.status === 'crashed') && errorDetailBudget > 0 && ev.execution_id) {
        errorDetailBudget--;
        try {
          const full = await n8n.getExecution(ev.execution_id);
          const data = isObj(full.data) ? full.data : {};
          const resultData = isObj(data.resultData) ? data.resultData : {};
          const err = isObj(resultData.error) ? resultData.error : { message: 'Execution failed' };
          await store.upsert(
            normalizeErrorPayload({
              execution: { id: ev.execution_id, error: err, lastNodeExecuted: resultData.lastNodeExecuted, mode: ev.mode },
              workflow: { id: ev.workflow_id, name: ev.workflow_name ?? ev.workflow_id },
              started_at: ev.started_at,
              finished_at: ev.finished_at,
            })
          );
        } catch {
          // execution data may already be pruned; the summary row is still useful
        }
        result.errors++;
      }

      if (opts.webhookData && ev.execution_id) {
        try {
          if (!(await store.hasPayload(ev.execution_id))) {
            const full = await n8n.getExecution(ev.execution_id);
            const payload = extractWebhookPayload(full, full.workflowData ?? null, { maxBodyBytes: opts.webhookMaxBodyBytes ?? 262_144 });
            if (payload) {
              await store.savePayload(payload);
              result.webhookPayloads++;
            }
          }
        } catch {
          // best effort, like enrichment
        }
      }
    }
    log(`scanned ${result.scanned}, imported ${result.imported} (${result.errors} failed runs)`);
    cursor = typeof body.nextCursor === 'string' && body.nextCursor ? body.nextCursor : null;
    if (!cursor || page.length === 0) {
      break;
    }
  }
  return result;
}
