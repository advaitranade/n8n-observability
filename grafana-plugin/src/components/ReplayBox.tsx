import React, { useState } from 'react';
import { css } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';
import { Alert, Button, Field, Input, RadioButtonGroup, Spinner, TextArea, useStyles2 } from '@grafana/ui';
import type { SidecarClient } from '../api';
import { formatDuration, formatNumber } from '../format';
import type { Replay, ReplaySource, ReplayStatus } from '../types';
import { AgentCalls, AgentStatus, ToolDataSummary } from './AgentTools';

interface Props {
  executionId: string;
  nodeName: string;
  runIndex: number;
  /** null while loading, or when the sidecar could not say. */
  status: ReplayStatus | null;
  client: SidecarClient;
  /** Adds this answer to the Replay tab's comparison (when the panel offers it). */
  onAddToComparison?: () => void;
  added?: boolean;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const tokens = (r: Pick<Replay, 'input_tokens' | 'output_tokens'>) =>
  r.input_tokens === null && r.output_tokens === null
    ? 'tokens not reported'
    : `${formatNumber(r.input_tokens ?? 0)} in · ${formatNumber(r.output_tokens ?? 0)} out`;

/**
 * Sends one AI step's prompt to a model again, through the Telescope Replay workflow. It never runs the original
 * workflow or a tool, so nothing is sent and nothing is changed anywhere: an agent's tool calls are answered with
 * the responses saved from the original run.
 */
export const ReplayBox: React.FC<Props> = ({
  executionId,
  nodeName,
  runIndex,
  status,
  client,
  onAddToComparison,
  added,
}) => {
  const styles = useStyles2(getStyles);
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<ReplaySource | null>(null);
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('');
  const [system, setSystem] = useState('');
  const [user, setUser] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Replay | null>(null);
  const [earlier, setEarlier] = useState<Replay[]>([]);

  const enabled = Boolean(status?.enabled);

  const start = async () => {
    setOpen(true);
    setLoading(true);
    setError(null);
    try {
      const [src, saved] = await Promise.all([
        client.replaySource(executionId, nodeName, runIndex),
        client.replays(executionId, nodeName, runIndex).catch(() => []),
      ]);
      setSource(src);
      setProvider(src.provider ?? '');
      setModel(src.model ?? '');
      setSystem(src.system_prompt);
      setUser(src.user_prompt);
      setEarlier(saved);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await client.replay({
        execution_id: executionId,
        node_name: nodeName,
        run_index: runIndex,
        provider,
        model: model.trim(),
        system_prompt: system,
        user_prompt: user,
      });
      if (result) {
        setEarlier((prev) => [result, ...prev]);
      }
      setResult(r);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <div className={styles.row} data-testid="replay-box">
        <Button size="sm" variant="secondary" icon="sync" disabled={!enabled} onClick={start} data-testid="replay-open">
          Replay
        </Button>
        {onAddToComparison && (
          <Button
            size="sm"
            variant="secondary"
            fill="text"
            icon={added ? 'check' : 'columns'}
            disabled={added}
            onClick={onAddToComparison}
            data-testid="compare-add"
          >
            {added ? 'In the Replay tab' : 'Add to comparison'}
          </Button>
        )}
        {status && !status.enabled && (
          <span className={styles.muted} data-testid="replay-off">
            {status.reason}
          </span>
        )}
      </div>
    );
  }

  const notes = result?.notes ?? source?.notes ?? [];
  const ready = Boolean(provider && model.trim() && user.trim());
  return (
    <div className={styles.box} data-testid="replay-box">
      <div className={styles.row}>
        <span className={styles.label}>Replay</span>
        <span className={styles.muted}>
          {source?.tool_data
            ? 'Tool calls are answered from the original run. No tool and not your workflow is run: nothing is sent and nothing is changed.'
            : 'One model call with no tools. Your workflow is not run: nothing is sent and nothing is changed.'}
        </span>
        <Button
          size="sm"
          variant="secondary"
          fill="text"
          icon="times"
          onClick={() => setOpen(false)}
          data-testid="replay-close"
        >
          Close
        </Button>
      </div>
      {loading && <Spinner />}
      {source && (
        <>
          {notes.map((n) => (
            <Alert
              key={n}
              severity={source.source === 'masked_copy' && n === notes[0] ? 'warning' : 'info'}
              title=""
              className={styles.field}
              data-testid="replay-note"
            >
              {n}
            </Alert>
          ))}
          {source.tool_data && (
            <ToolDataSummary data={source.tool_data} workflowId={source.workflow_id} client={client} />
          )}
          <div className={styles.grid}>
            <Field label="Provider" className={styles.field}>
              <RadioButtonGroup
                size="sm"
                options={(status?.providers ?? ['openai', 'anthropic']).map((p) => ({
                  label: p === 'openai' ? 'OpenAI' : p === 'anthropic' ? 'Anthropic' : p,
                  value: p,
                }))}
                value={provider}
                onChange={(v) => setProvider(v)}
              />
            </Field>
            <Field label="Model" className={styles.field}>
              <Input
                value={model}
                onChange={(e) => setModel(e.currentTarget.value)}
                placeholder="e.g. gpt-4o-mini"
                data-testid="replay-model"
              />
            </Field>
          </div>
          <Field label="System prompt" className={styles.field}>
            <TextArea
              rows={3}
              value={system}
              onChange={(e) => setSystem(e.currentTarget.value)}
              data-testid="replay-system"
            />
          </Field>
          <Field label="User prompt" className={styles.field}>
            <TextArea
              rows={5}
              value={user}
              onChange={(e) => setUser(e.currentTarget.value)}
              data-testid="replay-user"
            />
          </Field>
          <div className={styles.row}>
            <Button
              size="sm"
              icon={busy ? undefined : 'play'}
              disabled={busy || !ready || !enabled}
              onClick={run}
              data-testid="replay-run"
            >
              {busy
                ? 'Waiting for the model…'
                : source.tool_data
                  ? `Replay (up to ${source.tool_data.estimated_calls} model calls)`
                  : 'Replay (1 model call)'}
            </Button>
            {!provider && <span className={styles.muted}>Pick the provider of this model.</span>}
          </div>
        </>
      )}
      {error && (
        <Alert severity="error" title="Replay failed" className={styles.field} data-testid="replay-error">
          {error}
        </Alert>
      )}
      {result && <ReplayResult replay={result} styles={styles} testId="replay-result" />}
      {earlier.length > 0 && (
        <details className={styles.field} data-testid="replay-earlier">
          <summary className={styles.muted}>Earlier replays ({earlier.length}, saved masked)</summary>
          {earlier.map((r) => (
            <ReplayResult key={r.id} replay={r} styles={styles} />
          ))}
        </details>
      )}
    </div>
  );
};

const ReplayResult: React.FC<{ replay: Replay; styles: ReturnType<typeof getStyles>; testId?: string }> = ({
  replay: r,
  styles,
  testId,
}) => (
  <div className={styles.result} data-testid={testId}>
    <div className={styles.row}>
      <strong>{r.answer_model ?? r.model}</strong>
      <AgentStatus replay={r} />
      <span className={styles.muted}>
        {tokens(r)} · {r.duration_ms === null ? '?' : formatDuration(r.duration_ms)}
        {r.edited ? ' · edited prompt' : ''}
        {r.source === 'masked_copy' ? ' · from the masked copy' : ''} · {new Date(r.created_at).toLocaleString()}
      </span>
    </div>
    {r.error ? (
      <Alert severity="error" title="The model call failed" className={styles.field}>
        {r.error}
      </Alert>
    ) : (
      <pre className={styles.answer}>{r.answer}</pre>
    )}
    {r.agent ? (
      <AgentCalls agent={r.agent} />
    ) : (
      r.original_tools.length > 0 && (
        <div className={styles.muted}>
          The original could use tools ({r.original_tools.join(', ')}); none of its tool calls were saved, so this
          replay had no tools and is not an agent test.
        </div>
      )
    )}
  </div>
);

const getStyles = (theme: GrafanaTheme2) => ({
  box: css({
    marginTop: theme.spacing(1),
    paddingTop: theme.spacing(1),
    borderTop: `1px dashed ${theme.colors.border.weak}`,
  }),
  row: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(1),
    flexWrap: 'wrap',
    marginTop: theme.spacing(1),
  }),
  grid: css({ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: theme.spacing(2), alignItems: 'end' }),
  label: css({ fontWeight: theme.typography.fontWeightMedium, marginRight: theme.spacing(0.5) }),
  muted: css({ color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize }),
  field: css({ marginTop: theme.spacing(1), marginBottom: 0 }),
  result: css({
    marginTop: theme.spacing(1),
    padding: theme.spacing(1),
    background: theme.colors.background.secondary,
    borderRadius: theme.shape.radius.default,
  }),
  answer: css({
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    margin: `${theme.spacing(1)} 0 0`,
    maxHeight: 320,
    overflow: 'auto',
  }),
});
