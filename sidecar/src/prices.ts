/**
 * Model prices, per million input and output tokens, from a JSON file you edit (PRICES_FILE). Nothing is
 * built in and nothing is guessed: a model is priced only when the file names it (or lists it as an alias),
 * otherwise it has no price. The file is read again when it changes.
 *
 * {
 *   "currency": "USD",
 *   "models": {
 *     "gpt-4o-mini": { "input_per_million": 0.15, "output_per_million": 0.6, "aliases": ["gpt-4o-mini-2024-07-18"] }
 *   }
 * }
 */
import fs from 'node:fs';

export interface Price {
  /** The name as written in the file. */
  model: string;
  input_per_million: number;
  output_per_million: number;
}

export interface PriceBookState {
  path: string | null;
  /** The file exists and was read without errors. */
  loaded: boolean;
  currency: string;
  /** What is wrong with the file, or why there are no prices. */
  error: string | null;
  prices: Price[];
}

type Log = { warn: (obj: object, msg: string) => void };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const price = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

export function parsePrices(text: string): { currency: string; prices: Price[]; byName: Map<string, Price>; problems: string[] } {
  const problems: string[] = [];
  const doc: unknown = JSON.parse(text);
  if (!isObj(doc)) {
    throw new Error('the file must hold a JSON object with "models"');
  }
  const currency = typeof doc.currency === 'string' && doc.currency.trim() ? doc.currency.trim().toUpperCase() : 'USD';
  const models = isObj(doc.models) ? doc.models : {};
  const prices: Price[] = [];
  const byName = new Map<string, Price>();
  for (const [name, v] of Object.entries(models)) {
    if (name.startsWith('_')) {
      continue; // comments
    }
    const input = isObj(v) ? price(v.input_per_million) : null;
    const output = isObj(v) ? price(v.output_per_million) : null;
    if (input === null || output === null) {
      problems.push(`"${name}" needs input_per_million and output_per_million as numbers of 0 or more`);
      continue;
    }
    const p: Price = { model: name, input_per_million: input, output_per_million: output };
    prices.push(p);
    for (const alias of [name, ...(isObj(v) && Array.isArray(v.aliases) ? v.aliases.filter((a): a is string => typeof a === 'string') : [])]) {
      byName.set(alias.trim().toLowerCase(), p);
    }
  }
  return { currency, prices, byName, problems };
}

export class PriceBook {
  private state: PriceBookState;
  private byName = new Map<string, Price>();
  private mtimeMs = -1;

  constructor(
    private readonly path: string | undefined,
    private readonly log?: Log
  ) {
    this.state = { path: path ?? null, loaded: false, currency: 'USD', error: path ? null : 'PRICES_FILE is not set', prices: [] };
  }

  /** Reads the file again when it changed since the last read. */
  current(): PriceBookState {
    if (!this.path) {
      return this.state;
    }
    let mtime: number;
    try {
      mtime = fs.statSync(this.path).mtimeMs;
    } catch {
      if (this.mtimeMs !== 0) {
        this.mtimeMs = 0;
        this.byName = new Map();
        this.state = { path: this.path, loaded: false, currency: 'USD', error: `No prices file at ${this.path}: every model shows "no price set"`, prices: [] };
      }
      return this.state;
    }
    if (mtime === this.mtimeMs) {
      return this.state;
    }
    this.mtimeMs = mtime;
    try {
      const parsed = parsePrices(fs.readFileSync(this.path, 'utf8'));
      this.byName = parsed.byName;
      this.state = { path: this.path, loaded: true, currency: parsed.currency, error: parsed.problems.length ? parsed.problems.join('; ') : null, prices: parsed.prices };
      if (parsed.problems.length) {
        this.log?.warn({ path: this.path, problems: parsed.problems }, 'some prices in the prices file were skipped');
      }
    } catch (err) {
      this.byName = new Map();
      const why = err instanceof Error ? err.message : String(err);
      this.state = { path: this.path, loaded: false, currency: 'USD', error: `The prices file could not be read: ${why}`, prices: [] };
      this.log?.warn({ path: this.path, err: why }, 'prices file not read');
    }
    return this.state;
  }

  /** The price of a model by its exact name or an alias (case ignored), or null: no price set. */
  priceOf(model: string | null | undefined): Price | null {
    this.current();
    return model ? (this.byName.get(model.trim().toLowerCase()) ?? null) : null;
  }
}

/** Cost of some tokens at a price; null when a count is missing. */
export function costAt(p: Price, input: number | null, output: number | null): number | null {
  if (input === null && output === null) {
    return null;
  }
  return ((input ?? 0) * p.input_per_million + (output ?? 0) * p.output_per_million) / 1_000_000;
}
