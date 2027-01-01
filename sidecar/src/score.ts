/**
 * Scoring a comparison against the user's own reviews: a corrected answer, or an answer marked good, is the
 * reference for that AI step. Three ways to score, each with the number of examples it rests on:
 *  - exact match of each variant's answer with the reference (after normalising spaces, case, final period);
 *  - the user's blind rating: answers shown shuffled under opaque ids, model names hidden;
 *  - an optional AI judge, which is a model's opinion and labelled as such.
 * An agent replay that diverged (the model made a tool call the original run did not, so it got no saved
 * response) is left out of every score and counted instead. Each variant is also compared with the original
 * answer and, in agent comparisons, with the original model's own replay (the baseline).
 */
import { createHash } from 'node:crypto';
import type { Comparison, ComparisonCase, Replay, Review } from './types.js';

export type RefKind = 'corrected' | 'good';
export interface Reference {
  text: string;
  kind: RefKind;
}

export const caseKey = (c: ComparisonCase) => `${c.execution_id}\u0000${c.node_name}\u0000${c.run_index}`;

/** The reference answer of a reviewed AI step: its corrected answer, else the answer marked good. */
export function referenceOf(review: Review | undefined): Reference | null {
  if (!review) {
    return null;
  }
  if (review.corrected_answer?.trim()) {
    return { text: review.corrected_answer, kind: 'corrected' };
  }
  if (review.verdict === 'good' && review.answer?.trim()) {
    return { text: review.answer, kind: 'good' };
  }
  return null;
}

/** Same text, ignoring case, spacing, surrounding quotes and a final period. */
export function normalizeAnswer(s: string): string {
  return s
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[.!。]+$/u, '')
    .trim()
    .toLowerCase();
}

export const exactMatch = (answer: string | null, reference: Reference | null): boolean =>
  answer !== null && reference !== null && sameAnswer(answer, reference.text);

/** JSON with its keys sorted, so the same object written in another order is the same. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) {
    return `[${v.map(canonicalJson).join(',')}]`;
  }
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return typeof v === 'string' ? JSON.stringify(normalizeAnswer(v)) : JSON.stringify(v);
}

const asJson = (s: string): unknown => {
  const t = s.trim();
  if (!/^[[{]/.test(t)) {
    return undefined;
  }
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
};

/** Two answers say the same: equal after normalising, or equal JSON (keys in any order; n8n's { output } wrapper ignored). */
export function sameAnswer(a: string, b: string): boolean {
  if (normalizeAnswer(a) === normalizeAnswer(b)) {
    return true;
  }
  const unwrap = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && 'output' in v ? (v as { output: unknown }).output : v);
  const x = asJson(a);
  const y = asJson(b);
  return x !== undefined && y !== undefined && canonicalJson(unwrap(x)) === canonicalJson(unwrap(y));
}

/** The replay cannot be scored as an agent test: it diverged from the saved tool calls. */
export const diverged = (r: Pick<Replay, 'agent'>) => r.agent?.status === 'diverged';

/** What a blind rating or a judge verdict is about: a variant's replay, or the original answer of a case. */
// JSON, not caseKey: Postgres TEXT cannot hold the NUL characters caseKey uses
export const originalTarget = (c: ComparisonCase) => `original:${JSON.stringify([c.execution_id, c.node_name, c.run_index])}`;

/** An opaque id for a target, so the browser cannot tell which model or the original an answer is. */
export const blindToken = (comparisonId: string, target: string) => createHash('sha256').update(`${comparisonId}\u0000${target}`).digest('hex').slice(0, 16);

/** A shuffle that stays the same for the same comparison and case, so reloading does not reorder. */
export function seededShuffle<T>(items: T[], seed: string): T[] {
  const out = [...items];
  let h = createHash('sha256').update(seed).digest().readUInt32BE(0);
  const next = () => {
    h = (h * 1664525 + 1013904223) >>> 0;
    return h / 2 ** 32;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export interface Rating {
  comparison_id: string;
  target: string;
  rater: 'me' | 'ai';
  /** me: good or bad. ai: pass, fail, unclear or error. */
  rating: string;
  reason: string | null;
  judge_provider: string | null;
  judge_model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  duration_ms: number | null;
  created_at: number;
}

export interface Tally {
  /** Examples that scored. */
  hits: number;
  /** Examples the score rests on. */
  n: number;
}

export interface VariantScore {
  index: number;
  label: string;
  provider: string;
  model: string;
  /** The variant replaced each answer's system prompt. */
  own_system_prompt: boolean;
  /** The original model of each step, replayed with the same saved tool responses. */
  baseline: boolean;
  exact: Tally;
  blind: Tally;
  judge: Tally & { unclear: number; errors: number };
  /** Same answer as the original run's. */
  vs_original: Tally;
  /** Same answer as the baseline replay's (null when the comparison has no baseline, and for the baseline itself). */
  vs_baseline: Tally | null;
  /** Agent replays left out of every score: they made a tool call with no saved response. */
  diverged: number;
  /** Answers of steps that could use tools but had none saved: replayed with no tools, not agent tests. */
  no_tool_data: number;
  /** Agent replays (with saved tool responses). */
  agent: number;
}

export interface Score {
  cases: number;
  references: { total: number; corrected: number; good: number; without: number };
  variants: VariantScore[];
  /** The original answers in the blind rating (the reference itself, so not in the other two). */
  original: { blind: Tally };
  /** Which variant does better by each method: null when there are no examples or it is a tie. */
  best: { exact: string | null; blind: string | null; judge: string | null };
  blind: { to_rate: number; rated: number };
  judge: { status: string | null; provider: string | null; model: string | null; planned: number; done: number };
  /** Examples below which a result is a hint, not a finding. */
  few_examples: number;
}

export const FEW_EXAMPLES = 5;

function best(variants: VariantScore[], pick: (v: VariantScore) => Tally): string | null {
  const rated = variants.map((v) => ({ v, t: pick(v) })).filter((x) => x.t.n > 0);
  if (!rated.length) {
    return null;
  }
  const rate = (t: Tally) => t.hits / t.n;
  const top = Math.max(...rated.map((x) => rate(x.t)));
  const winners = rated.filter((x) => rate(x.t) === top);
  return winners.length === 1 && rated.length > 1 ? winners[0]!.v.label : null;
}

/** Blind items: every answer that can be rated (each variant's answer and the original), per case. */
export function blindTargets(cmp: Comparison, replays: Replay[]): Array<{ case: ComparisonCase; targets: Array<{ target: string; text: string; replay: Replay | null }> }> {
  return cmp.cases.map((c) => {
    const rs = replays.filter((r) => caseKey(r) === caseKey(c));
    const targets: Array<{ target: string; text: string; replay: Replay | null }> = rs
      .filter((r) => r.error === null && r.answer !== null && !diverged(r))
      .map((r) => ({ target: r.id, text: r.answer!, replay: r }));
    const original = rs.find((r) => r.original_answer !== null)?.original_answer;
    if (original) {
      targets.push({ target: originalTarget(c), text: original, replay: null });
    }
    return { case: c, targets };
  });
}

export function scoreComparison(
  cmp: Comparison & { judge_status?: string | null; judge_provider?: string | null; judge_model?: string | null; judge_planned?: number; judge_done?: number },
  replays: Replay[],
  reviews: Review[],
  ratings: Rating[]
): Score {
  const refs = new Map<string, Reference | null>();
  for (const c of cmp.cases) {
    refs.set(caseKey(c), referenceOf(reviews.find((r) => caseKey(r) === caseKey(c))));
  }
  const refList = [...refs.values()];
  const mine = new Map(ratings.filter((r) => r.rater === 'me').map((r) => [r.target, r.rating]));
  const ai = new Map(ratings.filter((r) => r.rater === 'ai').map((r) => [r.target, r.rating]));

  const baselineIndex = cmp.variants.findIndex((v) => v.baseline);
  const variants: VariantScore[] = cmp.variants.map((v, index) => {
    const exact: Tally = { hits: 0, n: 0 };
    const blind: Tally = { hits: 0, n: 0 };
    const judge = { hits: 0, n: 0, unclear: 0, errors: 0 };
    const vsOriginal: Tally = { hits: 0, n: 0 };
    const vsBaseline: Tally | null = baselineIndex >= 0 && baselineIndex !== index ? { hits: 0, n: 0 } : null;
    let divergedCount = 0;
    let noToolData = 0;
    let agent = 0;
    for (const c of cmp.cases) {
      const ref = refs.get(caseKey(c)) ?? null;
      const r = replays.find((x) => x.variant_index === index && caseKey(x) === caseKey(c));
      if (r?.tool_mode === 'agent') {
        agent++;
      } else if (r?.tool_mode === 'no_tool_data') {
        noToolData++;
      }
      if (r && diverged(r)) {
        divergedCount++;
        continue;
      }
      const answered = r && r.error === null && r.answer !== null ? r.answer : null;
      if (answered !== null && r!.original_answer) {
        vsOriginal.n++;
        vsOriginal.hits += sameAnswer(answered, r!.original_answer) ? 1 : 0;
      }
      if (vsBaseline) {
        const b = replays.find((x) => x.variant_index === baselineIndex && caseKey(x) === caseKey(c));
        if (answered !== null && b && b.error === null && b.answer !== null && !diverged(b)) {
          vsBaseline.n++;
          vsBaseline.hits += sameAnswer(answered, b.answer) ? 1 : 0;
        }
      }
      if (ref) {
        // a failed call is a miss: the variant gave no answer
        exact.n++;
        exact.hits += r && exactMatch(r.answer, ref) ? 1 : 0;
      }
      const m = r ? mine.get(r.id) : undefined;
      if (m === 'good' || m === 'bad') {
        blind.n++;
        blind.hits += m === 'good' ? 1 : 0;
      }
      const j = r ? ai.get(r.id) : undefined;
      if (j === 'pass' || j === 'fail') {
        judge.n++;
        judge.hits += j === 'pass' ? 1 : 0;
      } else if (j === 'unclear') {
        judge.unclear++;
      } else if (j === 'error') {
        judge.errors++;
      }
    }
    return {
      index,
      label: v.label,
      provider: v.provider,
      model: v.model,
      own_system_prompt: v.system_prompt !== null,
      baseline: v.baseline === true,
      exact,
      blind,
      judge,
      vs_original: vsOriginal,
      vs_baseline: vsBaseline,
      diverged: divergedCount,
      no_tool_data: noToolData,
      agent,
    };
  });

  const originalBlind: Tally = { hits: 0, n: 0 };
  for (const c of cmp.cases) {
    const m = mine.get(originalTarget(c));
    if (m === 'good' || m === 'bad') {
      originalBlind.n++;
      originalBlind.hits += m === 'good' ? 1 : 0;
    }
  }
  const toRate = blindTargets(cmp, replays).reduce((n, x) => n + x.targets.length, 0);
  return {
    cases: cmp.cases.length,
    references: {
      total: refList.filter(Boolean).length,
      corrected: refList.filter((r) => r?.kind === 'corrected').length,
      good: refList.filter((r) => r?.kind === 'good').length,
      without: refList.filter((r) => !r).length,
    },
    variants,
    original: { blind: originalBlind },
    best: { exact: best(variants, (v) => v.exact), blind: best(variants, (v) => v.blind), judge: best(variants, (v) => v.judge) },
    blind: { to_rate: toRate, rated: [...mine.values()].filter((m) => m === 'good' || m === 'bad').length },
    judge: {
      status: cmp.judge_status ?? null,
      provider: cmp.judge_provider ?? null,
      model: cmp.judge_model ?? null,
      planned: cmp.judge_planned ?? 0,
      done: cmp.judge_done ?? 0,
    },
    few_examples: FEW_EXAMPLES,
  };
}

/** The AI judge's instructions: compare a candidate with the reference; the model names are never given. */
export const JUDGE_SYSTEM_PROMPT =
  'You grade an answer against a reference answer that a person wrote or approved. Reply PASS if the candidate answer says the same thing as the reference (the same facts, decision and values; the wording may differ), otherwise FAIL. Start your reply with PASS or FAIL, then give one short sentence why.';

export const judgeUserPrompt = (question: string | null, reference: string, candidate: string) =>
  `${question ? `Question:\n${question}\n\n` : ''}Reference answer:\n${reference}\n\nCandidate answer:\n${candidate}`;

/** pass, fail, or unclear when the judge did not start with either. */
export function judgeVerdict(answer: string | null): 'pass' | 'fail' | 'unclear' {
  const first = (answer ?? '').trim().replace(/^[*_`#\s]+/, '').slice(0, 8).toUpperCase();
  return first.startsWith('PASS') ? 'pass' : first.startsWith('FAIL') ? 'fail' : 'unclear';
}
