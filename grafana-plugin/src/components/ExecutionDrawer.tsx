import React, { useEffect, useMemo, useState } from 'react';
import { css, cx } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';
import {
  Alert,
  Badge,
  Button,
  ClipboardButton,
  Collapse,
  Drawer,
  JSONFormatter,
  LinkButton,
  Spinner,
  Tab,
  TabContent,
  TabsBar,
  useStyles2,
} from '@grafana/ui';
import { SidecarError, type SidecarClient } from '../api';
import {
  formatDuration,
  formatNumber,
  formatTimestamp,
  n8nLink,
  outcomeColor,
  replayableRequest,
  shortNodeType,
  statusColor,
} from '../format';
import type {
  ExecutionRow,
  InspectedNode,
  Inspection,
  ItemsBlock,
  LlmInfo,
  ReplayStatus,
  Review,
  WebhookPayload,
} from '../types';
import type { PickedStep } from './ComparePanel';
import { ReplayBox } from './ReplayBox';
import { RunCost } from './Cost';
import { ReviewBox } from './ReviewBox';
import { ESTIMATE_NOTE, TokenCount } from './TokenCount';

const isEstimate = (l: LlmInfo) => l.tokens_estimated ?? l.estimated;

interface Props {
  row: ExecutionRow;
  client: SidecarClient;
  n8nPublicUrl?: string;
  onClose: () => void;
  /** Shows every run with this correlation id in the panel. */
  onShowCorrelation?: (correlationId: string) => void;
  /** Adds an AI answer to the Replay tab's comparison. */
  onPickStep?: (step: PickedStep) => void;
  /** Answers already added (execution, node, run). */
  pickedKeys?: string[];
}

/** How a run got its correlation id. */
const CORRELATION_SOURCE: Record<string, string> = {
  ingest: 'sent with the event',
  retry: 'inherited from the retried run',
  webhook: 'read from the webhook request',
};

const TAG_SOURCE: Record<string, string> = {
  workflow: 'sent by the workflow',
  derived: 'set by the sidecar',
};

const EMPTY_CHECK: Record<string, string> = {
  ai: 'AI step',
  result: 'final result',
};

type TabId = 'nodes' | 'llm' | 'webhook' | 'telemetry';

export const ExecutionDrawer: React.FC<Props> = ({
  row,
  client,
  n8nPublicUrl,
  onClose,
  onShowCorrelation,
  onPickStep,
  pickedKeys,
}) => {
  const styles = useStyles2(getStyles);
  const [tab, setTab] = useState<TabId>('nodes');
  type Result = { id: string; data: Inspection | null; error: { message: string; status: number } | null };
  const [result, setResult] = useState<Result | null>(null);
  const executionId = row.execution_id;
  const current = result && result.id === executionId ? result : null;
  const loading = Boolean(executionId) && !current;
  const data = current?.data ?? null;
  const error = executionId
    ? (current?.error ?? null)
    : { message: 'This telemetry record has no n8n execution id (the execution was not saved by n8n).', status: 0 };

  useEffect(() => {
    if (!executionId) {
      return;
    }
    const ac = new AbortController();
    client
      .inspect(executionId, ac.signal)
      .then((d) => setResult({ id: executionId, data: d, error: null }))
      .catch((e: unknown) => {
        if (!ac.signal.aborted) {
          setResult({
            id: executionId,
            data: null,
            error: {
              message: e instanceof Error ? e.message : String(e),
              status: e instanceof SidecarError ? e.status : 0,
            },
          });
        }
      });
    return () => ac.abort();
  }, [executionId, client]);

  // Reviews of the AI answers; they keep their prompt and answer after n8n deletes the run.
  type Reviews = { id: string; items: Review[]; error: string | null };
  const [reviewState, setReviewState] = useState<Reviews | null>(null);
  const reviews = reviewState && reviewState.id === executionId ? reviewState : null;
  useEffect(() => {
    if (!executionId) {
      return;
    }
    const ac = new AbortController();
    client
      .reviews(executionId, ac.signal)
      .then((items) => setReviewState({ id: executionId, items, error: null }))
      .catch((e: unknown) => {
        if (!ac.signal.aborted) {
          setReviewState({ id: executionId, items: [], error: e instanceof Error ? e.message : String(e) });
        }
      });
    return () => ac.abort();
  }, [executionId, client]);
  // Replay is off until the sidecar has the Replay webhook, its token and READ_TOKEN.
  const [replayStatus, setReplayStatus] = useState<ReplayStatus | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    client
      .replayStatus(ac.signal)
      .then(setReplayStatus)
      .catch((e: unknown) => {
        if (!ac.signal.aborted) {
          setReplayStatus({
            enabled: false,
            reason: `Replay is not available: ${e instanceof Error ? e.message : String(e)}`,
            providers: [],
            max_output_tokens: 0,
          });
        }
      });
    return () => ac.abort();
  }, [client]);

  const reviewKey = (node: string, runIndex: number) => `${node}\u0000${runIndex}`;
  const reviewFor = (node: string, runIndex: number) =>
    reviews?.items.find((r) => reviewKey(r.node_name, r.run_index) === reviewKey(node, runIndex));
  const onReviewChange = (node: string, runIndex: number) => (saved: Review | null) =>
    setReviewState((prev) => {
      const others = (prev && prev.id === executionId ? prev.items : []).filter(
        (r) => reviewKey(r.node_name, r.run_index) !== reviewKey(node, runIndex)
      );
      return { id: executionId!, items: saved ? [...others, saved] : others, error: null };
    });

  const link = n8nLink({ ...row, n8n_url: data?.n8n_url ?? row.n8n_url }, n8nPublicUrl);
  const llmNodes = useMemo(() => (data?.nodes ?? []).filter((n) => n.llm), [data]);
  // Reviews whose answer is not in what n8n returned (n8n deleted the run's data): shown from the saved copy.
  const savedOnly = (reviews?.items ?? []).filter(
    (r) => !llmNodes.some((n) => n.name === r.node_name && n.run_index === r.run_index)
  );
  const approx = data?.llm_summary.tokens_estimated ? '~' : '';
  const timeline = useMemo(() => {
    const nodes = data?.nodes ?? [];
    const starts = nodes.map((n) => n.start_time).filter((t): t is number => t !== null);
    const t0 = starts.length ? Math.min(...starts) : 0;
    const t1 = Math.max(t0 + 1, ...nodes.map((n) => (n.start_time ?? t0) + (n.execution_time_ms ?? 0)));
    return { t0, span: t1 - t0 };
  }, [data]);

  const title = (
    <div className={styles.title}>
      <span>Execution {row.execution_id ?? '(unsaved)'}</span>
      <Badge text={data?.execution.status ?? row.status} color={statusColor(data?.execution.status ?? row.status)} />
      {row.outcome_tag && <Badge text={row.outcome_tag} color={outcomeColor(row.outcome_tag)} />}
    </div>
  );

  const correlationId = row.correlation_id ?? null;
  const correlation = correlationId ? (
    onShowCorrelation ? (
      <Button
        size="sm"
        variant="secondary"
        fill="text"
        icon="link"
        className={styles.mono}
        tooltip={`Show every run with correlation id ${correlationId}`}
        onClick={() => onShowCorrelation(correlationId)}
        data-testid="correlation-link"
      >
        {correlationId}
      </Button>
    ) : (
      <span className={styles.mono}>{correlationId}</span>
    )
  ) : null;

  const subtitle = (
    <div className={styles.subtitle}>
      <span>{data?.execution.workflow_name ?? row.workflow_name ?? row.workflow_id}</span>
      <span>·</span>
      <span>{formatTimestamp(row.ts)}</span>
      <span>·</span>
      <span>{formatDuration(data?.execution.duration_ms ?? row.duration_ms)}</span>
      {data?.execution.mode && (
        <>
          <span>·</span>
          <span>{data.execution.mode}</span>
        </>
      )}
      {correlation && (
        <>
          <span>·</span>
          <span>Correlation id</span>
          {correlation}
        </>
      )}
      <div className={styles.actions}>
        {link && (
          <LinkButton
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            icon="external-link-alt"
            size="sm"
            variant="primary"
          >
            Open in n8n
          </LinkButton>
        )}
        {row.execution_id && (
          <ClipboardButton getText={() => row.execution_id ?? ''} size="sm" variant="secondary" icon="copy">
            Copy ID
          </ClipboardButton>
        )}
      </div>
    </div>
  );

  const tabs = (
    <TabsBar>
      <Tab
        label="Nodes"
        active={tab === 'nodes'}
        onChangeTab={() => setTab('nodes')}
        counter={data?.nodes.length ?? null}
        icon="sitemap"
      />
      <Tab
        label="LLM"
        active={tab === 'llm'}
        onChangeTab={() => setTab('llm')}
        counter={data?.llm_summary.calls || null}
        icon="ai"
      />
      <Tab label="Webhook" active={tab === 'webhook'} onChangeTab={() => setTab('webhook')} icon="link" />
      <Tab label="Telemetry" active={tab === 'telemetry'} onChangeTab={() => setTab('telemetry')} icon="database" />
    </TabsBar>
  );

  return (
    // Drawer ignores `subtitle` when `title` is not a string, so both are rendered inside the title node.
    <Drawer
      title={
        <div className={styles.header}>
          {title}
          {subtitle}
        </div>
      }
      tabs={tabs}
      onClose={onClose}
      size="lg"
    >
      <TabContent className={styles.content}>
        {loading && (
          <div className={styles.loading}>
            <Spinner inline /> Loading execution from n8n…
          </div>
        )}

        {error && tab !== 'telemetry' && tab !== 'webhook' && (
          <Alert
            severity={error.status === 404 ? 'warning' : 'error'}
            title={error.status === 404 ? 'Execution data no longer in n8n' : 'Could not load execution details'}
          >
            {error.message}
            {error.status === 404 && ' The sidecar still has the telemetry record; see the Telemetry tab.'}
          </Alert>
        )}

        {tab === 'nodes' && data && (
          <>
            {data.execution.error && (
              <Alert
                severity="error"
                title={`Failed at ${data.execution.error.node ?? data.execution.last_node_executed ?? 'unknown node'}`}
              >
                {data.execution.error.message}
              </Alert>
            )}
            {data.nodes.length === 0 && (
              <div className={styles.muted}>n8n returned no node run data for this execution.</div>
            )}
            {data.nodes.map((n, i) => (
              <NodeCard key={`${n.name}-${n.run_index}`} node={n} index={i} t0={timeline.t0} span={timeline.span} />
            ))}
          </>
        )}

        {tab === 'llm' && data && (
          <>
            <div className={styles.llmSummary}>
              <SummaryItem label="LLM calls" value={String(data.llm_summary.calls)} />
              <SummaryItem label="Prompt tokens" value={`${approx}${formatNumber(data.llm_summary.prompt_tokens)}`} />
              <SummaryItem
                label="Response tokens"
                value={`${approx}${formatNumber(data.llm_summary.completion_tokens)}`}
              />
              {data.llm_summary.reasoning_tokens !== null && data.llm_summary.reasoning_tokens !== undefined && (
                <SummaryItem label="Reasoning tokens" value={formatNumber(data.llm_summary.reasoning_tokens)} />
              )}
              <SummaryItem label="Total tokens" value={`${approx}${formatNumber(data.llm_summary.total_tokens)}`} />
            </div>
            {data.llm_summary.tokens_estimated && (
              <div className={styles.muted} data-testid="llm-estimate-note">
                ~ {ESTIMATE_NOTE}
              </div>
            )}
            {llmNodes.length === 0 && (
              <div className={styles.muted}>No AI / LangChain nodes detected in this execution.</div>
            )}
            {llmNodes.map((n) => (
              <div key={`${n.name}-${n.run_index}`} className={styles.llmCard}>
                <div className={styles.llmHeader}>
                  <strong>{n.name}</strong>
                  <span className={styles.muted}>{shortNodeType(n.type)}</span>
                  {n.llm!.model && <Badge text={n.llm!.model} color="purple" icon="ai" />}
                  {n.llm!.total_tokens !== null && (
                    <span className={styles.muted}>
                      <TokenCount
                        total={n.llm!.total_tokens}
                        estimated={isEstimate(n.llm!)}
                        prompt={n.llm!.prompt_tokens}
                        completion={n.llm!.completion_tokens}
                        reasoning={n.llm!.reasoning_tokens}
                        testId="llm-call-tokens"
                      />
                      {n.llm!.tokens_counted_on && ` · counted on ${n.llm!.tokens_counted_on}`}
                    </span>
                  )}
                </div>
                <TextBlock label="Prompt" text={n.llm!.prompt} />
                <TextBlock label="Response" text={n.llm!.response} />
                {executionId && (
                  <ReviewBox
                    key={reviewFor(n.name, n.run_index)?.updated_at ?? 'new'}
                    executionId={executionId}
                    nodeName={n.name}
                    runIndex={n.run_index}
                    prompt={n.llm!.prompt}
                    answer={n.llm!.response}
                    model={n.llm!.model}
                    review={reviewFor(n.name, n.run_index)}
                    client={client}
                    onChange={onReviewChange(n.name, n.run_index)}
                  />
                )}
                {executionId && (
                  <ReplayBox
                    executionId={executionId}
                    nodeName={n.name}
                    runIndex={n.run_index}
                    status={replayStatus}
                    client={client}
                    onAddToComparison={
                      onPickStep &&
                      (() =>
                        onPickStep({
                          execution_id: executionId,
                          node_name: n.name,
                          run_index: n.run_index,
                          workflow_name: data?.execution.workflow_name ?? row.workflow_name,
                          model: n.llm!.model,
                          prompt: n.llm!.prompt,
                        }))
                    }
                    added={pickedKeys?.includes(`${executionId}\u0000${n.name}\u0000${n.run_index}`)}
                  />
                )}
              </div>
            ))}
          </>
        )}

        {tab === 'llm' && !loading && executionId && savedOnly.length > 0 && (
          <div data-testid="saved-reviews">
            <div className={styles.muted}>Saved reviews (prompt and answer as they were when reviewed)</div>
            {savedOnly.map((r) => (
              <div key={reviewKey(r.node_name, r.run_index)} className={styles.llmCard} data-testid="saved-review">
                <div className={styles.llmHeader}>
                  <strong>{r.node_name}</strong>
                  {r.run_index > 0 && <span className={styles.muted}>run {r.run_index + 1}</span>}
                  {r.model && <Badge text={r.model} color="purple" icon="ai" />}
                </div>
                <TextBlock label="Prompt" text={r.prompt} />
                <TextBlock label="Response" text={r.answer} />
                {r.corrected_answer && <TextBlock label="Corrected answer" text={r.corrected_answer} />}
                <ReviewBox
                  key={r.updated_at}
                  executionId={executionId}
                  nodeName={r.node_name}
                  runIndex={r.run_index}
                  prompt={r.prompt}
                  answer={r.answer}
                  model={r.model}
                  review={r}
                  client={client}
                  onChange={onReviewChange(r.node_name, r.run_index)}
                />
                <ReplayBox
                  executionId={executionId}
                  nodeName={r.node_name}
                  runIndex={r.run_index}
                  status={replayStatus}
                  client={client}
                  onAddToComparison={
                    onPickStep &&
                    (() =>
                      onPickStep({
                        execution_id: executionId,
                        node_name: r.node_name,
                        run_index: r.run_index,
                        workflow_name: r.workflow_name,
                        model: r.model,
                        prompt: r.prompt,
                      }))
                  }
                  added={pickedKeys?.includes(`${executionId}\u0000${r.node_name}\u0000${r.run_index}`)}
                />
              </div>
            ))}
          </div>
        )}
        {tab === 'llm' && reviews?.error && (
          <div className={styles.muted} data-testid="reviews-error">
            Reviews could not be loaded: {reviews.error}
          </div>
        )}

        {tab === 'webhook' && executionId && <WebhookTab executionId={executionId} client={client} />}
        {tab === 'webhook' && !executionId && (
          <div className={styles.muted}>This telemetry record has no n8n execution id.</div>
        )}

        {tab === 'telemetry' && (
          <div className={styles.telemetry}>
            <dl className={styles.dl}>
              <dt>Workflow</dt>
              <dd>
                {row.workflow_name ?? '—'} <span className={styles.muted}>({row.workflow_id ?? 'no id'})</span>
              </dd>
              <dt>Status</dt>
              <dd>{row.status}</dd>
              <dt>Outcome tag</dt>
              <dd data-testid="telemetry-outcome">
                {row.outcome_tag ?? '—'}
                {row.outcome_tag && row.outcome_tag_source && (
                  <span className={styles.muted}>
                    {' '}
                    ({TAG_SOURCE[row.outcome_tag_source] ?? row.outcome_tag_source})
                  </span>
                )}
              </dd>
              <dt>Empty result</dt>
              <dd data-testid="telemetry-empty-result">
                {row.empty_result === undefined || row.empty_result === null ? (
                  <span className={styles.muted}>not checked</span>
                ) : row.empty_result.length === 0 ? (
                  'none found'
                ) : (
                  row.empty_result.map((f, i) => (
                    <div key={`${f.check}:${f.node}:${i}`}>
                      <span className={styles.mono}>{f.node}</span>: {f.reason}{' '}
                      <span className={styles.muted}>({EMPTY_CHECK[f.check] ?? f.check})</span>
                    </div>
                  ))
                )}
              </dd>
              <dt>Failed node</dt>
              <dd>{row.failed_node ?? '—'}</dd>
              <dt>Error</dt>
              <dd>{row.error_message ?? '—'}</dd>
              {row.error_description && (
                <>
                  <dt>Error details</dt>
                  <dd data-testid="telemetry-error-description">{row.error_description}</dd>
                </>
              )}
              {row.error_code && (
                <>
                  <dt>Error code</dt>
                  <dd className={styles.mono} data-testid="telemetry-error-code">
                    {row.error_code}
                  </dd>
                </>
              )}
              <dt>Error group</dt>
              <dd className={styles.mono}>{row.error_signature ?? '—'}</dd>
              <dt>Duration</dt>
              <dd>{formatDuration(row.duration_ms)}</dd>
              <dt>Tokens</dt>
              <dd>
                <TokenCount
                  total={row.token_count}
                  estimated={row.token_count_estimated}
                  source={row.token_count_source}
                  testId="telemetry-tokens"
                />
              </dd>
              <dt>Cost</dt>
              <dd>{row.execution_id ? <RunCost client={client} executionId={row.execution_id} /> : '—'}</dd>
              <dt>Mode</dt>
              <dd>{row.mode ?? '—'}</dd>
              <dt>Retry of</dt>
              <dd>{row.retry_of ?? '—'}</dd>
              <dt>Correlation id</dt>
              <dd data-testid="telemetry-correlation">
                {correlationId ? (
                  <>
                    <span className={styles.mono}>{correlationId}</span>
                    {row.correlation_source && (
                      <span className={styles.muted}>
                        {' '}
                        ({CORRELATION_SOURCE[row.correlation_source] ?? row.correlation_source})
                      </span>
                    )}
                  </>
                ) : (
                  '—'
                )}
              </dd>
              <dt>Sources</dt>
              <dd data-testid="telemetry-sources">
                {[
                  row.has_error_event && 'Error Trigger',
                  row.has_run_event && 'run telemetry',
                  row.has_trace_event && 'n8n trace',
                ]
                  .filter(Boolean)
                  .join(' + ') || '—'}
              </dd>
            </dl>
            {row.metadata !== null && row.metadata !== undefined && (
              <Section label="metadata_json">
                <JsonView value={row.metadata} open={2} />
              </Section>
            )}
            {row.error_stack && <TextBlock label="Stack trace" text={row.error_stack} />}
          </div>
        )}
      </TabContent>
    </Drawer>
  );
};

const WebhookTab: React.FC<{ executionId: string; client: SidecarClient }> = ({ executionId, client }) => {
  const styles = useStyles2(getStyles);
  type WebhookResult = { id: string; payload: WebhookPayload | null; error: string | null };
  const [result, setResult] = useState<WebhookResult | null>(null);
  const current = result && result.id === executionId ? result : null;

  useEffect(() => {
    const ac = new AbortController();
    client
      .webhook(executionId, ac.signal)
      .then((payload) => setResult({ id: executionId, payload, error: null }))
      .catch((e: unknown) => {
        if (!ac.signal.aborted) {
          setResult({ id: executionId, payload: null, error: e instanceof Error ? e.message : String(e) });
        }
      });
    return () => ac.abort();
  }, [executionId, client]);

  if (!current) {
    return (
      <div className={styles.loading}>
        <Spinner inline /> Loading stored webhook data…
      </div>
    );
  }
  if (current.error) {
    return (
      <Alert severity="error" title="Could not load webhook data">
        {current.error}
      </Alert>
    );
  }
  const p = current.payload;
  if (!p) {
    return (
      <div className={styles.muted}>
        No webhook data is stored for this execution. It is captured for webhook-triggered runs shortly after the
        sidecar records them; runs started another way (schedule, manual, sub-workflow), or recorded before this
        feature, have none.
      </div>
    );
  }
  const sections: Array<[string, unknown]> = [
    ['Headers', p.headers],
    ['Query', p.query],
    ['Params', p.params],
    ['Body', p.body],
    ['Binary files (metadata only)', p.binary],
  ];
  return (
    <div className={styles.telemetry} data-testid="webhook-data">
      <div className={styles.webhookHeader}>
        {p.method && <Badge text={p.method} color="blue" />}
        <span className={styles.mono}>{p.webhook_url ?? '(no webhook URL recorded)'}</span>
        <div className={styles.actions}>
          <ClipboardButton
            getText={() => JSON.stringify(replayableRequest(p), null, 2)}
            size="sm"
            variant="primary"
            icon="copy"
          >
            Copy JSON
          </ClipboardButton>
        </div>
      </div>
      <div className={styles.muted}>
        From node “{p.node_name ?? 'unknown'}” · captured {formatTimestamp(p.captured_at)} · auth headers removed,
        passwords and tokens masked
      </div>
      {p.truncated && (
        <Alert severity="warning" title="Body truncated">
          The request body was larger than the sidecar&apos;s WEBHOOK_MAX_BODY_BYTES limit; only a preview was stored.
        </Alert>
      )}
      {sections
        .filter(
          ([, v]) => v !== null && v !== undefined && !(typeof v === 'object' && Object.keys(v as object).length === 0)
        )
        .map(([label, v]) => (
          <Section key={label} label={label}>
            {typeof v === 'object' ? <JsonView value={v} open={2} /> : <pre className={styles.pre}>{String(v)}</pre>}
          </Section>
        ))}
    </div>
  );
};

const NodeCard: React.FC<{ node: InspectedNode; index: number; t0: number; span: number }> = ({
  node,
  index,
  t0,
  span,
}) => {
  const styles = useStyles2(getStyles);
  const [open, setOpen] = useState(node.status === 'error');
  const left = node.start_time !== null ? ((node.start_time - t0) / span) * 100 : 0;
  const w = Math.max(0.75, ((node.execution_time_ms ?? 0) / span) * 100);

  const label = (
    <div className={styles.nodeLabel} data-testid="node-row">
      <span className={styles.nodeIndex}>{index + 1}</span>
      <span className={styles.nodeName}>{node.name}</span>
      <span className={styles.muted}>{shortNodeType(node.type)}</span>
      {node.run_index > 0 && <span className={styles.muted}>run {node.run_index + 1}</span>}
      <Badge text={node.status} color={statusColor(node.status)} />
      {node.llm?.total_tokens ? (
        <TokenCount
          badge
          total={node.llm.total_tokens}
          estimated={isEstimate(node.llm)}
          prompt={node.llm.prompt_tokens}
          completion={node.llm.completion_tokens}
          reasoning={node.llm.reasoning_tokens}
          testId="node-tokens"
        />
      ) : null}
      <span className={styles.nodeBar} aria-hidden>
        <span
          className={cx(styles.nodeBarFill, node.status === 'error' && styles.nodeBarError)}
          style={{ left: `${left}%`, width: `${Math.min(w, 100 - left)}%` }}
        />
      </span>
      <span className={styles.nodeTime}>{formatDuration(node.execution_time_ms)}</span>
    </div>
  );

  return (
    <Collapse label={label} isOpen={open} onToggle={() => setOpen(!open)} className={styles.collapse}>
      {node.error && (
        <Alert severity="error" title={node.error.message}>
          {node.error.description}
        </Alert>
      )}
      {node.start_time !== null && (
        <div className={styles.muted}>
          Started {formatTimestamp(node.start_time)} (+{formatDuration(node.start_time - t0)})
        </div>
      )}
      {node.llm && (node.llm.prompt || node.llm.response) && (
        <Section label={`LLM${node.llm.model ? ` · ${node.llm.model}` : ''}`}>
          <TextBlock label="Prompt" text={node.llm.prompt} />
          <TextBlock label="Response" text={node.llm.response} />
        </Section>
      )}
      <ItemsSection label="Input" blocks={node.input} />
      <ItemsSection label="Output" blocks={node.output} />
    </Collapse>
  );
};

const ItemsSection: React.FC<{ label: string; blocks: ItemsBlock[] }> = ({ label, blocks }) => {
  const styles = useStyles2(getStyles);
  const [open, setOpen] = useState(false);
  const total = blocks.reduce((a, b) => a + b.total, 0);
  return (
    <div className={styles.items}>
      <button type="button" className={styles.itemsToggle} onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? '▾' : '▸'} {label}{' '}
        <span className={styles.muted}>
          ({total} item{total === 1 ? '' : 's'})
        </span>
      </button>
      {open &&
        (blocks.length === 0 ? (
          <div className={styles.muted}>No {label.toLowerCase()} data</div>
        ) : (
          blocks.map((b) => (
            <div key={`${b.connection}-${b.index}`} className={styles.block}>
              {(blocks.length > 1 || b.connection !== 'main') && (
                <div className={styles.muted}>
                  {b.connection} [{b.index}]
                </div>
              )}
              <JsonView value={b.items} open={2} />
              {b.truncated && (
                <div className={styles.muted}>
                  Showing {b.items.length} of {b.total} items (MAX_ITEMS_PER_NODE).
                </div>
              )}
            </div>
          ))
        ))}
    </div>
  );
};

const JsonView: React.FC<{ value: unknown; open?: number }> = ({ value, open = 1 }) => {
  const styles = useStyles2(getStyles);
  return (
    <div className={styles.json}>
      <div className={styles.jsonActions}>
        <ClipboardButton
          getText={() => JSON.stringify(value, null, 2)}
          size="sm"
          variant="secondary"
          fill="text"
          icon="copy"
        >
          Copy JSON
        </ClipboardButton>
      </div>
      <JSONFormatter json={value as object} open={open} />
    </div>
  );
};

const TextBlock: React.FC<{ label: string; text: string | null }> = ({ label, text }) => {
  const styles = useStyles2(getStyles);
  if (!text) {
    return null;
  }
  return (
    <Section label={label}>
      <pre className={styles.pre}>{text}</pre>
    </Section>
  );
};

const Section: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => {
  const styles = useStyles2(getStyles);
  return (
    <div className={styles.section}>
      <div className={styles.sectionLabel}>{label}</div>
      {children}
    </div>
  );
};

const SummaryItem: React.FC<{ label: string; value: string }> = ({ label, value }) => {
  const styles = useStyles2(getStyles);
  return (
    <div className={styles.summaryItem}>
      <div className={styles.muted}>{label}</div>
      <div className={styles.summaryValue}>{value}</div>
    </div>
  );
};

const getStyles = (theme: GrafanaTheme2) => ({
  webhookHeader: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(1),
    flexWrap: 'wrap',
  }),
  header: css({ display: 'flex', flexDirection: 'column', gap: theme.spacing(1), paddingRight: theme.spacing(4) }),
  title: css({ display: 'flex', alignItems: 'center', gap: theme.spacing(1), fontSize: theme.typography.h4.fontSize }),
  subtitle: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(1),
    flexWrap: 'wrap',
    color: theme.colors.text.secondary,
    fontSize: theme.typography.bodySmall.fontSize,
  }),
  actions: css({ display: 'flex', gap: theme.spacing(1), marginLeft: 'auto' }),
  content: css({ display: 'flex', flexDirection: 'column', gap: theme.spacing(1), paddingTop: theme.spacing(2) }),
  loading: css({ display: 'flex', alignItems: 'center', gap: theme.spacing(1), color: theme.colors.text.secondary }),
  muted: css({ color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize }),
  mono: css({ fontFamily: theme.typography.fontFamilyMonospace }),
  collapse: css({ marginBottom: 0 }),
  nodeLabel: css({ display: 'flex', alignItems: 'center', gap: theme.spacing(1), width: '100%', minWidth: 0 }),
  nodeIndex: css({
    minWidth: 22,
    height: 22,
    borderRadius: '50%',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: theme.colors.background.canvas,
    border: `1px solid ${theme.colors.border.medium}`,
    fontSize: theme.typography.bodySmall.fontSize,
  }),
  nodeName: css({ fontWeight: theme.typography.fontWeightMedium, whiteSpace: 'nowrap' }),
  nodeBar: css({
    position: 'relative',
    flex: 1,
    minWidth: 60,
    height: 6,
    background: theme.colors.background.canvas,
    borderRadius: theme.shape.radius.pill,
    overflow: 'hidden',
  }),
  nodeBarFill: css({
    position: 'absolute',
    top: 0,
    bottom: 0,
    background: theme.colors.primary.main,
    borderRadius: theme.shape.radius.pill,
  }),
  nodeBarError: css({ background: theme.colors.error.main }),
  nodeTime: css({
    minWidth: 64,
    textAlign: 'right',
    fontVariantNumeric: 'tabular-nums',
    color: theme.colors.text.secondary,
  }),
  items: css({ marginTop: theme.spacing(1) }),
  itemsToggle: css({
    background: 'none',
    border: 'none',
    padding: 0,
    color: theme.colors.text.primary,
    cursor: 'pointer',
    fontWeight: theme.typography.fontWeightMedium,
  }),
  block: css({ marginTop: theme.spacing(0.5) }),
  json: css({
    position: 'relative',
    padding: theme.spacing(1),
    background: theme.colors.background.canvas,
    borderRadius: theme.shape.radius.default,
    border: `1px solid ${theme.colors.border.weak}`,
    maxHeight: 480,
    overflow: 'auto',
    fontSize: theme.typography.bodySmall.fontSize,
  }),
  jsonActions: css({ position: 'absolute', top: theme.spacing(0.5), right: theme.spacing(0.5) }),
  section: css({ marginTop: theme.spacing(1) }),
  sectionLabel: css({
    fontSize: theme.typography.bodySmall.fontSize,
    color: theme.colors.text.secondary,
    textTransform: 'uppercase',
    letterSpacing: '0.04em',
    marginBottom: theme.spacing(0.5),
  }),
  pre: css({
    margin: 0,
    padding: theme.spacing(1),
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    maxHeight: 360,
    overflow: 'auto',
    background: theme.colors.background.canvas,
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    fontSize: theme.typography.bodySmall.fontSize,
  }),
  llmSummary: css({ display: 'flex', gap: theme.spacing(1), flexWrap: 'wrap' }),
  summaryItem: css({
    flex: '1 1 120px',
    padding: theme.spacing(1),
    background: theme.colors.background.secondary,
    borderRadius: theme.shape.radius.default,
  }),
  summaryValue: css({ fontSize: theme.typography.h4.fontSize, fontVariantNumeric: 'tabular-nums' }),
  llmCard: css({
    padding: theme.spacing(1.5),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
  }),
  llmHeader: css({ display: 'flex', alignItems: 'center', gap: theme.spacing(1), flexWrap: 'wrap' }),
  telemetry: css({ display: 'flex', flexDirection: 'column', gap: theme.spacing(1) }),
  dl: css({
    display: 'grid',
    gridTemplateColumns: 'max-content 1fr',
    gap: theme.spacing(0.5, 2),
    margin: 0,
    dt: { color: theme.colors.text.secondary },
    dd: { margin: 0, wordBreak: 'break-word' },
  }),
});
