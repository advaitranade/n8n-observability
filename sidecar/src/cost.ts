/**
 * Cost: tokens per model (input and output) times the prices in the prices file. A model without a price is
 * never given one: its tokens are counted and shown as "no price set". Costs from estimated tokens are marked.
 */
import type { Inspection } from './inspector.js';
import { costAt, type Price, type PriceBook } from './prices.js';

/** Name used for an AI call whose model n8n did not record. */
export const UNKNOWN_MODEL = 'unknown model';

export interface ModelTokens {
  model: string;
  input_tokens: number | null;
  output_tokens: number | null;
  calls: number;
  /** Any of these tokens is an n8n estimate (the provider reported no usage). */
  estimated: boolean;
}

/** Tokens per model in one run, each LLM call counted once (as in the drawer's totals). */
export function modelTokensOf(inspection: Pick<Inspection, 'nodes'>): ModelTokens[] {
  const by = new Map<string, ModelTokens>();
  for (const n of inspection.nodes) {
    const l = n.llm;
    if (!l || l.tokens_counted_on !== null || (l.prompt_tokens === null && l.completion_tokens === null)) {
      continue;
    }
    const model = l.model?.trim() || UNKNOWN_MODEL;
    const m = by.get(model) ?? { model, input_tokens: null, output_tokens: null, calls: 0, estimated: false };
    m.input_tokens = l.prompt_tokens === null ? m.input_tokens : (m.input_tokens ?? 0) + l.prompt_tokens;
    m.output_tokens = l.completion_tokens === null ? m.output_tokens : (m.output_tokens ?? 0) + l.completion_tokens;
    m.calls++;
    m.estimated ||= l.tokens_estimated;
    by.set(model, m);
  }
  return [...by.values()];
}

export interface CostLine extends ModelTokens {
  price: Price | null;
  /** null: no price set for this model (or no token counts). */
  cost: number | null;
}

export interface CostSummary {
  currency: string;
  /** Sum of the priced lines; null when no line has a price. */
  cost: number | null;
  /** Some priced tokens are n8n estimates: show the cost with "~". */
  estimated: boolean;
  /** Every line has a price. */
  complete: boolean;
  lines: CostLine[];
  /** Models with tokens but no price in the file. */
  unpriced_models: string[];
}

export function costOf(rows: ModelTokens[], book: PriceBook): CostSummary {
  const lines: CostLine[] = rows.map((r) => {
    const price = book.priceOf(r.model === UNKNOWN_MODEL ? null : r.model);
    return { ...r, price, cost: price ? costAt(price, r.input_tokens, r.output_tokens) : null };
  });
  const priced = lines.filter((l) => l.cost !== null);
  return {
    currency: book.current().currency,
    cost: priced.length ? priced.reduce((n, l) => n + l.cost!, 0) : null,
    estimated: priced.some((l) => l.estimated),
    complete: lines.every((l) => l.cost !== null),
    lines,
    unpriced_models: [...new Set(lines.filter((l) => l.cost === null).map((l) => l.model))],
  };
}

/** Adds up rows of the same model (from several runs). */
export function mergeModelTokens(rows: ModelTokens[]): ModelTokens[] {
  const by = new Map<string, ModelTokens>();
  for (const r of rows) {
    const m = by.get(r.model) ?? { model: r.model, input_tokens: null, output_tokens: null, calls: 0, estimated: false };
    m.input_tokens = r.input_tokens === null ? m.input_tokens : (m.input_tokens ?? 0) + r.input_tokens;
    m.output_tokens = r.output_tokens === null ? m.output_tokens : (m.output_tokens ?? 0) + r.output_tokens;
    m.calls += r.calls;
    m.estimated ||= r.estimated;
    by.set(r.model, m);
  }
  return [...by.values()].sort((a, b) => (b.input_tokens ?? 0) + (b.output_tokens ?? 0) - ((a.input_tokens ?? 0) + (a.output_tokens ?? 0)));
}
