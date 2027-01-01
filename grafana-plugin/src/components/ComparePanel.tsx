import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { css } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  ConfirmButton,
  ConfirmModal,
  Field,
  IconButton,
  Input,
  RadioButtonGroup,
  Spinner,
  TextArea,
  useStyles2,
} from '@grafana/ui';
import type { SidecarClient } from '../api';
import { ScoreBox } from './ScoreBox';
import { AgentCalls, AgentStatus } from './AgentTools';
import { ComparisonCostBox } from './Cost';
import { formatDuration, formatNumber } from '../format';
import type {
  Comparison,
  ComparisonCase,
  ComparisonPlan,
  ComparisonVariant,
  Replay,
  ReplayStatus,
  Review,
} from '../types';

/** An AI answer picked in the drawer ("Add to comparison"). */
export interface PickedStep extends ComparisonCase {
  workflow_name: string | null;
  model: string | null;
  prompt: string | null;
}

interface Props {
  client: SidecarClient;
  picked: PickedStep[];
  onPickedChange: (steps: PickedStep[]) => void;
}

export const stepKey = (c: ComparisonCase) => `${c.execution_id}\u0000${c.node_name}\u0000${c.run_index}`;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const preview = (s: string | null, n = 90) => (s ? (s.length > n ? `${s.slice(0, n)}…` : s) : '');
const PROVIDERS = [
  { label: 'OpenAI', value: 'openai' },
  { label: 'Anthropic', value: 'anthropic' },
];
const newVariant = (): ComparisonVariant => ({ provider: 'openai', model: '', system_prompt: '' });

/**
 * Compare: picked AI answers replayed with 2 to 4 variants (a model, and optionally another system prompt).
 * The number of model calls is shown and confirmed before anything runs; each comparison is saved.
 */
export const ComparePanel: React.FC<Props> = ({ client, picked, onPickedChange }) => {
  const styles = useStyles2(getStyles);
  const [status, setStatus] = useState<ReplayStatus | null>(null);
  const [reviews, setReviews] = useState<Review[]>([]);
  // answers ticked or unticked by hand; answers added from the drawer are ticked unless unticked
  const [ticked, setTicked] = useState<Map<string, boolean>>(() => new Map());
  const isSelected = (c: ComparisonCase) => ticked.get(stepKey(c)) ?? picked.some((p) => stepKey(p) === stepKey(c));
  const [variants, setVariants] = useState<ComparisonVariant[]>([newVariant(), newVariant()]);
  const [name, setName] = useState('');
  const [plan, setPlan] = useState<ComparisonPlan | null>(null);
  // agent comparisons include the original model, replayed with the same saved tool responses
  const [baseline, setBaseline] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<Comparison[]>([]);
  const [open, setOpen] = useState<Comparison | null>(null);

  const reload = useCallback(
    () =>
      client
        .comparisons()
        .then(setSaved)
        .catch(() => undefined),
    [client]
  );

  useEffect(() => {
    const ac = new AbortController();
    client
      .replayStatus(ac.signal)
      .then(setStatus)
      .catch(
        (e: unknown) =>
          !ac.signal.aborted && setStatus({ enabled: false, reason: errorText(e), providers: [], max_output_tokens: 0 })
      );
    client
      .allReviews(ac.signal)
      .then(setReviews)
      .catch(() => undefined);
    client
      .comparisons(ac.signal)
      .then(setSaved)
      .catch(() => undefined);
    return () => ac.abort();
  }, [client]);

  // a running comparison is followed until it is done
  const runningId = open?.status === 'running' ? open.id : null;
  useEffect(() => {
    if (!runningId) {
      return;
    }
    const t = setInterval(() => {
      client
        .comparison(runningId)
        .then((c) => {
          setOpen(c);
          if (c.status !== 'running') {
            void reload();
          }
        })
        .catch(() => undefined);
    }, 1500);
    return () => clearInterval(t);
  }, [runningId, client, reload]);

  const candidates = useMemo(() => {
    const out: PickedStep[] = [...picked];
    const seen = new Set(out.map(stepKey));
    for (const r of reviews) {
      if (!seen.has(stepKey(r))) {
        seen.add(stepKey(r));
        out.push({
          execution_id: r.execution_id,
          node_name: r.node_name,
          run_index: r.run_index,
          workflow_name: r.workflow_name,
          model: r.model,
          prompt: r.prompt,
        });
      }
    }
    return out;
  }, [picked, reviews]);
  const verdictOf = (c: ComparisonCase) => reviews.find((r) => stepKey(r) === stepKey(c))?.verdict ?? null;

  const cases = candidates
    .filter(isSelected)
    .map(({ execution_id, node_name, run_index }) => ({ execution_id, node_name, run_index }));
  const body = variants.map((v) => ({
    ...v,
    model: v.model.trim(),
    system_prompt: v.system_prompt?.trim() ? v.system_prompt : null,
  }));
  const ready = cases.length > 0 && variants.length >= 2 && body.every((v) => v.model);

  const toggle = (c: ComparisonCase) => setTicked((prev) => new Map(prev).set(stepKey(c), !isSelected(c)));
  const setVariant = (i: number, patch: Partial<ComparisonVariant>) =>
    setVariants((prev) => prev.map((v, j) => (j === i ? { ...v, ...patch } : v)));

  const askToRun = async () => {
    setBusy(true);
    setError(null);
    try {
      setPlan(await client.planComparison(cases, body, baseline));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    if (!plan) {
      return;
    }
    const calls = plan.calls;
    setPlan(null);
    setBusy(true);
    setError(null);
    try {
      const started = await client.startComparison(name, cases, body, calls, baseline);
      setOpen({ ...started, replays: [] });
      void reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const show = async (id: string) => {
    setError(null);
    try {
      setOpen(await client.comparison(id));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const remove = async (id: string) => {
    try {
      await client.deleteComparison(id);
      if (open?.id === id) {
        setOpen(null);
      }
      await reload();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const unavailable = plan?.cases.filter((c) => !c.available) ?? [];
  const masked = plan?.cases.filter((c) => c.source === 'masked_copy') ?? [];
  const agents = plan?.cases.filter((c) => c.tool_mode === 'agent') ?? [];
  const noToolData = plan?.cases.filter((c) => c.tool_mode === 'no_tool_data') ?? [];

  return (
    <div className={styles.wrap} data-testid="compare-panel">
      {status && !status.enabled && (
        <Alert severity="info" title="Comparisons are off" data-testid="compare-off">
          {status.reason}
        </Alert>
      )}
      <div className={styles.muted}>
        Each answer is sent again to every variant. An agent&apos;s tool calls are answered with the responses saved
        from its original run, the same for every variant; no tool is run. Your workflows are not run, so nothing is
        sent and nothing is changed.
      </div>

      <h4 className={styles.h}>1. Answers ({cases.length} picked)</h4>
      {candidates.length === 0 ? (
        <div className={styles.muted} data-testid="compare-no-answers">
          No answers yet: review AI answers in the drawer, or press <em>Add to comparison</em> under one.
        </div>
      ) : (
        <table className={styles.table}>
          <tbody>
            {candidates.map((c) => {
              const verdict = verdictOf(c);
              return (
                <tr key={stepKey(c)} data-testid="compare-candidate">
                  <td className={styles.td}>
                    <Checkbox
                      value={isSelected(c)}
                      onChange={() => toggle(c)}
                      aria-label={`Pick ${c.node_name} of run ${c.execution_id}`}
                    />
                  </td>
                  <td className={styles.td}>
                    <strong>{c.workflow_name ?? 'Run'}</strong> · {c.node_name}
                    {c.run_index > 0 ? ` (run ${c.run_index + 1})` : ''} ·{' '}
                    <span className={styles.muted}>#{c.execution_id}</span>
                  </td>
                  <td className={styles.td}>
                    {verdict && <Badge text={verdict} color={verdict === 'good' ? 'green' : 'red'} />}
                  </td>
                  <td className={styles.td}>{c.model && <span className={styles.muted}>{c.model}</span>}</td>
                  <td className={styles.td}>
                    <span className={styles.muted}>{preview(c.prompt)}</span>
                  </td>
                  <td className={styles.td}>
                    {picked.some((p) => stepKey(p) === stepKey(c)) && (
                      <IconButton
                        name="times"
                        size="sm"
                        tooltip="Remove from the list"
                        onClick={() => onPickedChange(picked.filter((p) => stepKey(p) !== stepKey(c)))}
                      />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <h4 className={styles.h}>2. Variants ({variants.length} of 2 to 4)</h4>
      <div className={styles.variants}>
        {variants.map((v, i) => (
          <div key={i} className={styles.variant} data-testid="compare-variant">
            <div className={styles.row}>
              <Badge text={String.fromCharCode(65 + i)} color="blue" />
              <RadioButtonGroup
                size="sm"
                options={PROVIDERS}
                value={v.provider}
                onChange={(p) => setVariant(i, { provider: p })}
              />
              {variants.length > 2 && (
                <IconButton
                  name="trash-alt"
                  size="sm"
                  tooltip="Remove this variant"
                  onClick={() => setVariants((prev) => prev.filter((_, j) => j !== i))}
                />
              )}
            </div>
            <Field label="Model" className={styles.field}>
              <Input
                value={v.model}
                onChange={(e) => setVariant(i, { model: e.currentTarget.value })}
                placeholder="e.g. gpt-4o-mini"
                data-testid="compare-model"
              />
            </Field>
            <Field label="System prompt (optional)" className={styles.field}>
              <TextArea
                rows={3}
                value={v.system_prompt ?? ''}
                onChange={(e) => setVariant(i, { system_prompt: e.currentTarget.value })}
                placeholder="Empty: keep each answer's own system prompt"
                data-testid="compare-system"
              />
            </Field>
          </div>
        ))}
      </div>
      <div className={styles.row}>
        {variants.length < 4 && (
          <Button
            size="sm"
            variant="secondary"
            icon="plus"
            onClick={() => setVariants((prev) => [...prev, newVariant()])}
            data-testid="compare-add-variant"
          >
            Add variant
          </Button>
        )}
        <Checkbox
          value={baseline}
          onChange={() => setBaseline((b) => !b)}
          label="Include the original model (agent answers)"
          description="Replayed with the same saved tool responses; the other variants are also compared with it"
          data-testid="compare-baseline"
        />
        <Input
          className={styles.name}
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          placeholder="Name (optional)"
          data-testid="compare-name"
        />
        <Button
          size="sm"
          icon="play"
          disabled={!ready || busy || !status?.enabled}
          onClick={askToRun}
          data-testid="compare-run"
        >
          Run comparison…
        </Button>
        {busy && <Spinner inline />}
      </div>

      {plan && !plan.within_limit && (
        <Alert
          severity="error"
          title="Too many model calls"
          onRemove={() => setPlan(null)}
          data-testid="compare-too-many"
        >
          This comparison {plan.estimated ? 'may make up to' : 'would make'} {plan.calls} model calls (
          {plan.cases.length} answers × {plan.variants.length} variants); the limit is {plan.max_calls}{' '}
          (REPLAY_MAX_CALLS). Pick fewer answers or variants.
        </Alert>
      )}
      <ConfirmModal
        isOpen={Boolean(plan && plan.within_limit)}
        title={`Make ${plan?.estimated ? 'up to ' : ''}${plan?.calls ?? 0} model calls?`}
        body={
          plan ? (
            <div data-testid="compare-confirm">
              <p>
                {plan.cases.length} {plan.cases.length === 1 ? 'answer' : 'answers'} × {plan.variants.length} variants ={' '}
                <strong>
                  {plan.estimated ? 'up to ' : ''}
                  {plan.calls} model calls
                </strong>{' '}
                (limit {plan.max_calls}). Your provider bills each call. Your workflows and tools are not run.
              </p>
              {agents.length > 0 && (
                <p data-testid="compare-confirm-agents">
                  {agents.length} {agents.length === 1 ? 'answer is an agent' : 'answers are agents'}: each replay may
                  make its original tool calls + 2 model calls ({agents.map((c) => c.calls_per_variant).join(', ')}),
                  answered from the saved tool responses. It stops as soon as the model answers.
                  {plan.baseline ? ' The original model is included as a variant.' : ''}
                </p>
              )}
              {noToolData.length > 0 && (
                <p>
                  {noToolData.length} answers could use tools, but none of their tool calls were saved (older runs):
                  they are replayed with no tools and labelled <em>no tool data</em>.
                </p>
              )}
              {unavailable.length > 0 && (
                <p>
                  {unavailable.length} picked answers have no prompt to replay any more (n8n deleted them and no review
                  kept a copy). They make no call.
                </p>
              )}
              {masked.length > 0 && (
                <p>
                  {masked.length} answers are replayed from the masked copy saved with their review: n8n no longer has
                  the original text.
                </p>
              )}
            </div>
          ) : null
        }
        confirmText={`Run ${plan?.estimated ? 'up to ' : ''}${plan?.calls ?? 0} calls`}
        confirmVariant="primary"
        onConfirm={run}
        onDismiss={() => setPlan(null)}
      />

      {error && (
        <Alert severity="error" title="Comparison failed" onRemove={() => setError(null)} data-testid="compare-error">
          {error}
        </Alert>
      )}

      {open && <CompareGrid comparison={open} styles={styles} />}
      {open && open.status !== 'running' && (
        <ComparisonCostBox key={`cost-${open.id}`} client={client} comparisonId={open.id} />
      )}
      {open && open.status !== 'running' && <ScoreBox key={open.id} client={client} comparisonId={open.id} />}

      <h4 className={styles.h}>Saved comparisons</h4>
      {saved.length === 0 ? (
        <div className={styles.muted}>None yet.</div>
      ) : (
        <table className={styles.table} data-testid="compare-saved">
          <tbody>
            {saved.map((c) => (
              <tr key={c.id}>
                <td className={styles.td}>
                  <Button size="sm" variant="secondary" fill="text" onClick={() => show(c.id)}>
                    {c.name ?? `Comparison of ${c.cases.length} answers`}
                  </Button>
                </td>
                <td className={styles.td}>
                  <span className={styles.muted}>
                    {c.variants.map((v) => `${v.label}: ${v.model}${v.system_prompt ? ' + prompt' : ''}`).join(' · ')}
                  </span>
                </td>
                <td className={styles.td}>
                  <span className={styles.muted}>
                    {c.calls_done}/{c.calls_planned} calls · {c.status} · {new Date(c.created_at).toLocaleString()}
                  </span>
                </td>
                <td className={styles.td}>
                  {c.status !== 'running' && (
                    <ConfirmButton
                      size="sm"
                      confirmText="Delete comparison"
                      confirmVariant="destructive"
                      onConfirm={() => remove(c.id)}
                    >
                      Delete
                    </ConfirmButton>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
};

const callMeta = (r: Replay) =>
  [
    r.input_tokens === null && r.output_tokens === null
      ? 'tokens not reported'
      : `${formatNumber(r.input_tokens ?? 0)} in · ${formatNumber(r.output_tokens ?? 0)} out`,
    r.duration_ms === null ? null : formatDuration(r.duration_ms),
    r.source === 'masked_copy' ? 'masked copy' : null,
  ]
    .filter(Boolean)
    .join(' · ');

/** Answers side by side: one row per picked answer, the original first, then one column per variant. */
export const CompareGrid: React.FC<{ comparison: Comparison; styles: ReturnType<typeof getStyles> }> = ({
  comparison: c,
  styles,
}) => {
  const replays = c.replays ?? [];
  const cell = (k: ComparisonCase, v: number) =>
    replays.find((r) => stepKey(r) === stepKey(k) && r.variant_index === v);
  const totals = c.variants.map((_, v) => {
    const rs = replays.filter((r) => r.variant_index === v);
    const timed = rs.filter((r) => r.duration_ms !== null);
    return {
      input: rs.reduce((n, r) => n + (r.input_tokens ?? 0), 0),
      output: rs.reduce((n, r) => n + (r.output_tokens ?? 0), 0),
      avgMs: timed.length ? timed.reduce((n, r) => n + (r.duration_ms ?? 0), 0) / timed.length : null,
      errors: rs.filter((r) => r.error).length,
    };
  });
  return (
    <div className={styles.grid} data-testid="compare-grid">
      <div className={styles.row}>
        <strong>{c.name ?? 'Comparison'}</strong>
        <span className={styles.muted}>
          {c.calls_done}/{c.calls_planned} calls · {c.status}
        </span>
        {c.status === 'running' && <Spinner inline />}
      </div>
      <div className={styles.scroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th className={styles.th}>Answer</th>
              <th className={styles.th}>Original</th>
              {c.variants.map((v) => (
                <th key={v.label} className={styles.th}>
                  {v.baseline ? "Original model (each answer's own)" : `${v.label}: ${v.model}`}{' '}
                  <span className={styles.muted}>
                    ({v.provider}
                    {v.system_prompt ? ', own system prompt' : ''})
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {c.cases.map((k) => {
              const any = c.variants.map((_, v) => cell(k, v)).find(Boolean);
              return (
                <tr key={stepKey(k)} data-testid="compare-row">
                  <td className={styles.td}>
                    {any?.workflow_name ?? 'Run'} · {k.node_name}{' '}
                    <span className={styles.muted}>#{k.execution_id}</span>
                  </td>
                  <td className={styles.td}>
                    <pre className={styles.answer}>{any?.original_answer ?? ''}</pre>
                    {any?.original_model && <div className={styles.muted}>{any.original_model}</div>}
                  </td>
                  {c.variants.map((v, i) => {
                    const r = cell(k, i);
                    return (
                      <td key={v.label} className={styles.td} data-testid="compare-cell">
                        {!r ? (
                          c.status === 'running' ? (
                            <Spinner inline />
                          ) : (
                            <span className={styles.muted}>not run</span>
                          )
                        ) : r.error ? (
                          <div className={styles.error}>{r.error}</div>
                        ) : (
                          <pre className={styles.answer}>{r.answer}</pre>
                        )}
                        {r && <AgentStatus replay={r} />}
                        {r && <div className={styles.muted}>{callMeta(r)}</div>}
                        {r?.agent && r.agent.tool_calls.length > 0 && (
                          <details>
                            <summary className={styles.muted}>
                              Tool calls ({r.agent.tool_calls.length}, {r.agent.model_calls} model calls)
                            </summary>
                            <AgentCalls agent={r.agent} />
                          </details>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            <tr data-testid="compare-totals">
              <td className={styles.td} colSpan={2}>
                <strong>Total</strong>
              </td>
              {totals.map((t, i) => (
                <td key={i} className={styles.td}>
                  <span className={styles.muted}>
                    {formatNumber(t.input)} in · {formatNumber(t.output)} out
                    {t.avgMs !== null ? ` · avg ${formatDuration(t.avgMs)}` : ''} · {t.errors}{' '}
                    {t.errors === 1 ? 'error' : 'errors'}
                  </span>
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      {replays.some((r) => r.tool_mode === 'no_tool_data') && (
        <div className={styles.muted}>
          Some original answers could use tools but had no saved tool calls: those were replayed with no tools, which
          alone can change an answer, and are not agent tests.
        </div>
      )}
      {replays.some((r) => r.agent?.status === 'diverged') && (
        <div className={styles.muted}>
          A diverged answer made a tool call the original run did not make, so it had no saved response. It is shown
          here but left out of the score.
        </div>
      )}
      <div className={styles.muted}>Saved prompts and answers are masked.</div>
    </div>
  );
};

const getStyles = (theme: GrafanaTheme2) => ({
  wrap: css({ display: 'flex', flexDirection: 'column', gap: theme.spacing(1), padding: theme.spacing(1, 0) }),
  h: css({ margin: theme.spacing(1, 0, 0), fontSize: theme.typography.h5.fontSize }),
  row: css({ display: 'flex', alignItems: 'center', gap: theme.spacing(1), flexWrap: 'wrap' }),
  muted: css({ color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize }),
  field: css({ marginBottom: 0, marginTop: theme.spacing(1) }),
  name: css({ width: 240 }),
  variants: css({
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
    gap: theme.spacing(1),
  }),
  variant: css({
    padding: theme.spacing(1),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
  }),
  table: css({ width: '100%', borderCollapse: 'collapse' }),
  th: css({
    textAlign: 'left',
    padding: theme.spacing(0.5, 1),
    borderBottom: `1px solid ${theme.colors.border.medium}`,
    verticalAlign: 'bottom',
  }),
  td: css({
    padding: theme.spacing(0.5, 1),
    borderBottom: `1px solid ${theme.colors.border.weak}`,
    verticalAlign: 'top',
  }),
  grid: css({ marginTop: theme.spacing(1) }),
  scroll: css({ overflowX: 'auto' }),
  answer: css({
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    margin: 0,
    maxHeight: 200,
    overflow: 'auto',
    minWidth: 200,
  }),
  error: css({ color: theme.colors.error.text }),
});
