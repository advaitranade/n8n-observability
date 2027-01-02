/**
 * Saved runs compared by model: how often the runs that used a model succeeded, and their tokens, cost, time
 * without waiting, tools and errors. Read-only: it reads what the sidecar already stored, and calls no model.
 */
import { costOf, type ModelTokens } from './cost.js';
import type { PriceBook } from './prices.js';

/** Below this many runs a model's numbers are likely to change a lot with more runs. */
export const MIN_RUNS = 20;

export interface ModelRunRow extends ModelTokens {
  execution_id: string;
  ts: number;
  status: string;
  duration_ms: number | null;
  wait_ms: number | null;
  error_message: string | null;
  workflow_id: string | null;
}

export interface ModelComparison {
  model: string;
  runs: number;
  /** Runs that also used another model: counted for each model they used. */
  shared_runs: number;
  success: number;
  errors: number;
  /** Runs that finished another way (canceled, crashed). */
  other: number;
  /** success / finished runs, 0–1; null without finished runs. */
  success_rate: number | null;
  input_tokens: number;
  output_tokens: number;
  avg_tokens: number | null;
  /** Any token count is an n8n estimate. */
  tokens_estimated: boolean;
  calls: number;
  cost: number | null;
  avg_cost: number | null;
  /** Some calls have no price: the cost counts only the priced ones. */
  cost_complete: boolean;
  currency: string;
  /** Duration minus waiting (Wait nodes, forms, approvals), in ms. */
  avg_active_ms: number | null;
  median_active_ms: number | null;
  workflows: number;
  tools: Array<{ name: string; calls: number; runs: number }>;
  top_errors: Array<{ message: string; count: number }>;
  /** Fewer runs than MIN_RUNS. */
  few_runs: boolean;
}

const median = (xs: number[]): number | null => {
  if (!xs.length) {
    return null;
  }
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};

export function compareModels(rows: ModelRunRow[], toolCalls: Map<string, string[]>, prices: PriceBook): ModelComparison[] {
  const modelsOfRun = new Map<string, Set<string>>();
  for (const r of rows) {
    modelsOfRun.set(r.execution_id, (modelsOfRun.get(r.execution_id) ?? new Set()).add(r.model));
  }
  const byModel = new Map<string, ModelRunRow[]>();
  for (const r of rows) {
    byModel.set(r.model, [...(byModel.get(r.model) ?? []), r]);
  }
  const out: ModelComparison[] = [];
  for (const [model, rs] of byModel) {
    // one row per run and model; a run is counted once per model
    const runs = [...new Map(rs.map((r) => [r.execution_id, r])).values()];
    const finished = runs.filter((r) => r.status === 'success' || r.status === 'error');
    const success = runs.filter((r) => r.status === 'success').length;
    const errors = runs.filter((r) => r.status === 'error').length;
    const active = runs.filter((r) => r.duration_ms !== null).map((r) => Math.max(0, r.duration_ms! - (r.wait_ms ?? 0)));
    const s = costOf(rs.map((r) => ({ ...r, at: r.ts })), prices);
    const input = rs.reduce((n, r) => n + (r.input_tokens ?? 0), 0);
    const output = rs.reduce((n, r) => n + (r.output_tokens ?? 0), 0);
    const tools = new Map<string, { calls: number; runs: number }>();
    for (const r of runs) {
      const names = toolCalls.get(r.execution_id) ?? [];
      for (const name of names) {
        tools.set(name, { calls: (tools.get(name)?.calls ?? 0) + 1, runs: tools.get(name)?.runs ?? 0 });
      }
      for (const name of new Set(names)) {
        tools.get(name)!.runs++;
      }
    }
    const errorCounts = new Map<string, number>();
    for (const r of runs.filter((x) => x.status === 'error')) {
      const m = (r.error_message ?? 'No error message').slice(0, 200);
      errorCounts.set(m, (errorCounts.get(m) ?? 0) + 1);
    }
    out.push({
      model,
      runs: runs.length,
      shared_runs: runs.filter((r) => (modelsOfRun.get(r.execution_id)?.size ?? 1) > 1).length,
      success,
      errors,
      other: runs.length - success - errors,
      success_rate: finished.length ? success / finished.length : null,
      input_tokens: input,
      output_tokens: output,
      avg_tokens: runs.length ? Math.round((input + output) / runs.length) : null,
      tokens_estimated: rs.some((r) => r.estimated),
      calls: rs.reduce((n, r) => n + r.calls, 0),
      cost: s.cost,
      avg_cost: s.cost !== null && runs.length ? s.cost / runs.length : null,
      cost_complete: s.complete,
      currency: s.currency,
      avg_active_ms: active.length ? Math.round(active.reduce((a, b) => a + b, 0) / active.length) : null,
      median_active_ms: median(active),
      workflows: new Set(runs.map((r) => r.workflow_id ?? '')).size,
      tools: [...tools].map(([name, t]) => ({ name, ...t })).sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
      top_errors: [...errorCounts].map(([message, count]) => ({ message, count })).sort((a, b) => b.count - a.count).slice(0, 3),
      few_runs: runs.length < MIN_RUNS,
    });
  }
  return out.sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model));
}
