import React, { useCallback, useEffect, useState } from 'react';
import { css } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';
import { Alert, Badge, Button, ConfirmModal, Input, RadioButtonGroup, Spinner, useStyles2 } from '@grafana/ui';
import type { SidecarClient } from '../api';
import type { BlindItems, ComparisonScore, JudgePlan, Tally } from '../types';

interface Props {
  client: SidecarClient;
  comparisonId: string;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const PROVIDERS = [
  { label: 'OpenAI', value: 'openai' },
  { label: 'Anthropic', value: 'anthropic' },
];

const tally = (t: Tally) => (t.n === 0 ? 'no examples' : `${t.hits} of ${t.n} (${Math.round((100 * t.hits) / t.n)}%)`);
const examples = (n: number) => `${n} ${n === 1 ? 'example' : 'examples'}`;

/** Which variant does better by one method, with the number of examples it rests on. */
function verdict(score: ComparisonScore, method: 'exact' | 'blind' | 'judge', name: string): string {
  const best = score.best[method];
  const ns = score.variants.map((v) => v[method].n);
  if (Math.max(0, ...ns) === 0) {
    return `${name}: no examples yet.`;
  }
  const based = `based on ${ns.length > 1 && new Set(ns).size > 1 ? ns.map(examples).join(' / ') : examples(ns[0]!)}`;
  if (!best) {
    return `${name}: no clear winner (${based}).`;
  }
  const v = score.variants.find((x) => x.label === best)!;
  return `${name}: ${v.label} (${v.model}${v.own_system_prompt ? ', own system prompt' : ''}) does better, ${based}.`;
}

/**
 * Scores a comparison against your own reviews: exact match with your reference answers, your blind rating, and
 * an optional AI judge (an AI opinion). Every result says how many examples it rests on.
 */
export const ScoreBox: React.FC<Props> = ({ client, comparisonId }) => {
  const styles = useStyles2(getStyles);
  const [score, setScore] = useState<ComparisonScore | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [blind, setBlind] = useState<BlindItems | null>(null);
  const [judgeProvider, setJudgeProvider] = useState('openai');
  const [judgeModel, setJudgeModel] = useState('');
  const [plan, setPlan] = useState<JudgePlan | null>(null);

  const load = useCallback(
    () =>
      client
        .score(comparisonId)
        .then(setScore)
        .catch((e: unknown) => setError(errorText(e))),
    [client, comparisonId]
  );
  useEffect(() => {
    void load();
  }, [load]);

  // the judge runs in the sidecar: follow it until it is done
  const judging = score?.judge.status === 'running';
  useEffect(() => {
    if (!judging) {
      return;
    }
    const t = setInterval(() => void load(), 1500);
    return () => clearInterval(t);
  }, [judging, load]);

  const openBlind = async () => {
    setError(null);
    try {
      setBlind(await client.blind(comparisonId));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const rate = async (token: string, rating: 'good' | 'bad' | null) => {
    try {
      await client.rateBlind(comparisonId, token, rating);
      setBlind((b) =>
        b
          ? {
              ...b,
              items: b.items.map((i) => ({
                ...i,
                answers: i.answers.map((a) => (a.token === token ? { ...a, rating } : a)),
              })),
            }
          : b
      );
    } catch (e) {
      setError(errorText(e));
    }
  };

  const askJudge = async () => {
    setError(null);
    try {
      setPlan(await client.planJudge(comparisonId, judgeProvider, judgeModel.trim()));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const runJudge = async () => {
    const calls = plan?.calls ?? 0;
    setPlan(null);
    try {
      await client.startJudge(comparisonId, judgeProvider, judgeModel.trim(), calls);
      await load();
    } catch (e) {
      setError(errorText(e));
    }
  };

  if (!score) {
    return error ? (
      <Alert severity="error" title="Score not available">
        {error}
      </Alert>
    ) : (
      <Spinner />
    );
  }
  const r = score.references;
  const small = (n: number) => n > 0 && n < score.few_examples;
  const fewest = (m: 'exact' | 'blind' | 'judge') =>
    Math.min(...score.variants.map((v) => v[m].n).filter((n) => n > 0), Infinity);
  const hasBaseline = score.variants.some((v) => v.baseline);
  const diverged = score.variants.reduce((n, v) => n + (v.diverged ?? 0), 0);
  const noToolData = score.variants.reduce((n, v) => n + (v.no_tool_data ?? 0), 0);

  return (
    <div className={styles.box} data-testid="score-box">
      <h4 className={styles.h}>Score</h4>
      <div className={styles.muted} data-testid="score-references">
        Reference set: your reviews. {r.total} of {score.cases} answers have a reference ({r.corrected} corrected,{' '}
        {r.good} marked 👍)
        {r.without > 0 ? `; ${r.without} without one (no review, or 👎 without a corrected answer).` : '.'}
      </div>
      <table className={styles.table}>
        <thead>
          <tr>
            <th className={styles.th}>Variant</th>
            <th className={styles.th}>Exact match with your reference</th>
            <th className={styles.th}>Your blind rating (👍)</th>
            <th className={styles.th}>
              AI judge <Badge text="AI opinion" color="orange" icon="ai" />
            </th>
            <th className={styles.th}>Same as the original answer</th>
            {hasBaseline && <th className={styles.th}>Same as the original model&apos;s replay</th>}
            {(diverged > 0 || noToolData > 0) && <th className={styles.th}>Left out / labelled</th>}
          </tr>
        </thead>
        <tbody>
          {score.variants.map((v) => (
            <tr key={v.label} data-testid="score-row">
              <td className={styles.td}>
                {v.baseline ? (
                  <strong>Original model</strong>
                ) : (
                  <>
                    <strong>{v.label}</strong>: {v.model}
                  </>
                )}
                {v.own_system_prompt ? <span className={styles.muted}> (own system prompt)</span> : null}
              </td>
              <td className={styles.td}>{tally(v.exact)}</td>
              <td className={styles.td}>{tally(v.blind)}</td>
              <td className={styles.td}>
                {tally(v.judge)}
                {v.judge.unclear + v.judge.errors > 0 && (
                  <span className={styles.muted}>
                    {' '}
                    · {v.judge.unclear} unclear, {v.judge.errors} failed
                  </span>
                )}
              </td>
              <td className={styles.td}>{v.vs_original ? tally(v.vs_original) : null}</td>
              {hasBaseline && (
                <td className={styles.td}>
                  {v.vs_baseline ? tally(v.vs_baseline) : <span className={styles.muted}>is the baseline</span>}
                </td>
              )}
              {(diverged > 0 || noToolData > 0) && (
                <td className={styles.td} data-testid="score-left-out">
                  <span className={styles.muted}>
                    {v.diverged ? `${v.diverged} diverged` : ''}
                    {v.diverged && v.no_tool_data ? ' · ' : ''}
                    {v.no_tool_data ? `${v.no_tool_data} no tool data` : ''}
                  </span>
                </td>
              )}
            </tr>
          ))}
          {score.original.blind.n > 0 && (
            <tr>
              <td className={styles.td}>Original answer</td>
              <td className={styles.td}>
                <span className={styles.muted}>is the reference</span>
              </td>
              <td className={styles.td}>{tally(score.original.blind)}</td>
              <td className={styles.td} />
              <td className={styles.td} />
              {hasBaseline && <td className={styles.td} />}
              {(diverged > 0 || noToolData > 0) && <td className={styles.td} />}
            </tr>
          )}
        </tbody>
      </table>
      {diverged > 0 && (
        <div className={styles.muted} data-testid="score-diverged">
          {diverged} agent {diverged === 1 ? 'answer' : 'answers'} diverged (a tool call with no saved response) and{' '}
          {diverged === 1 ? 'is' : 'are'} left out of every score.
        </div>
      )}
      {noToolData > 0 && (
        <div className={styles.muted}>
          {noToolData} {noToolData === 1 ? 'answer has' : 'answers have'} no tool data: replayed with no tools, so not
          agent tests.
        </div>
      )}
      <ul className={styles.verdicts} data-testid="score-verdicts">
        <li>{verdict(score, 'exact', 'Exact match')}</li>
        <li>{verdict(score, 'blind', 'Your blind rating')}</li>
        <li>
          {verdict(score, 'judge', 'AI judge')}{' '}
          <span className={styles.muted}>This is an AI opinion, not your rating.</span>
        </li>
      </ul>
      {(['exact', 'blind', 'judge'] as const).some((m) => small(fewest(m))) && (
        <Alert
          severity="warning"
          title={`Fewer than ${score.few_examples} examples`}
          className={styles.alert}
          data-testid="score-few"
        >
          With this few examples a difference can be chance: treat it as a hint, and review or compare more answers.
        </Alert>
      )}

      <div className={styles.row}>
        <Button size="sm" variant="secondary" icon="eye-slash" onClick={openBlind} data-testid="score-blind-open">
          Rate blind ({score.blind.rated} of {score.blind.to_rate} rated)
        </Button>
        <span className={styles.muted}>
          Answers are shuffled and the model names hidden; the original answer is among them.
        </span>
      </div>
      {blind && (
        <div className={styles.blind} data-testid="blind-rater">
          {blind.items.map((item) => (
            <div
              key={`${item.case.execution_id}-${item.case.node_name}-${item.case.run_index}`}
              className={styles.blindCase}
            >
              <div className={styles.muted}>
                {item.workflow_name ?? 'Run'} · {item.case.node_name}
              </div>
              {item.prompt && <pre className={styles.prompt}>{item.prompt}</pre>}
              {item.answers.map((a) => (
                <div key={a.token} className={styles.blindAnswer} data-testid="blind-answer">
                  <strong>{a.label}</strong>
                  <pre className={styles.answer}>{a.text}</pre>
                  {(a.would_send ?? []).map((w, i) => (
                    <div key={i} className={styles.muted} data-testid="blind-would-send">
                      Would have called <code>{w.tool_name}</code> (not run){w.assumed ? ' · approval assumed' : ''}:
                      <pre className={styles.answer}>{JSON.stringify(w.arguments, null, 2)}</pre>
                    </div>
                  ))}
                  <div className={styles.row}>
                    <Button
                      size="sm"
                      icon="thumbs-up"
                      variant={a.rating === 'good' ? 'success' : 'secondary'}
                      fill={a.rating === 'good' ? 'solid' : 'outline'}
                      aria-pressed={a.rating === 'good'}
                      onClick={() => rate(a.token, a.rating === 'good' ? null : 'good')}
                      aria-label={`${a.label} is good`}
                    >
                      Good
                    </Button>
                    <Button
                      size="sm"
                      icon="times"
                      variant={a.rating === 'bad' ? 'destructive' : 'secondary'}
                      fill={a.rating === 'bad' ? 'solid' : 'outline'}
                      aria-pressed={a.rating === 'bad'}
                      onClick={() => rate(a.token, a.rating === 'bad' ? null : 'bad')}
                      aria-label={`${a.label} is bad`}
                    >
                      Bad
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ))}
          <Button
            size="sm"
            icon="check"
            onClick={() => {
              setBlind(null);
              void load();
            }}
            data-testid="blind-done"
          >
            Done: show the score
          </Button>
        </div>
      )}

      <div className={styles.judge}>
        <div className={styles.row}>
          <strong>AI judge</strong>
          <Badge text="AI opinion" color="orange" icon="ai" />
          <span className={styles.muted}>
            A model compares each answer with your reference and says PASS or FAIL. It is not told which model wrote an
            answer. Optional, and it costs one call per answer.
          </span>
        </div>
        <div className={styles.row}>
          <RadioButtonGroup size="sm" options={PROVIDERS} value={judgeProvider} onChange={setJudgeProvider} />
          <Input
            className={styles.model}
            value={judgeModel}
            onChange={(e) => setJudgeModel(e.currentTarget.value)}
            placeholder="Judge model"
            data-testid="judge-model"
          />
          <Button
            size="sm"
            variant="secondary"
            icon="ai"
            disabled={!judgeModel.trim() || judging}
            onClick={askJudge}
            data-testid="judge-run"
          >
            Ask the AI judge…
          </Button>
          {judging && (
            <span className={styles.muted}>
              <Spinner inline /> {score.judge.done} of {score.judge.planned}
            </span>
          )}
          {score.judge.model && !judging && (
            <span className={styles.muted}>
              Last judged by {score.judge.model} ({score.judge.status})
            </span>
          )}
        </div>
      </div>
      {plan && (!plan.within_limit || !plan.enabled || plan.calls === 0) && (
        <Alert
          severity="error"
          title="The judge cannot run"
          onRemove={() => setPlan(null)}
          className={styles.alert}
          data-testid="judge-blocked"
        >
          {!plan.enabled
            ? plan.reason
            : plan.calls === 0
              ? 'No answer here has a reference to judge against.'
              : `It would make ${plan.calls} model calls; the limit is ${plan.max_calls} (REPLAY_MAX_CALLS).`}
        </Alert>
      )}
      <ConfirmModal
        isOpen={Boolean(plan && plan.within_limit && plan.enabled && plan.calls > 0)}
        title={`Ask the AI judge: ${plan?.calls ?? 0} model calls?`}
        body={
          <div data-testid="judge-confirm">
            <p>
              {plan?.calls} model calls with {judgeModel.trim()} (limit {plan?.max_calls}). Your provider bills each
              call.
            </p>
            {plan && plan.without_reference > 0 && (
              <p>{plan.without_reference} answers have no reference and are not judged.</p>
            )}
            <p>The result is an AI opinion, shown apart from your own ratings.</p>
          </div>
        }
        confirmText={`Run ${plan?.calls ?? 0} calls`}
        confirmVariant="primary"
        onConfirm={runJudge}
        onDismiss={() => setPlan(null)}
      />
      {error && (
        <Alert severity="error" title="Score" onRemove={() => setError(null)} className={styles.alert}>
          {error}
        </Alert>
      )}
    </div>
  );
};

const getStyles = (theme: GrafanaTheme2) => ({
  box: css({
    marginTop: theme.spacing(2),
    paddingTop: theme.spacing(1),
    borderTop: `1px solid ${theme.colors.border.weak}`,
  }),
  h: css({ margin: 0, fontSize: theme.typography.h5.fontSize }),
  row: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(1),
    flexWrap: 'wrap',
    marginTop: theme.spacing(1),
  }),
  muted: css({ color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize }),
  table: css({ width: '100%', borderCollapse: 'collapse', marginTop: theme.spacing(1) }),
  th: css({
    textAlign: 'left',
    padding: theme.spacing(0.5, 1),
    borderBottom: `1px solid ${theme.colors.border.medium}`,
  }),
  td: css({ padding: theme.spacing(0.5, 1), borderBottom: `1px solid ${theme.colors.border.weak}` }),
  verdicts: css({ margin: theme.spacing(1, 0, 0), paddingLeft: theme.spacing(2) }),
  alert: css({ marginTop: theme.spacing(1) }),
  blind: css({ marginTop: theme.spacing(1), display: 'flex', flexDirection: 'column', gap: theme.spacing(1) }),
  blindCase: css({
    padding: theme.spacing(1),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
  }),
  blindAnswer: css({ marginTop: theme.spacing(1) }),
  prompt: css({
    whiteSpace: 'pre-wrap',
    margin: 0,
    maxHeight: 120,
    overflow: 'auto',
    color: theme.colors.text.secondary,
  }),
  answer: css({ whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, maxHeight: 200, overflow: 'auto' }),
  judge: css({ marginTop: theme.spacing(2) }),
  model: css({ width: 220 }),
});
