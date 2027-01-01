/**
 * Cost: tokens per model (input and output), and searches for rerank models, times the prices (your prices
 * file, then the automatic prices). A model without a price is never given one: its tokens are counted and
 * shown as "no price set". Each run is priced as of its own time, so a price change leaves older runs alone.
 * Costs from estimated tokens, or from a price older than the first one known, are marked.
 */
import type { Inspection } from './inspector.js';
import { costAt, type PriceBook, type PriceUsed } from './prices.js';

/** Name used for an AI call whose model n8n did not record. */
export const UNKNOWN_MODEL = 'unknown model';

export interface ModelTokens {
  model: string;
  input_tokens: number | null;
  output_tokens: number | null;
  calls: number;
  /** Any of these tokens is an n8n estimate (the provider reported no usage). */
  estimated: boolean;
  /** Rerank searches: absent for models priced by tokens, null when some call's number is not known. */
  searches?: number | null;
}

/** Tokens of one model, at the time of the run(s) they are from. */
export type TimedTokens = ModelTokens & { at?: number | null };

const add = (a: number | null | undefined, b: number | null | undefined): number | null => (b === null || b === undefined ? (a ?? null) : (a ?? 0) + b);

/** Tokens per model in one run, each LLM call counted once (as in the drawer's totals), and rerank searches. */
export function modelTokensOf(inspection: Pick<Inspection, 'nodes'>): ModelTokens[] {
  const by = new Map<string, ModelTokens>();
  const entry = (model: string): ModelTokens => by.get(model) ?? { model, input_tokens: null, output_tokens: null, calls: 0, estimated: false };
  for (const n of inspection.nodes) {
    const r = n.rerank;
    if (r) {
      const model = r.model?.trim() || UNKNOWN_MODEL;
      const m = entry(model);
      // one call whose number of searches is not known makes the total unknown
      m.searches = r.searches === null || m.searches === null ? null : (m.searches ?? 0) + r.searches;
      m.calls++;
      by.set(model, m);
      continue;
    }
    const l = n.llm;
    if (!l || l.tokens_counted_on !== null || (l.prompt_tokens === null && l.completion_tokens === null)) {
      continue;
    }
    const model = l.model?.trim() || UNKNOWN_MODEL;
    const m = entry(model);
    m.input_tokens = l.prompt_tokens === null ? m.input_tokens : (m.input_tokens ?? 0) + l.prompt_tokens;
    m.output_tokens = l.completion_tokens === null ? m.output_tokens : (m.output_tokens ?? 0) + l.completion_tokens;
    m.calls++;
    m.estimated ||= l.tokens_estimated;
    by.set(model, m);
  }
  return [...by.values()];
}

export interface CostLine extends ModelTokens {
  /** The price used for the most recent of these tokens, with where it came from; null: no price set. */
  price: PriceUsed | null;
  /** null: no price set for this model (or no counts to price). */
  cost: number | null;
  /** Some of these tokens are priced at the earliest known price (their run is older than it). */
  price_estimated: boolean;
}

export interface CostSummary {
  currency: string;
  /** Sum of the priced lines; null when no line has a price. */
  cost: number | null;
  /** Some priced tokens are n8n estimates: show the cost with "~". */
  estimated: boolean;
  /** Some costs use the earliest known price, for runs older than it: show the cost with "~". */
  price_estimated: boolean;
  /** Every line has a price. */
  complete: boolean;
  lines: CostLine[];
  /** Models with tokens but no price. */
  unpriced_models: string[];
}

/**
 * Prices rows of tokens, each at its own time (`at`, else the given time, else now), and adds them up per model,
 * in the order the models first appear.
 */
export function costOf(rows: TimedTokens[], book: PriceBook, at: number | null = null): CostSummary {
  const byModel = new Map<string, TimedTokens[]>();
  for (const r of rows) {
    byModel.set(r.model, [...(byModel.get(r.model) ?? []), r]);
  }
  const lines: CostLine[] = [...byModel.entries()].map(([model, rs]) => {
    const known = model === UNKNOWN_MODEL ? null : model;
    let cost: number | null = 0;
    let priceEstimated = false;
    let latest: { at: number; price: PriceUsed | null } | null = null;
    const sum: ModelTokens = { model, input_tokens: null, output_tokens: null, calls: 0, estimated: false };
    for (const r of rs) {
      const when = r.at ?? at ?? Date.now();
      const price = book.priceAt(known, when);
      const c = price ? costAt(price, r.input_tokens, r.output_tokens, r.searches ?? null) : null;
      cost = cost === null || c === null ? null : cost + c;
      priceEstimated ||= Boolean(price?.estimated);
      if (!latest || when >= latest.at) {
        latest = { at: when, price };
      }
      sum.input_tokens = add(sum.input_tokens, r.input_tokens);
      sum.output_tokens = add(sum.output_tokens, r.output_tokens);
      sum.calls += r.calls;
      sum.estimated ||= r.estimated;
      if (r.searches !== undefined) {
        sum.searches = r.searches === null || sum.searches === null ? null : (sum.searches ?? 0) + r.searches;
      }
    }
    return { ...sum, price: latest?.price ?? null, cost, price_estimated: cost !== null && priceEstimated };
  });
  const priced = lines.filter((l) => l.cost !== null);
  return {
    currency: book.current().currency,
    cost: priced.length ? priced.reduce((n, l) => n + l.cost!, 0) : null,
    estimated: priced.some((l) => l.estimated),
    price_estimated: priced.some((l) => l.price_estimated),
    complete: lines.every((l) => l.cost !== null),
    lines,
    unpriced_models: [...new Set(lines.filter((l) => l.cost === null).map((l) => l.model))],
  };
}

/** Most tokens first. */
export const byTokens = (a: ModelTokens, b: ModelTokens) => (b.input_tokens ?? 0) + (b.output_tokens ?? 0) - ((a.input_tokens ?? 0) + (a.output_tokens ?? 0));

/** Adds up rows of the same model (from several runs), most tokens first. The sum has no time: price rows with costOf first when it matters. */
export function mergeModelTokens(rows: ModelTokens[]): ModelTokens[] {
  const by = new Map<string, ModelTokens>();
  for (const r of rows) {
    const m = by.get(r.model) ?? { model: r.model, input_tokens: null, output_tokens: null, calls: 0, estimated: false };
    m.input_tokens = add(m.input_tokens, r.input_tokens);
    m.output_tokens = add(m.output_tokens, r.output_tokens);
    m.calls += r.calls;
    m.estimated ||= r.estimated;
    if (r.searches !== undefined) {
      m.searches = r.searches === null || m.searches === null ? null : (m.searches ?? 0) + r.searches;
    }
    by.set(r.model, m);
  }
  return [...by.values()].sort(byTokens);
}
