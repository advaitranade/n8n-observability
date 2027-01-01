import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { css, cx } from '@emotion/css';
import type { GrafanaTheme2, PanelProps } from '@grafana/data';
import {
  Alert,
  Badge,
  Button,
  Combobox,
  type ComboboxOption,
  Icon,
  IconButton,
  Input,
  MultiCombobox,
  RadioButtonGroup,
  Spinner,
  Tooltip,
  useStyles2,
} from '@grafana/ui';
import { SidecarClient } from '../api';
import {
  STATUS_OPTIONS,
  formatDuration,
  formatNumber,
  formatShortTime,
  plural,
  formatTimestamp,
  groupSummary,
  outcomeColor,
  sortRows,
  splitList,
  statusColor,
  type SortKey,
} from '../format';
import type {
  ExecutionList,
  ExecutionQuery,
  ExecutionRow,
  InspectorOptions,
  ReviewState,
  Stats,
  ViewMode,
} from '../types';
import { ComparePanel, stepKey, type PickedStep } from './ComparePanel';
import { CostValue, CostView } from './Cost';
import { ExecutionDrawer } from './ExecutionDrawer';
import { PollingWarnings } from './PollingWarnings';
import { ESTIMATE_NOTE, TokenCount, tokenLabel } from './TokenCount';

type Props = PanelProps<InspectorOptions>;

/** Panel width (px) from which the error groups table also shows the example message column. */
const WIDE_PANEL = 1400;

const toOptions = (values: string[]): Array<ComboboxOption<string>> => values.map((v) => ({ label: v, value: v }));

type ReviewFilter = 'reviewed' | 'good' | 'bad' | 'not_reviewed';
const REVIEW_OPTIONS: Array<ComboboxOption<ReviewFilter>> = [
  { label: 'Reviewed', value: 'reviewed', description: 'Runs with at least one reviewed AI answer' },
  { label: 'Good answers', value: 'good', description: 'Runs with an answer marked good' },
  { label: 'Bad answers', value: 'bad', description: 'Runs with an answer marked bad' },
  { label: 'Not reviewed', value: 'not_reviewed', description: 'Runs without a review' },
];
const reviewQuery = (f: ReviewFilter | undefined): Pick<ExecutionQuery, 'reviewed' | 'review_verdict'> =>
  f === 'reviewed' ? { reviewed: true } : f === 'not_reviewed' ? { reviewed: false } : f ? { review_verdict: f } : {};
const REVIEW_BADGE: Record<ReviewState, { text: string; color: 'green' | 'red' | 'orange' | 'blue' }> = {
  good: { text: 'good', color: 'green' },
  bad: { text: 'bad', color: 'red' },
  mixed: { text: 'mixed', color: 'orange' },
  noted: { text: 'noted', color: 'blue' },
};

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export const InspectorPanel: React.FC<Props> = ({ options, width, height, timeRange, replaceVariables }) => {
  const styles = useStyles2(getStyles);

  const sidecarUrl = replaceVariables(options.sidecarUrl || 'http://localhost:4000');
  const client = useMemo(
    () => new SidecarClient({ baseUrl: sidecarUrl, readToken: options.readToken || undefined }),
    [sidecarUrl, options.readToken]
  );
  const fixedWorkflows = useMemo(
    () => splitList(replaceVariables(options.workflowFilter ?? '')),
    [options.workflowFilter, replaceVariables]
  );

  const defaultView = options.defaultView ?? 'executions';
  // View follows the panel option until the user picks one; changing the option resets it.
  const [viewState, setViewState] = useState<{ forDefault: ViewMode; value: ViewMode }>({
    forDefault: defaultView,
    value: defaultView,
  });
  const view = viewState.forDefault === defaultView ? viewState.value : defaultView;
  const setView = (value: ViewMode) => setViewState({ forDefault: defaultView, value });
  // AI answers picked in the drawer for the Replay tab (its comparisons)
  const [picked, setPicked] = useState<PickedStep[]>([]);
  const pickStep = (step: PickedStep) =>
    setPicked((prev) => (prev.some((p) => stepKey(p) === stepKey(step)) ? prev : [...prev, step]));

  const [status, setStatus] = useState<string[]>(() => splitList(options.defaultStatus));
  const [workflows, setWorkflows] = useState<string[]>([]);
  const [outcomes, setOutcomes] = useState<string[]>([]);
  const [signature, setSignature] = useState<string | undefined>();
  const [item, setItem] = useState<string | undefined>();
  // Failed node of the selected error group: undefined = no node filter, null = failures without a node.
  const [node, setNode] = useState<string | null | undefined>();
  const nodeKey = node === undefined ? 0 : [node];
  // Correlation id: every run for one order/record, across error groups.
  const [correlation, setCorrelation] = useState<string | undefined>();
  /** Only runs with an empty result. */
  const [emptyOnly, setEmptyOnly] = useState(false);
  /** Reviewed runs, runs with a good or bad answer, or runs without a review. */
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter | undefined>();
  const [search, setSearch] = useState('');
  const q = useDebounced(search.trim(), 300);
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'ts', dir: 'desc' });
  const [tick, setTick] = useState(0);
  const [selected, setSelected] = useState<ExecutionRow | null>(null);

  const from = timeRange.from.valueOf();
  const to = timeRange.to.valueOf();
  const pageSize = Math.min(Math.max(options.pageSize || 100, 10), 1000);
  const effectiveWorkflows = workflows.length ? workflows : fixedWorkflows;

  // Pagination is tied to the filter set: any filter/time change implicitly returns to page 1.
  const filterKey = JSON.stringify([
    from,
    to,
    status,
    effectiveWorkflows,
    outcomes,
    signature,
    nodeKey,
    item,
    correlation,
    emptyOnly,
    reviewFilter ?? null,
    q,
    pageSize,
  ]);
  // Uses the *raw* range ("now-24h") so a dashboard auto-refresh does not throw the user back to page 1.
  const pageKey = JSON.stringify([
    String(timeRange.raw.from),
    String(timeRange.raw.to),
    status,
    effectiveWorkflows,
    outcomes,
    signature,
    nodeKey,
    item,
    correlation,
    emptyOnly,
    reviewFilter ?? null,
    q,
    pageSize,
  ]);
  const [page, setPage] = useState<{ key: string; offset: number }>({ key: pageKey, offset: 0 });
  const offset = page.key === pageKey ? page.offset : 0;
  const setOffset = (o: number) => setPage({ key: pageKey, offset: o });

  // Results are stored with the request key they belong to, so `loading` is derived rather than set.
  const requestKey = `${filterKey}|${offset}|${tick}|${sidecarUrl}`;
  const [result, setResult] = useState<{
    key: string;
    list: ExecutionList | null;
    stats: Stats | null;
    error: string | null;
  }>({
    key: '',
    list: null,
    stats: null,
    error: null,
  });
  const loading = result.key !== requestKey;
  const { list, stats } = result;
  const error = loading ? null : result.error;

  useEffect(() => {
    if (!options.autoRefreshSeconds || options.autoRefreshSeconds < 5) {
      return;
    }
    const t = setInterval(() => setTick((n) => n + 1), options.autoRefreshSeconds * 1000);
    return () => clearInterval(t);
  }, [options.autoRefreshSeconds]);

  useEffect(() => {
    const ac = new AbortController();
    const [f, t, st, wf, oc, sig, nk, itm, corr, emp, rev, query, limit] = JSON.parse(filterKey) as [
      number,
      number,
      string[],
      string[],
      string[],
      string | undefined,
      0 | [string | null],
      string | undefined,
      string | undefined,
      boolean,
      ReviewFilter | null,
      string,
      number,
    ];
    const failedNode = nk === 0 ? undefined : nk[0];
    Promise.all([
      client.executions(
        {
          from: f,
          to: t,
          status: st,
          workflow: wf,
          outcome_tag: oc,
          error_signature: sig ?? undefined,
          failed_node: failedNode,
          error_item: itm ?? undefined,
          correlation_id: corr ?? undefined,
          empty_result: emp || undefined,
          ...reviewQuery(rev ?? undefined),
          q: query || undefined,
          limit,
          offset,
        },
        ac.signal
      ),
      client.stats({ from: f, to: t, workflow: wf }, ac.signal),
    ])
      .then(([l, s]) => setResult({ key: requestKey, list: l, stats: s, error: null }))
      .catch((e: unknown) => {
        if (!ac.signal.aborted) {
          // keep the previous data visible underneath the error
          setResult((prev) => ({ ...prev, key: requestKey, error: e instanceof Error ? e.message : String(e) }));
        }
      });
    return () => ac.abort();
  }, [client, filterKey, offset, requestKey]);

  const rows = useMemo(() => sortRows(list?.items ?? [], sort.key, sort.dir), [list, sort]);

  const workflowOptions = useMemo(() => {
    const opts = (stats?.workflows ?? []).map((w) => ({
      label: w.workflow_name ?? w.workflow_id ?? 'unknown',
      value: w.workflow_id ?? w.workflow_name ?? '',
      description: `${w.count} runs · ${w.error_count} errors`,
    }));
    return opts.filter((o) => o.value);
  }, [stats]);
  const outcomeOptions = useMemo(
    () =>
      toOptions(
        Array.from(
          new Set([
            'ok',
            'error',
            'empty_result',
            'fallback_triggered',
            'high_tokens',
            ...(stats?.by_outcome ?? []).map((o) => o.outcome_tag),
          ])
        )
      ),
    [stats]
  );

  const toggleSort = useCallback(
    (key: SortKey) => {
      setSort((s) =>
        s.key === key
          ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' }
          : { key, dir: key === 'workflow_name' ? 'asc' : 'desc' }
      );
    },
    [setSort]
  );

  const errorCount = stats?.by_status.find((s) => s.status === 'error')?.count ?? 0;
  const hasGroupState = (stats?.error_groups ?? []).some((g) => g.state !== undefined);
  const [groupBusy, setGroupBusy] = useState<string | null>(null);
  const [groupError, setGroupError] = useState<string | null>(null);
  const toggleFixed = async (signature: string, failedNode: string | null, fixed: boolean) => {
    setGroupBusy(`${signature}\u0000${failedNode ?? ''}`);
    setGroupError(null);
    try {
      await client.setGroupFixed(signature, failedNode, fixed);
      setTick((n) => n + 1);
    } catch (e) {
      setGroupError(e instanceof Error ? e.message : String(e));
    } finally {
      setGroupBusy(null);
    }
  };
  const notCounted = stats?.not_counted ? stats.not_counted.manual + stats.not_counted.sub_workflow : 0;
  const hasFilters =
    status.length ||
    workflows.length ||
    outcomes.length ||
    signature ||
    item ||
    correlation ||
    emptyOnly ||
    reviewFilter ||
    search;

  // The example column only fits on wide panels; otherwise it moves into the pattern's tooltip.
  const showExample = width >= WIDE_PANEL;

  const drillDown = (
    sig: string,
    groupNode: string | null | undefined,
    it?: { item: string; kind?: 'correlation' | 'message' }
  ) => {
    setSignature(sig);
    setNode(groupNode);
    // a correlation id selects the runs carrying it; an id from the message selects runs whose message names it
    setItem(it && it.kind !== 'correlation' ? it.item : undefined);
    setCorrelation(it?.kind === 'correlation' ? it.item : undefined);
    setView('executions');
  };

  /** Every run with this correlation id, whatever its status or error group. */
  const showCorrelation = (id: string) => {
    setStatus([]);
    setOutcomes([]);
    setSignature(undefined);
    setNode(undefined);
    setItem(undefined);
    setSearch('');
    setEmptyOnly(false);
    setReviewFilter(undefined);
    setCorrelation(id);
    setSelected(null);
    setView('executions');
  };

  const sortHeader = (key: SortKey, label: string, className?: string) => (
    <th
      className={cx(styles.th, styles.sortable, className)}
      onClick={() => toggleSort(key)}
      aria-sort={sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      {label}
      {sort.key === key && (
        <Icon name={sort.dir === 'asc' ? 'arrow-up' : 'arrow-down'} size="xs" className={styles.sortIcon} />
      )}
    </th>
  );

  return (
    <div className={styles.root} style={{ width, height }} data-testid="n8n-inspector">
      {options.showStats && stats && (
        <div className={styles.stats}>
          <Stat
            label="Executions"
            value={formatNumber(stats.total)}
            hint={notCounted ? `${formatNumber(notCounted)} not counted` : undefined}
            title={
              stats.not_counted
                ? `Counted like n8n Insights: production runs only. Not counted: ${plural(stats.not_counted.manual, 'manual test run', 'manual test runs')} and ${plural(stats.not_counted.sub_workflow, 'sub-workflow run', 'sub-workflow runs')}. An error workflow's run counts under the error workflow, not the workflow that failed.`
                : undefined
            }
            testId="stat-executions"
          />
          <Stat
            label="Errors"
            value={formatNumber(errorCount)}
            tone={errorCount ? 'error' : undefined}
            hint={stats.total ? `${((errorCount / stats.total) * 100).toFixed(1)}%` : undefined}
          />
          <Stat
            label="Avg duration"
            value={formatDuration(stats.avg_duration_ms)}
            hint={
              stats.avg_active_duration_ms !== undefined &&
              stats.avg_active_duration_ms !== null &&
              stats.avg_active_duration_ms !== stats.avg_duration_ms
                ? `${formatDuration(stats.avg_active_duration_ms)} without waiting`
                : undefined
            }
            title={
              stats.avg_active_duration_ms !== undefined
                ? `Including time spent waiting (Wait nodes, forms, approvals), as n8n Insights shows it: ${formatDuration(stats.avg_duration_ms)}. Without waiting: ${formatDuration(stats.avg_active_duration_ms)}.${
                    stats.wait_unknown_runs
                      ? ` ${plural(stats.wait_unknown_runs, 'run is', 'runs are')} not read yet and counted as not waiting.`
                      : ''
                  }`
                : undefined
            }
            testId="stat-duration"
          />
          <Stat
            label="Tokens"
            value={stats.token_count_runs === 0 ? '—' : tokenLabel(stats.total_tokens, stats.total_tokens_estimated)}
            title={
              stats.total_tokens_estimated
                ? `Includes runs whose count is an n8n estimate. ${ESTIMATE_NOTE}`
                : undefined
            }
            testId="stat-tokens"
          />
          <Stat label="Error groups" value={formatNumber(stats.error_groups.length)} />
          {stats.empty_result_count !== undefined && (
            <Stat
              label="Empty results"
              value={formatNumber(stats.empty_result_count)}
              tone={stats.empty_result_count ? 'warning' : undefined}
              hint={emptyOnly ? 'filtered' : undefined}
              active={emptyOnly}
              onClick={() => setEmptyOnly((v) => !v)}
              testId="stat-empty-results"
            />
          )}
        </div>
      )}

      <div className={styles.toolbar}>
        <RadioButtonGroup<ViewMode>
          size="sm"
          value={view}
          onChange={setView}
          options={[
            { label: 'Executions', value: 'executions', icon: 'list-ul' },
            { label: 'Error groups', value: 'groups', icon: 'layer-group' },
            // the Replay tab: comparisons of replayed answers ('compare' kept as the value, so saved default views still work)
            { label: picked.length ? `Replay (${picked.length})` : 'Replay', value: 'compare', icon: 'sync' },
            { label: 'Cost', value: 'cost', icon: 'dollar-alt' },
          ]}
        />
        {view !== 'compare' && (
          <>
            <div className={styles.filter}>
              <MultiCombobox<string>
                placeholder="Status"
                options={toOptions(STATUS_OPTIONS)}
                value={status}
                onChange={(v) => setStatus(v.map((o) => o.value))}
                isClearable
                width={22}
                aria-label="Status filter"
              />
            </div>
            <div className={styles.filter}>
              <MultiCombobox<string>
                placeholder={fixedWorkflows.length ? `Workflow (${fixedWorkflows.join(', ')})` : 'Workflow'}
                options={workflowOptions}
                value={workflows}
                onChange={(v) => setWorkflows(v.map((o) => o.value))}
                isClearable
                width={28}
                aria-label="Workflow filter"
              />
            </div>
            <div className={styles.filter}>
              <MultiCombobox<string>
                placeholder="Outcome"
                options={outcomeOptions}
                value={outcomes}
                onChange={(v) => setOutcomes(v.map((o) => o.value))}
                isClearable
                width={24}
                aria-label="Outcome filter"
              />
            </div>
            {stats?.empty_result_count !== undefined && (
              <Button
                size="sm"
                variant={emptyOnly ? 'primary' : 'secondary'}
                fill={emptyOnly ? 'solid' : 'outline'}
                icon="file-blank"
                onClick={() => {
                  setEmptyOnly((v) => !v);
                  setView('executions');
                }}
                aria-pressed={emptyOnly}
                tooltip="Successful runs whose AI step or final result was empty"
                data-testid="empty-result-toggle"
              >
                Empty results ({formatNumber(stats.empty_result_count)})
              </Button>
            )}
            <div className={styles.filter}>
              <Combobox<ReviewFilter>
                placeholder="Reviewed"
                options={REVIEW_OPTIONS}
                value={reviewFilter ?? null}
                onChange={(o) => {
                  setReviewFilter(o?.value);
                  setView('executions');
                }}
                isClearable
                width={20}
                aria-label="Review filter"
                data-testid="review-filter"
              />
            </div>
            <Input
              className={styles.search}
              prefix={<Icon name="search" />}
              placeholder="Search id, node, error…"
              value={search}
              onChange={(e) => setSearch(e.currentTarget.value)}
              aria-label="Search executions"
            />
            {hasFilters ? (
              <Button
                size="sm"
                variant="secondary"
                fill="text"
                icon="times"
                onClick={() => {
                  setStatus([]);
                  setWorkflows([]);
                  setOutcomes([]);
                  setSignature(undefined);
                  setNode(undefined);
                  setItem(undefined);
                  setCorrelation(undefined);
                  setEmptyOnly(false);
                  setReviewFilter(undefined);
                  setSearch('');
                }}
              >
                Clear
              </Button>
            ) : null}
          </>
        )}
        <div className={styles.spacer} />
        {loading && <Spinner inline />}
        <IconButton name="sync" tooltip="Refresh" onClick={() => setTick((n) => n + 1)} />
      </div>

      {(signature || correlation || emptyOnly || reviewFilter) && view === 'executions' && (
        <div className={styles.signatureChip}>
          {signature && (
            <>
              <Icon name="layer-group" /> Error group: <code>{signature}</code>
              <IconButton
                name="times"
                size="sm"
                tooltip="Remove error group filter"
                onClick={() => {
                  setSignature(undefined);
                  setNode(undefined);
                  setItem(undefined);
                }}
              />
              {node !== undefined && (
                <>
                  <span>Node:</span> <code data-testid="node-filter">{node ?? '(none)'}</code>
                </>
              )}
              {item && (
                <>
                  <span>Item:</span> <code data-testid="item-filter">{item}</code>
                  <IconButton name="times" size="sm" tooltip="Remove item filter" onClick={() => setItem(undefined)} />
                </>
              )}
            </>
          )}
          {correlation && (
            <>
              <Icon name="link" /> Correlation id: <code data-testid="correlation-filter">{correlation}</code>
              <IconButton
                name="times"
                size="sm"
                tooltip="Remove correlation id filter"
                onClick={() => setCorrelation(undefined)}
              />
            </>
          )}
          {emptyOnly && (
            <span data-testid="empty-result-filter">
              <Icon name="file-blank" /> Empty results only
              <IconButton
                name="times"
                size="sm"
                tooltip="Remove empty result filter"
                onClick={() => setEmptyOnly(false)}
              />
            </span>
          )}
          {reviewFilter && (
            <span data-testid="review-filter-chip">
              <Icon name="comment-alt" /> {REVIEW_OPTIONS.find((o) => o.value === reviewFilter)?.label}
              <IconButton
                name="times"
                size="sm"
                tooltip="Remove review filter"
                onClick={() => setReviewFilter(undefined)}
              />
            </span>
          )}
        </div>
      )}

      {groupError && (
        <Alert
          severity="error"
          title="Could not change the error group"
          className={styles.alert}
          onRemove={() => setGroupError(null)}
        >
          {groupError}
        </Alert>
      )}
      <PollingWarnings client={client} refreshKey={requestKey} />
      {error && (
        <Alert severity="error" title="Telemetry sidecar request failed" className={styles.alert}>
          {error}
        </Alert>
      )}

      {view === 'cost' ? (
        <CostView client={client} from={from} to={to} workflow={effectiveWorkflows} />
      ) : view === 'compare' ? (
        <ComparePanel client={client} picked={picked} onPickedChange={setPicked} />
      ) : (
        <div className={styles.tableWrap}>
          {view === 'executions' ? (
            <table className={styles.table}>
              <thead>
                <tr>
                  <th className={styles.th}>Execution</th>
                  {sortHeader('workflow_name', 'Workflow')}
                  {sortHeader('status', 'Status')}
                  {sortHeader('outcome_tag', 'Outcome')}
                  <th className={styles.th}>Failed node</th>
                  <th className={styles.th}>Error message</th>
                  {sortHeader('duration_ms', 'Duration', styles.num)}
                  {sortHeader('token_count', 'Tokens', styles.num)}
                  <th className={cx(styles.th, styles.num)}>Cost</th>
                  {sortHeader('ts', 'Timestamp')}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr
                    key={r.id}
                    className={cx(styles.row, selected?.id === r.id && styles.rowSelected)}
                    onClick={() => setSelected(r)}
                    onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && setSelected(r)}
                    tabIndex={0}
                    data-testid="execution-row"
                  >
                    <td className={styles.td}>
                      <span className={styles.mono}>{r.execution_id ?? '—'}</span>
                    </td>
                    <td
                      className={cx(styles.td, styles.clip, styles.workflowCell)}
                      title={[r.workflow_name, r.workflow_id].filter(Boolean).join(' · ') || undefined}
                      data-testid="row-workflow"
                    >
                      {r.workflow_name ?? r.workflow_id ?? '—'}
                    </td>
                    <td className={styles.td}>
                      <Badge text={r.status} color={statusColor(r.status)} />
                    </td>
                    <td className={styles.td}>
                      {r.outcome_tag ? <Badge text={r.outcome_tag} color={outcomeColor(r.outcome_tag)} /> : '—'}
                      {r.review_state && REVIEW_BADGE[r.review_state] && (
                        <span className={styles.reviewMark} data-testid="review-mark">
                          <Badge
                            text={REVIEW_BADGE[r.review_state].text}
                            color={REVIEW_BADGE[r.review_state].color}
                            icon="comment-alt"
                            tooltip="Reviewed: kept until its reviews are deleted"
                          />
                        </span>
                      )}
                      {r.empty_result?.length && r.outcome_tag !== 'empty_result' ? (
                        <Tooltip
                          content={`Empty result: ${r.empty_result.map((f) => `${f.node} (${f.reason})`).join(', ')}`}
                        >
                          <span className={styles.emptyMark} aria-label="Empty result" data-testid="empty-mark">
                            <Icon name="file-blank" />
                          </span>
                        </Tooltip>
                      ) : null}
                    </td>
                    <td className={cx(styles.td, styles.clip, styles.nodeCell)} title={r.failed_node ?? undefined}>
                      {r.failed_node ?? '—'}
                    </td>
                    <td className={cx(styles.td, styles.errorCell)}>
                      {r.error_message ? (
                        <Tooltip
                          content={
                            <div className={styles.errorTooltip}>
                              {r.error_description ? `${r.error_message} — ${r.error_description}` : r.error_message}
                            </div>
                          }
                          placement="top-start"
                        >
                          <span className={styles.errorText} data-testid="row-error">
                            {r.error_message}
                            {r.error_description && (
                              <span className={styles.errorDetail}> — {r.error_description}</span>
                            )}
                          </span>
                        </Tooltip>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className={cx(styles.td, styles.num)}>{formatDuration(r.duration_ms)}</td>
                    <td className={cx(styles.td, styles.num)}>
                      <TokenCount
                        total={r.token_count}
                        estimated={r.token_count_estimated}
                        source={r.token_count_source}
                        unit={false}
                        testId="row-tokens"
                      />
                    </td>
                    <td className={cx(styles.td, styles.num)}>
                      <CostValue cost={r.cost} testId="row-cost" />
                    </td>
                    <td className={cx(styles.td, styles.time)} data-testid="row-time">
                      <Tooltip content={formatTimestamp(r.ts)} placement="top-end">
                        <span tabIndex={0} aria-label={formatTimestamp(r.ts)}>
                          {formatShortTime(r.ts)}
                        </span>
                      </Tooltip>
                    </td>
                  </tr>
                ))}
                {!loading && rows.length === 0 && !error && (
                  <tr>
                    <td colSpan={10} className={styles.empty}>
                      No executions in this time range. Point n8n&apos;s Error Workflow and the telemetry sub-workflow
                      at the sidecar to start collecting.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          ) : (
            <table className={styles.table}>
              <thead>
                <tr>
                  <th className={styles.th}>Error pattern</th>
                  {showExample && <th className={styles.th}>Example</th>}
                  <th className={styles.th}>Failures</th>
                  <th className={styles.th}>Top items</th>
                  <th className={cx(styles.th, styles.num)}>Workflows</th>
                  <th className={styles.th}>First / last seen</th>
                  {hasGroupState && <th className={styles.th}>Status</th>}
                </tr>
              </thead>
              <tbody>
                {(stats?.error_groups ?? []).map((g) => (
                  <tr
                    key={`${g.error_signature}\u0000${g.failed_node ?? ''}`}
                    className={styles.row}
                    tabIndex={0}
                    data-testid="error-group-row"
                    onClick={() => drillDown(g.error_signature, g.failed_node)}
                    onKeyDown={(e) =>
                      (e.key === 'Enter' || e.key === ' ') &&
                      e.target === e.currentTarget &&
                      drillDown(g.error_signature, g.failed_node)
                    }
                  >
                    <td className={cx(styles.td, styles.mono, styles.groupText)} data-testid="group-pattern">
                      <Tooltip
                        placement="top-start"
                        content={
                          <div className={styles.groupTooltip}>
                            <div className={styles.mono}>{g.error_signature}</div>
                            {g.sample_message && <div>Example: {g.sample_message}</div>}
                          </div>
                        }
                      >
                        <span>{g.error_signature}</span>
                      </Tooltip>
                      {g.failed_node !== undefined && (
                        <div className={styles.groupNode} data-testid="group-node">
                          {g.failed_node === null ? 'no failed node' : <>in {g.failed_node}</>}
                        </div>
                      )}
                    </td>
                    {showExample && <td className={cx(styles.td, styles.groupText)}>{g.sample_message}</td>}
                    <td className={styles.td} data-testid="group-summary">
                      {g.distinct_items === null ? (
                        <Tooltip content="No message in this group names an item (order id, record id, email…), so items are not counted.">
                          <span>{groupSummary(g)}</span>
                        </Tooltip>
                      ) : (
                        groupSummary(g)
                      )}
                    </td>
                    <td className={cx(styles.td, styles.itemsCell)}>
                      {g.top_items?.length ? (
                        <div className={styles.items}>
                          {g.top_items.map((t) => (
                            <button
                              key={`${t.kind ?? 'message'}:${t.item}`}
                              type="button"
                              className={styles.itemChip}
                              title={
                                t.kind === 'correlation'
                                  ? `Correlation id ${t.item}: show these runs`
                                  : `Show executions for ${t.item}`
                              }
                              data-testid="group-item"
                              data-kind={t.kind ?? 'message'}
                              onClick={(e) => {
                                e.stopPropagation();
                                drillDown(g.error_signature, g.failed_node, t);
                              }}
                            >
                              {t.kind === 'correlation' && <Icon name="link" size="xs" className={styles.itemKind} />}
                              {t.item} <span className={styles.itemCount}>×{formatNumber(t.count)}</span>
                            </button>
                          ))}
                        </div>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className={cx(styles.td, styles.num)}>{g.workflow_count}</td>
                    <td className={cx(styles.td, styles.mono, styles.seen)} data-testid="group-seen">
                      <div title="First seen">{g.first_seen === undefined ? '—' : formatTimestamp(g.first_seen)}</div>
                      <div title="Last seen">{formatTimestamp(g.last_seen)}</div>
                    </td>
                    {hasGroupState && (
                      <td className={styles.td} data-testid="group-state">
                        <div className={styles.groupState}>
                          {g.state === 'fixed' ? (
                            <Badge
                              text="fixed"
                              color="green"
                              icon="check"
                              tooltip={`Marked fixed ${g.fixed_at ? formatTimestamp(g.fixed_at) : ''}. If it fails again it opens again and sends an alert (when alerts are set up).`}
                            />
                          ) : (
                            <Badge
                              text="open"
                              color="orange"
                              tooltip={
                                g.fixed_at
                                  ? `Failed again after it was marked fixed ${formatTimestamp(g.fixed_at)}`
                                  : 'Not marked fixed'
                              }
                            />
                          )}
                          <Button
                            size="sm"
                            variant="secondary"
                            fill="text"
                            disabled={groupBusy === `${g.error_signature}\u0000${g.failed_node ?? ''}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void toggleFixed(g.error_signature, g.failed_node ?? null, g.state !== 'fixed');
                            }}
                            data-testid="group-fix-toggle"
                          >
                            {g.state === 'fixed' ? 'Reopen' : 'Mark fixed'}
                          </Button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
                {!loading && (stats?.error_groups.length ?? 0) === 0 && !error && (
                  <tr>
                    <td colSpan={(showExample ? 6 : 5) + (hasGroupState ? 1 : 0)} className={styles.empty}>
                      No errors in this time range 🎉
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      )}

      {view === 'executions' && list && list.total > pageSize && (
        <div className={styles.pager}>
          <span>
            {offset + 1}–{Math.min(offset + pageSize, list.total)} of {formatNumber(list.total)}
          </span>
          <IconButton
            name="angle-left"
            tooltip="Previous page"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - pageSize))}
          />
          <IconButton
            name="angle-right"
            tooltip="Next page"
            disabled={offset + pageSize >= list.total}
            onClick={() => setOffset(offset + pageSize)}
          />
        </div>
      )}

      {selected && (
        <ExecutionDrawer
          row={selected}
          client={client}
          n8nPublicUrl={options.n8nPublicUrl}
          onClose={() => setSelected(null)}
          onShowCorrelation={showCorrelation}
          onPickStep={pickStep}
          pickedKeys={picked.map(stepKey)}
        />
      )}
    </div>
  );
};

const Stat: React.FC<{
  label: string;
  value: string;
  hint?: string;
  tone?: 'error' | 'warning';
  /** Makes the tile a toggle button. */
  onClick?: () => void;
  active?: boolean;
  testId?: string;
  /** Shown on hover. */
  title?: string;
}> = ({ label, value, hint, tone, onClick, active, testId, title }) => {
  const styles = useStyles2(getStyles);
  const content = (
    <>
      <div className={styles.statLabel}>{label}</div>
      <div
        className={cx(styles.statValue, tone === 'error' && styles.statError, tone === 'warning' && styles.statWarning)}
      >
        {value}
        {hint && <span className={styles.statHint}>{hint}</span>}
      </div>
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        className={cx(styles.stat, styles.statButton, active && styles.statActive)}
        onClick={onClick}
        aria-pressed={Boolean(active)}
        data-testid={testId}
      >
        {content}
      </button>
    );
  }
  return (
    <div className={styles.stat} data-testid={testId} title={title}>
      {content}
    </div>
  );
};

const getStyles = (theme: GrafanaTheme2) => ({
  root: css({ display: 'flex', flexDirection: 'column', gap: theme.spacing(1), overflow: 'hidden' }),
  stats: css({ display: 'flex', gap: theme.spacing(1), flexWrap: 'wrap' }),
  stat: css({
    flex: '1 1 120px',
    padding: theme.spacing(0.75, 1.5),
    background: theme.colors.background.secondary,
    borderRadius: theme.shape.radius.default,
    border: `1px solid ${theme.colors.border.weak}`,
  }),
  statLabel: css({ color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize }),
  statValue: css({
    fontSize: theme.typography.h4.fontSize,
    fontWeight: theme.typography.fontWeightMedium,
    fontVariantNumeric: 'tabular-nums',
  }),
  statError: css({ color: theme.colors.error.text }),
  statWarning: css({ color: theme.colors.warning.text }),
  statButton: css({
    textAlign: 'left',
    cursor: 'pointer',
    font: 'inherit',
    color: 'inherit',
    '&:hover': { borderColor: theme.colors.border.strong },
  }),
  statActive: css({
    borderColor: theme.colors.primary.border,
    boxShadow: `inset 0 0 0 1px ${theme.colors.primary.border}`,
  }),
  errorDetail: css({ color: theme.colors.text.secondary }),
  emptyMark: css({ marginLeft: theme.spacing(0.5), color: theme.colors.warning.text }),
  reviewMark: css({ marginLeft: theme.spacing(0.5) }),
  groupState: css({ display: 'flex', alignItems: 'center', gap: theme.spacing(0.5), whiteSpace: 'nowrap' }),
  statHint: css({
    marginLeft: theme.spacing(1),
    fontSize: theme.typography.bodySmall.fontSize,
    color: theme.colors.text.secondary,
  }),
  toolbar: css({ display: 'flex', gap: theme.spacing(1), alignItems: 'center', flexWrap: 'wrap' }),
  filter: css({ minWidth: 0 }),
  search: css({ width: 240 }),
  spacer: css({ flex: 1 }),
  alert: css({ marginBottom: 0 }),
  signatureChip: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(1),
    fontSize: theme.typography.bodySmall.fontSize,
    code: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 600 },
  }),
  tableWrap: css({
    flex: 1,
    overflow: 'auto',
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
  }),
  table: css({ width: '100%', borderCollapse: 'collapse', fontSize: theme.typography.bodySmall.fontSize }),
  th: css({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    textAlign: 'left',
    padding: theme.spacing(0.75, 1),
    background: theme.colors.background.secondary,
    borderBottom: `1px solid ${theme.colors.border.medium}`,
    color: theme.colors.text.secondary,
    fontWeight: theme.typography.fontWeightMedium,
    whiteSpace: 'nowrap',
  }),
  sortable: css({ cursor: 'pointer', userSelect: 'none', '&:hover': { color: theme.colors.text.primary } }),
  sortIcon: css({ marginLeft: theme.spacing(0.5) }),
  num: css({ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }),
  td: css({
    padding: theme.spacing(0.5, 1),
    borderBottom: `1px solid ${theme.colors.border.weak}`,
    whiteSpace: 'nowrap',
    verticalAlign: 'middle',
  }),
  // narrow: the full message (and n8n's details) is in the tooltip
  errorCell: css({ maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', color: theme.colors.text.secondary }),
  // long names are cut with … (full name on hover) so the Time column stays in view
  clip: css({ overflow: 'hidden', textOverflow: 'ellipsis' }),
  workflowCell: css({ maxWidth: 170 }),
  nodeCell: css({ maxWidth: 120 }),
  errorText: css({ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis' }),
  errorTooltip: css({ maxWidth: 480, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }),
  time: css({ fontFamily: theme.typography.fontFamilyMonospace, whiteSpace: 'nowrap' }),
  mono: css({ fontFamily: theme.typography.fontFamilyMonospace }),
  row: css({
    cursor: 'pointer',
    '&:hover': { background: theme.colors.action.hover },
    '&:focus-visible': { outline: `2px solid ${theme.colors.primary.border}`, outlineOffset: -2 },
  }),
  rowSelected: css({ background: theme.colors.action.selected }),
  groupText: css({ maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis', color: theme.colors.text.secondary }),
  groupNode: css({
    fontFamily: theme.typography.fontFamily,
    fontSize: theme.typography.bodySmall.fontSize,
    color: theme.colors.text.disabled,
  }),
  groupTooltip: css({
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(0.5),
    maxWidth: 480,
    wordBreak: 'break-word',
  }),
  itemsCell: css({ whiteSpace: 'normal', minWidth: 80, maxWidth: 260 }),
  items: css({ display: 'flex', gap: theme.spacing(0.5), flexWrap: 'wrap' }),
  seen: css({ lineHeight: 1.4, color: theme.colors.text.secondary }),
  itemKind: css({ marginRight: 4, color: theme.colors.text.secondary }),
  itemChip: css({
    fontFamily: theme.typography.fontFamilyMonospace,
    fontSize: theme.typography.bodySmall.fontSize,
    padding: theme.spacing(0, 0.75),
    background: theme.colors.background.secondary,
    color: theme.colors.text.primary,
    border: `1px solid ${theme.colors.border.medium}`,
    borderRadius: theme.shape.radius.pill,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    '&:hover': { borderColor: theme.colors.primary.border, background: theme.colors.action.hover },
    '&:focus-visible': { outline: `2px solid ${theme.colors.primary.border}` },
  }),
  itemCount: css({ color: theme.colors.text.secondary }),
  empty: css({
    padding: theme.spacing(4),
    textAlign: 'center',
    color: theme.colors.text.secondary,
    whiteSpace: 'normal',
  }),
  pager: css({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: theme.spacing(1),
    fontSize: theme.typography.bodySmall.fontSize,
  }),
});
