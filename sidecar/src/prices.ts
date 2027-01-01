/**
 * Model prices, looked up in this order:
 *  1. your prices file (PRICES_FILE), per million input and output tokens or per search, used for every run;
 *  2. the automatic prices from LiteLLM's list (PRICES_AUTO_UPDATE), dated, so each run is priced as of its time;
 *  3. none: the model shows "no price set".
 * A model is matched by its exact name or an alias, never by a guess.
 *
 * {
 *   "currency": "USD",
 *   "models": {
 *     "gpt-4o-mini": { "input_per_million": 0.15, "output_per_million": 0.6, "aliases": ["gpt-4o-mini-2024-07-18"] },
 *     "rerank-v3.5": { "per_search": 0.002 }
 *   }
 * }
 */
import fs from 'node:fs';
import type { AutoPrices, AutoPricesStatus } from './autoPrices.js';

export interface Price {
  /** The name as written in the file, or the automatic list's entry. */
  model: string;
  /** null: tokens of this kind have no price. */
  input_per_million: number | null;
  output_per_million: number | null;
  /** Price of one search, for rerank models; null when priced by tokens. */
  per_search: number | null;
}

/** A price as used for a run: where it came from and since when. */
export interface PriceUsed extends Price {
  /** "file": your prices file; "auto": the automatic prices (LiteLLM). */
  source: 'file' | 'auto';
  /** The automatic list's provider of the entry (e.g. "openai"). */
  provider: string | null;
  /** When this price was first seen (automatic prices); null for your file, which applies to every run. */
  since: string | null;
  /** When the source was last updated: your file's last change, or the last good download. */
  updated_at: string | null;
  /** The run is older than the first automatic price of the model: the earliest one is used. */
  estimated: boolean;
}

export interface PriceBookState {
  path: string | null;
  /** The file exists and was read without errors. */
  loaded: boolean;
  /** The currency of the costs. Automatic prices are in USD, and used only when your file is in USD too. */
  currency: string;
  /** What is wrong with the file, or why there are no prices. */
  error: string | null;
  prices: Price[];
  /** Your file's last change. */
  updated_at: string | null;
  /** The automatic prices, or null when the sidecar has none set up. */
  auto: (AutoPricesStatus & { used: boolean; note: string | null }) | null;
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
    const search = isObj(v) && v.per_search !== undefined ? price(v.per_search) : null;
    const tokensOk = input !== null && output !== null;
    if (!tokensOk && search === null) {
      problems.push(`"${name}" needs input_per_million and output_per_million (or per_search) as numbers of 0 or more`);
      continue;
    }
    const p: Price = { model: name, input_per_million: tokensOk ? input : null, output_per_million: tokensOk ? output : null, per_search: search };
    prices.push(p);
    for (const alias of [name, ...(isObj(v) && Array.isArray(v.aliases) ? v.aliases.filter((a): a is string => typeof a === 'string') : [])]) {
      byName.set(alias.trim().toLowerCase(), p);
    }
  }
  return { currency, prices, byName, problems };
}

type FileState = Omit<PriceBookState, 'auto'>;

export class PriceBook {
  private state: FileState;
  private byName = new Map<string, Price>();
  private mtimeMs = -1;

  constructor(
    private readonly path: string | undefined,
    private readonly log?: Log,
    private readonly auto?: AutoPrices | null
  ) {
    this.state = { path: path ?? null, loaded: false, currency: 'USD', error: path ? null : 'PRICES_FILE is not set', prices: [], updated_at: null };
  }

  /** Reads the file again when it changed since the last read. */
  private file(): FileState {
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
        this.state = {
          path: this.path,
          loaded: false,
          currency: 'USD',
          error: `No prices file at ${this.path}${this.auto?.enabled ? '' : ': every model shows "no price set"'}`,
          prices: [],
          updated_at: null,
        };
      }
      return this.state;
    }
    if (mtime === this.mtimeMs) {
      return this.state;
    }
    this.mtimeMs = mtime;
    const updated_at = new Date(mtime).toISOString();
    try {
      const parsed = parsePrices(fs.readFileSync(this.path, 'utf8'));
      this.byName = parsed.byName;
      this.state = { path: this.path, loaded: true, currency: parsed.currency, error: parsed.problems.length ? parsed.problems.join('; ') : null, prices: parsed.prices, updated_at };
      if (parsed.problems.length) {
        this.log?.warn({ path: this.path, problems: parsed.problems }, 'some prices in the prices file were skipped');
      }
    } catch (err) {
      this.byName = new Map();
      const why = err instanceof Error ? err.message : String(err);
      this.state = { path: this.path, loaded: false, currency: 'USD', error: `The prices file could not be read: ${why}`, prices: [], updated_at };
      this.log?.warn({ path: this.path, err: why }, 'prices file not read');
    }
    return this.state;
  }

  /** Automatic prices are in USD: with your file in another currency they are not used. */
  private autoUsable(currency: string): boolean {
    return Boolean(this.auto?.enabled) && currency === 'USD';
  }

  current(): PriceBookState {
    const file = this.file();
    if (!this.auto) {
      return { ...file, auto: null };
    }
    const status = this.auto.status();
    const used = this.autoUsable(file.currency);
    const note = !status.enabled
      ? 'Automatic prices are off (PRICES_AUTO_UPDATE=false): only your prices file is used.'
      : !used
        ? `Automatic prices are in USD and your prices file is in ${file.currency}: only your file is used.`
        : status.fetched_at === null
          ? 'No automatic prices downloaded yet.'
          : null;
    return { ...file, auto: { ...status, used, note } };
  }

  /** The price of a model for a run at a time (default now), or null: no price set. */
  priceAt(model: string | null | undefined, at: number | null = null): PriceUsed | null {
    const file = this.file();
    if (!model) {
      return null;
    }
    const own = this.byName.get(model.trim().toLowerCase());
    if (own) {
      return { ...own, source: 'file', provider: null, since: null, updated_at: file.updated_at, estimated: false };
    }
    if (this.auto && this.autoUsable(file.currency)) {
      const a = this.auto.priceAt(model, at ?? Date.now());
      if (a) {
        return {
          model: a.entry,
          input_per_million: a.input_per_million,
          output_per_million: a.output_per_million,
          per_search: a.per_search,
          source: 'auto',
          provider: a.provider,
          since: a.since,
          updated_at: this.auto.status().fetched_at,
          estimated: a.estimated,
        };
      }
    }
    return null;
  }

  /** The price of a model now. */
  priceOf(model: string | null | undefined): PriceUsed | null {
    return this.priceAt(model);
  }
}

/**
 * Cost of some tokens and searches at a price; null when it cannot be priced: no counts, a count of a kind with
 * no price, or a per-search price without the number of searches.
 */
export function costAt(p: Price, input: number | null, output: number | null, searches: number | null = null): number | null {
  const tokensKnown = input !== null || output !== null;
  if (p.per_search !== null) {
    if (searches === null) {
      return null; // priced per search, and the number of searches is not known
    }
  } else if (!tokensKnown) {
    return null;
  }
  let cost = p.per_search !== null && searches !== null ? searches * p.per_search : 0;
  if (tokensKnown) {
    const inCount = input ?? 0;
    const outCount = output ?? 0;
    if ((inCount > 0 && p.input_per_million === null) || (outCount > 0 && p.output_per_million === null)) {
      return null;
    }
    cost += (inCount * (p.input_per_million ?? 0) + outCount * (p.output_per_million ?? 0)) / 1_000_000;
  }
  return cost;
}
