/**
 * Automatic model prices from LiteLLM's price list (https://github.com/BerriAI/litellm, MIT licence).
 *
 * The list is downloaded in the background on startup and every 24 hours, converted to prices per million
 * tokens (and per search for rerank models), checked, and saved with the date each price was first seen, so a
 * later price change never alters the cost of older runs. A download that fails a check is not used: the last
 * good file stays and a warning is logged. Nothing here ever delays or fails startup.
 *
 * A model is matched by its exact name, or by the name after the prefix of the company that makes it
 * ("mistral/mistral-large-latest" is also "mistral-large-latest"). A reseller's entry ("azure/gpt-4o-mini",
 * "perplexity/...") matches only by its full name, and the provider's own entry wins over it. Nothing is
 * guessed: when entries of the same standing disagree, the model has no automatic price.
 */
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_PRICES_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
export const PRICES_SOURCE = 'LiteLLM';
export const PRICES_LICENSE = 'MIT';
const HOUR = 3_600_000;
export const REFRESH_INTERVAL_MS = 24 * HOUR;
/** The list is about 7 MB (late 2026): anything far bigger is not it. */
export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
/** Highest sensible price per million tokens, and per search. Today's dearest model is about 600 per million. */
const MAX_PER_MILLION = 10_000;
const MAX_PER_SEARCH = 100;
/** A download with fewer models than this share of the last good one is refused. */
const MIN_SHARE_OF_LAST = 0.8;

/**
 * Providers that make the models they sell: their entry also matches the name without its prefix. Any other
 * prefixed entry matches only by its full name.
 */
const OWN_MODELS = new Set(['openai', 'anthropic', 'gemini', 'vertex_ai-language-models', 'mistral', 'codestral', 'cohere', 'cohere_chat', 'deepseek', 'xai', 'groq', 'cerebras', 'voyage', 'jina_ai', 'moonshot', 'minimax', 'zai', 'dashscope', 'meta_llama', 'amazon_nova', 'ai21']);

/**
 * Entries of companies that resell other companies' models. An exact name of the provider's own wins over
 * these ("gpt-4o-mini" over "azure/gpt-4o-mini").
 */
const RESELLER =
  /^(azure|azure_ai|bedrock|bedrock_converse|bedrock_mantle|vertex_ai-(?!language-models).+|openrouter|perplexity|perplexity_orchestrator|together_ai|fireworks_ai|deepinfra|replicate|databricks|novita|vercel_ai_gateway|cloudflare|oci|nvidia_nim|nebius|github_copilot|aihubmix|opencode|opencode_go|gmi|empiriolabs|kyma|baseten|inferenceapis|wandb|hyperbolic|coreweave|lambda_ai|snowflake|watsonx|sagemaker|anyscale|llamagate|zerogpu|heroku|ovhcloud|nscale|featherless_ai|friendliai|sambanova|gradient_ai|nlp_cloud|aleph_alpha|qwencloud|qwen_ai_platform|streamlake)$/;

export interface PriceValues {
  input_per_million: number | null;
  output_per_million: number | null;
  per_search: number | null;
}

export interface DatedPrice extends PriceValues {
  /** When this price was first seen (ISO time, start of the hour). */
  from: string;
}

export interface AutoModel {
  provider: string | null;
  prices: DatedPrice[];
}

/** The saved file (/data/prices.auto.json). */
export interface AutoPricesFile {
  format: 1;
  source: string;
  license: string;
  url: string;
  /** The first good download: runs before it are priced at the earliest known price, marked estimated. */
  first_fetched_at: string;
  /** The last good download. */
  fetched_at: string;
  /** Models in the last good download. */
  model_count: number;
  models: Record<string, AutoModel>;
}

export interface AutoPricesStatus {
  enabled: boolean;
  source: string;
  license: string;
  url: string;
  path: string | null;
  /** The last good download, or null: none yet. */
  fetched_at: string | null;
  first_fetched_at: string | null;
  /** The last try, good or not. */
  checked_at: string | null;
  model_count: number;
  /** Why the last try was not used (the last good prices are kept), or null. */
  error: string | null;
  refreshing: boolean;
}

/** An automatic price, as used for a run at a time. */
export interface AutoPrice extends PriceValues {
  /** The LiteLLM entry used, e.g. "gpt-4o-mini" or "gemini/gemini-2.5-flash". */
  entry: string;
  provider: string | null;
  /** When this price was first seen. */
  since: string;
  /** The run is older than the first price known for the model: the earliest one is used. */
  estimated: boolean;
}

type Log = { warn: (obj: object, msg: string) => void; info: (obj: object, msg: string) => void };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** Rounds off floating-point noise: 1.5e-7 × 1e6 is 0.15, not 0.15000000000000002. */
export const clean = (x: number): number => Number(x.toPrecision(12));
const hourStart = (ms: number) => Math.floor(ms / HOUR) * HOUR;
const same = (a: PriceValues, b: PriceValues) =>
  a.input_per_million === b.input_per_million && a.output_per_million === b.output_per_million && a.per_search === b.per_search;

export interface Converted {
  models: Map<string, PriceValues & { provider: string | null }>;
  /** Entries with a price that is not a number, negative, or far too high. */
  bad: string[];
}

/** LiteLLM's list → prices per million tokens and per search. Entries without a token or search price are left out. */
export function convertLiteLlm(doc: unknown): Converted {
  if (!isObj(doc)) {
    throw new Error('the price list is not a JSON object');
  }
  const models = new Map<string, PriceValues & { provider: string | null }>();
  const bad: string[] = [];
  for (const [key, v] of Object.entries(doc)) {
    if (key === 'sample_spec' || !isObj(v)) {
      continue;
    }
    const field = (name: string, scale: number, max: number): number | null | 'bad' => {
      const x = v[name];
      if (x === undefined || x === null) {
        return null;
      }
      if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x * scale > max) {
        return 'bad';
      }
      return clean(x * scale);
    };
    const input = field('input_cost_per_token', 1_000_000, MAX_PER_MILLION);
    const output = field('output_cost_per_token', 1_000_000, MAX_PER_MILLION);
    const search = field('input_cost_per_query', 1, MAX_PER_SEARCH);
    if (input === 'bad' || output === 'bad' || search === 'bad') {
      bad.push(key);
      continue;
    }
    if (input === null && output === null && search === null) {
      continue;
    }
    const provider = typeof v.litellm_provider === 'string' ? v.litellm_provider : null;
    models.set(key, { provider, input_per_million: input, output_per_million: output, per_search: search });
  }
  return { models, bad };
}

/** Why a converted download must not be used, or null when it looks right. */
export function checkDownload(c: Converted, lastCount: number, minModels: number): string | null {
  const n = c.models.size;
  if (n === 0) {
    return 'no model in the download has a price';
  }
  const total = n + c.bad.length;
  if (c.bad.length > Math.max(10, total * 0.02)) {
    return `${c.bad.length} of ${total} prices are not sensible numbers (for example ${c.bad.slice(0, 3).join(', ')})`;
  }
  const inputs = [...c.models.values()]
    .map((m) => m.input_per_million)
    .filter((x): x is number => x !== null && x > 0)
    .sort((a, b) => a - b);
  const median = inputs.length ? inputs[Math.floor(inputs.length / 2)]! : null;
  if (median !== null && (median < 0.01 || median > 100)) {
    return `the typical input price is ${median} per million tokens: the list may have changed its units`;
  }
  if (n < minModels) {
    return `only ${n} models have a price (at least ${minModels} expected)`;
  }
  if (lastCount > 0 && n < lastCount * MIN_SHARE_OF_LAST) {
    return `only ${n} models have a price, far fewer than the ${lastCount} of the last download`;
  }
  return null;
}

/** Adds a download to the saved prices: a new dated price for each model whose price changed. */
export function mergeDownload(prev: AutoPricesFile | null, c: Converted, url: string, now: number): AutoPricesFile {
  const at = new Date(now).toISOString();
  const from = new Date(hourStart(now)).toISOString();
  const models: Record<string, AutoModel> = {};
  for (const [key, m] of Object.entries(prev?.models ?? {})) {
    models[key] = { provider: m.provider, prices: [...m.prices] };
  }
  for (const [key, m] of c.models) {
    const values: PriceValues = { input_per_million: m.input_per_million, output_per_million: m.output_per_million, per_search: m.per_search };
    const had = models[key];
    if (!had) {
      models[key] = { provider: m.provider, prices: [{ from, ...values }] };
      continue;
    }
    had.provider = m.provider;
    const last = had.prices[had.prices.length - 1];
    if (last && same(last, values)) {
      continue;
    }
    if (last && last.from === from) {
      had.prices[had.prices.length - 1] = { from, ...values }; // changed twice within the hour
    } else {
      had.prices.push({ from, ...values });
    }
  }
  return {
    format: 1,
    source: PRICES_SOURCE,
    license: PRICES_LICENSE,
    url,
    first_fetched_at: prev?.first_fetched_at ?? at,
    fetched_at: at,
    model_count: c.models.size,
    models,
  };
}

function readSaved(doc: unknown): AutoPricesFile {
  if (!isObj(doc) || doc.format !== 1 || !isObj(doc.models) || typeof doc.fetched_at !== 'string') {
    throw new Error('not a saved price file');
  }
  const models: Record<string, AutoModel> = {};
  for (const [key, m] of Object.entries(doc.models)) {
    if (!isObj(m) || !Array.isArray(m.prices)) {
      continue;
    }
    const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null);
    const prices = m.prices
      .filter(isObj)
      .filter((p) => typeof p.from === 'string' && Number.isFinite(Date.parse(p.from)))
      .map((p) => ({ from: String(p.from), input_per_million: num(p.input_per_million), output_per_million: num(p.output_per_million), per_search: num(p.per_search) }))
      .sort((a, b) => Date.parse(a.from) - Date.parse(b.from));
    if (prices.length) {
      models[key] = { provider: typeof m.provider === 'string' ? m.provider : null, prices };
    }
  }
  return {
    format: 1,
    source: typeof doc.source === 'string' ? doc.source : PRICES_SOURCE,
    license: typeof doc.license === 'string' ? doc.license : PRICES_LICENSE,
    url: typeof doc.url === 'string' ? doc.url : '',
    first_fetched_at: typeof doc.first_fetched_at === 'string' ? doc.first_fetched_at : doc.fetched_at,
    fetched_at: doc.fetched_at,
    model_count: typeof doc.model_count === 'number' ? doc.model_count : Object.keys(models).length,
    models,
  };
}

/** The name a run reports, as looked up: case ignored, and Google's "models/" API prefix left out. */
export function lookupName(model: string): string {
  return model.trim().toLowerCase().replace(/^models\//, '');
}

interface Candidate {
  key: string;
  model: AutoModel;
  /** 0 an exact name (not a reseller's), 1 the name after a model maker's prefix, 2 a reseller's exact name. */
  rank: number;
}

function buildIndex(file: AutoPricesFile): Map<string, Candidate[]> {
  const index = new Map<string, Candidate[]>();
  const add = (name: string, c: Candidate) => index.set(name, [...(index.get(name) ?? []), c]);
  for (const [key, model] of Object.entries(file.models)) {
    const name = key.trim().toLowerCase();
    add(name, { key, model, rank: model.provider !== null && RESELLER.test(model.provider) ? 2 : 0 });
    const slash = name.indexOf('/');
    if (slash > 0 && slash < name.length - 1 && model.provider !== null && OWN_MODELS.has(model.provider)) {
      add(name.slice(slash + 1), { key, model, rank: 1 });
    }
  }
  return index;
}

function priceAtTime(model: AutoModel, at: number): { price: DatedPrice; estimated: boolean } {
  let found: DatedPrice | null = null;
  for (const p of model.prices) {
    if (Date.parse(p.from) <= at) {
      found = p;
    }
  }
  return found ? { price: found, estimated: false } : { price: model.prices[0]!, estimated: true };
}

export interface AutoPricesOptions {
  enabled: boolean;
  url: string;
  /** Where the prices are saved; null keeps them in memory only. */
  file: string | null;
  fetchImpl?: typeof fetch;
  log?: Log;
  now?: () => number;
  /** Fewest priced models a download must have (default 20). */
  minModels?: number;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface RefreshResult {
  ok: boolean;
  /** The download was used (false: it failed a check or could not be read; the last good prices are kept). */
  updated: boolean;
  error: string | null;
  /** Models whose price changed or that are new. */
  changed: number;
}

export class AutoPrices {
  private saved: AutoPricesFile | null = null;
  private index = new Map<string, Candidate[]>();
  private checkedAt: number | null = null;
  private error: string | null = null;
  private running: Promise<RefreshResult> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly now: () => number;

  constructor(private readonly opts: AutoPricesOptions) {
    this.now = opts.now ?? Date.now;
    this.load();
  }

  get enabled(): boolean {
    return this.opts.enabled;
  }

  /** Reads the saved file, if any. A broken one is ignored (and replaced by the next good download). */
  private load(): void {
    if (!this.opts.file || !this.opts.enabled) {
      return;
    }
    let text: string;
    try {
      text = fs.readFileSync(this.opts.file, 'utf8');
    } catch {
      return; // none yet
    }
    try {
      this.use(readSaved(JSON.parse(text)));
    } catch (err) {
      this.opts.log?.warn({ path: this.opts.file, err: err instanceof Error ? err.message : String(err) }, 'saved automatic prices not read; they are downloaded again');
    }
  }

  private use(file: AutoPricesFile): void {
    this.saved = file;
    this.index = buildIndex(file);
  }

  status(): AutoPricesStatus {
    return {
      enabled: this.opts.enabled,
      source: PRICES_SOURCE,
      license: PRICES_LICENSE,
      url: this.opts.url,
      path: this.opts.file,
      fetched_at: this.saved?.fetched_at ?? null,
      first_fetched_at: this.saved?.first_fetched_at ?? null,
      checked_at: this.checkedAt === null ? null : new Date(this.checkedAt).toISOString(),
      model_count: this.saved?.model_count ?? 0,
      error: this.error,
      refreshing: this.running !== null,
    };
  }

  /** The automatic price of a model for a run at a time, or null: no entry matches, or the matches disagree. */
  priceAt(model: string, at: number): AutoPrice | null {
    if (!this.opts.enabled || !this.saved) {
      return null;
    }
    const candidates = this.index.get(lookupName(model)) ?? [];
    if (!candidates.length) {
      return null;
    }
    const best = Math.min(...candidates.map((c) => c.rank));
    const top = candidates.filter((c) => c.rank === best).sort((a, b) => a.key.localeCompare(b.key));
    const priced = top.map((c) => ({ c, ...priceAtTime(c.model, at) }));
    const first = priced[0]!;
    if (priced.some((p) => !same(p.price, first.price))) {
      return null; // entries of the same standing disagree: no price rather than a guess
    }
    const { from: since, ...values } = first.price;
    return { ...values, entry: first.c.key, provider: first.c.model.provider, since, estimated: first.estimated };
  }

  /** Downloads the list now (one download at a time). Never throws. */
  refresh(): Promise<RefreshResult> {
    if (!this.opts.enabled) {
      return Promise.resolve({ ok: false, updated: false, error: 'automatic prices are off (PRICES_AUTO_UPDATE=false)', changed: 0 });
    }
    this.running ??= this.download().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Downloads in the background now and every 24 hours. */
  start(): void {
    if (!this.opts.enabled || this.timer) {
      return;
    }
    setImmediate(() => void this.refresh());
    this.timer = setInterval(() => void this.refresh(), REFRESH_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async download(): Promise<RefreshResult> {
    const now = this.now();
    this.checkedAt = now;
    try {
      const text = await this.fetchText();
      let doc: unknown;
      try {
        doc = JSON.parse(text);
      } catch {
        throw new Error('the download is not valid JSON');
      }
      const converted = convertLiteLlm(doc);
      const problem = checkDownload(converted, this.saved?.model_count ?? 0, this.opts.minModels ?? 20);
      if (problem) {
        throw new Error(problem);
      }
      const merged = mergeDownload(this.saved, converted, this.opts.url, now);
      const changed = [...converted.models.keys()].filter((k) => {
        const before = this.saved?.models[k]?.prices;
        const after = merged.models[k]!.prices;
        return !before || before.length !== after.length || !same(before[before.length - 1]!, after[after.length - 1]!);
      }).length;
      this.use(merged);
      this.error = null;
      try {
        this.save(merged);
      } catch (err) {
        this.error = err instanceof Error ? err.message : String(err); // used until a restart, then downloaded again
        this.opts.log?.warn({ err: this.error }, 'automatic prices updated but not saved');
      }
      if (converted.bad.length) {
        this.opts.log?.warn({ skipped: converted.bad.slice(0, 20), count: converted.bad.length }, 'some automatic prices were not sensible and were skipped');
      }
      this.opts.log?.info({ models: converted.models.size, changed }, 'automatic model prices updated');
      return { ok: true, updated: true, error: null, changed };
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.opts.log?.warn(
        { url: this.opts.url, err: this.error, kept: this.saved?.fetched_at ?? null },
        this.saved ? 'automatic prices not updated; the last good prices are kept' : 'automatic prices not downloaded; models without a price in your file show "no price set"'
      );
      return { ok: false, updated: false, error: this.error, changed: 0 };
    }
  }

  private async fetchText(): Promise<string> {
    const max = this.opts.maxBytes ?? MAX_DOWNLOAD_BYTES;
    const res = await (this.opts.fetchImpl ?? fetch)(this.opts.url, {
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 60_000),
      headers: { accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`the price list answered HTTP ${res.status}`);
    }
    const length = Number(res.headers.get('content-length'));
    if (Number.isFinite(length) && length > max) {
      throw new Error(`the download is ${length} bytes, over the ${max}-byte limit`);
    }
    if (!res.body) {
      return '';
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new Error(`the download is over the ${max}-byte limit`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  /** Writes to a temporary file, then renames it over the saved one: a crash never leaves half a file. */
  private save(file: AutoPricesFile): void {
    if (!this.opts.file) {
      return;
    }
    fs.mkdirSync(path.dirname(this.opts.file), { recursive: true });
    const tmp = `${this.opts.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(file));
      fs.renameSync(tmp, this.opts.file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`the prices could not be saved to ${this.opts.file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
