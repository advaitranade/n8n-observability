import React, { useState } from 'react';
import { css } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';
import { Badge, RadioButtonGroup, useStyles2 } from '@grafana/ui';
import type { SidecarClient } from '../api';
import type { AgentReplayDetails, Replay, ReplayToolCall, ReplayToolData, ToolKind } from '../types';

const json = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

const STATUS: Record<AgentReplayDetails['status'], { text: string; color: 'green' | 'orange' | 'red' | 'blue' }> = {
  answered: { text: 'Answered with the saved tool responses', color: 'green' },
  diverged: { text: 'Diverged: a tool call had no saved response', color: 'orange' },
  limit: { text: 'Stopped at its call limit', color: 'red' },
  error: { text: 'Failed', color: 'red' },
};

/** How an agent replay went, in one badge. */
export const AgentStatus: React.FC<{ replay: Pick<Replay, 'tool_mode' | 'agent'> }> = ({ replay }) => {
  if (replay.tool_mode === 'no_tool_data') {
    return (
      <Badge
        text="No tool data: replayed with no tools"
        color="purple"
        icon="info-circle"
        data-testid="agent-no-tool-data"
      />
    );
  }
  if (!replay.agent) {
    return null;
  }
  const s = STATUS[replay.agent.status];
  return (
    <Badge
      text={s.text}
      color={s.color}
      icon={replay.agent.status === 'answered' ? 'check' : 'exclamation-triangle'}
      data-testid="agent-status"
    />
  );
};

/** The original run's tools and saved calls, with a read/write label per tool that you can change. */
export const ToolDataSummary: React.FC<{
  data: ReplayToolData;
  workflowId: string | null;
  client: SidecarClient;
}> = ({ data, workflowId, client }) => {
  const styles = useStyles2(getStyles);
  const [kinds, setKinds] = useState<Record<string, { kind: ToolKind; source: 'auto' | 'yours' }>>(() =>
    Object.fromEntries(data.tools.map((t) => [t.name, { kind: t.effective_kind, source: t.kind_source }]))
  );
  const [error, setError] = useState<string | null>(null);

  const setKind = async (name: string, value: 'auto' | ToolKind) => {
    if (!workflowId) {
      return;
    }
    setError(null);
    try {
      const r = await client.setToolKind(workflowId, name, value === 'auto' ? null : value);
      const auto = data.tools.find((t) => t.name === name)!.kind;
      setKinds((k) => ({ ...k, [name]: { kind: r.kind ?? auto, source: r.kind_source } }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className={styles.box} data-testid="tool-data">
      <div className={styles.muted}>
        {data.calls.length} saved tool call{data.calls.length === 1 ? '' : 's'} from the original run answer the
        model&apos;s tool calls. No tool is run. A write tool (it sends or changes something) is shown as{' '}
        <em>would have called</em>; its text may differ from the original, its recipients and record ids may not.
      </div>
      <table className={styles.table}>
        <tbody>
          {data.tools.map((t) => {
            const k = kinds[t.name]!;
            return (
              <tr key={t.name} data-testid={`tool-${t.name}`}>
                <td>
                  <code>{t.name}</code>
                  {t.schema_source === 'rebuilt' && (
                    <span className={styles.muted}> · arguments rebuilt from the run</span>
                  )}
                </td>
                <td className={styles.muted}>{data.calls.filter((c) => c.tool_name === t.name).length} saved</td>
                <td>
                  <RadioButtonGroup
                    size="sm"
                    disabled={!workflowId}
                    options={[
                      { label: `Auto (${t.kind})`, value: 'auto', description: t.kind_reason },
                      {
                        label: 'Read',
                        value: 'read',
                        description: 'Only looks things up: its arguments must match exactly',
                      },
                      {
                        label: 'Write',
                        value: 'write',
                        description: 'Sends or changes something: its text may differ',
                      },
                    ]}
                    value={k.source === 'yours' ? k.kind : 'auto'}
                    onChange={(v) => setKind(t.name, v as 'auto' | ToolKind)}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {error && <div className={styles.error}>{error}</div>}
    </div>
  );
};

const CALL_STATUS: Record<ReplayToolCall['status'], string> = {
  matched: 'saved response',
  draft_differs: 'saved response, different draft',
  no_saved_response: 'no saved response',
  final_answer: 'final answer',
};

/** Each tool call a model made in a replay: what it asked for, what it was answered with, and the original beside it. */
export const AgentCalls: React.FC<{ agent: AgentReplayDetails }> = ({ agent }) => {
  const styles = useStyles2(getStyles);
  return (
    <div className={styles.box} data-testid="agent-calls">
      <div className={styles.muted}>
        {agent.model_calls} model call{agent.model_calls === 1 ? '' : 's'} (limit {agent.max_calls}) ·{' '}
        {agent.tool_calls.length} tool call
        {agent.tool_calls.length === 1 ? '' : 's'} · {agent.saved_calls} saved in the original run
      </div>
      {agent.tool_calls.map((c, i) => (
        <div key={i} className={styles.call} data-testid="agent-call">
          <div className={styles.row}>
            <code>{c.tool_name}</code>
            {c.would_have_called && <Badge text="would have called (not run)" color="blue" />}
            <Badge
              text={CALL_STATUS[c.status]}
              color={c.status === 'no_saved_response' ? 'orange' : c.status === 'final_answer' ? 'green' : 'blue'}
            />
            {c.assumed && (
              <Badge
                text="approval assumed"
                color="purple"
                tooltip="A person approved the original draft, not this one"
              />
            )}
            {c.not_verified.length > 0 && (
              <Badge
                text={`${c.not_verified.some((p) => /to|recipient|email/i.test(p)) ? 'recipient' : 'value'} not verified`}
                color="purple"
                tooltip={`Only the masked value is known: ${c.not_verified.join(', ')}`}
              />
            )}
          </div>
          {c.reason && <div className={styles.muted}>{c.reason}</div>}
          {c.drafts.length > 0 ? (
            <div className={styles.sideBySide} data-testid="agent-drafts">
              <div className={styles.head}>This replay</div>
              <div className={styles.head}>Original</div>
              {c.drafts.map((d) => (
                <React.Fragment key={d.path}>
                  <pre className={styles.pre}>{`${d.path}\n${d.replay}`}</pre>
                  <pre className={styles.pre}>{`${d.path}\n${d.original}`}</pre>
                </React.Fragment>
              ))}
            </div>
          ) : c.status !== 'final_answer' && (c.would_have_called || c.original_seq === null) ? (
            <div className={styles.sideBySide}>
              <div className={styles.head}>Arguments</div>
              <div className={styles.head}>Original call</div>
              <pre className={styles.pre}>{json(c.arguments)}</pre>
              <pre className={styles.pre}>{c.original_arguments === null ? '(none)' : json(c.original_arguments)}</pre>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
};

const getStyles = (theme: GrafanaTheme2) => ({
  box: css({ marginTop: theme.spacing(1) }),
  row: css({ display: 'flex', alignItems: 'center', gap: theme.spacing(1), flexWrap: 'wrap' }),
  muted: css({ color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize }),
  error: css({ color: theme.colors.error.text, fontSize: theme.typography.bodySmall.fontSize }),
  table: css({ marginTop: theme.spacing(0.5), borderSpacing: `${theme.spacing(1)} ${theme.spacing(0.5)}` }),
  call: css({
    marginTop: theme.spacing(1),
    paddingLeft: theme.spacing(1),
    borderLeft: `2px solid ${theme.colors.border.medium}`,
  }),
  sideBySide: css({
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: theme.spacing(1),
    marginTop: theme.spacing(0.5),
  }),
  head: css({ fontSize: theme.typography.bodySmall.fontSize, fontWeight: theme.typography.fontWeightMedium }),
  pre: css({
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    margin: 0,
    maxHeight: 200,
    overflow: 'auto',
    fontSize: theme.typography.bodySmall.fontSize,
  }),
});
