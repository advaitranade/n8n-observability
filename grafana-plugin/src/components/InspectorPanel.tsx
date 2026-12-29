import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { css, cx } from '@emotion/css';
import type { GrafanaTheme2, PanelProps } from '@grafana/data';
import { Alert, Badge, Button, type ComboboxOption, Icon, IconButton, Input, MultiCombobox, RadioButtonGroup, Spinner, Tooltip, useStyles2 } from '@grafana/ui';
import { SidecarClient } from '../api';
import {
  STATUS_OPTIONS,
  formatDuration,
  formatNumber,
  formatTimestamp,
  groupSummary,
  outcomeColor,
  sortRows,
  splitList,
  statusColor,
  type SortKey,
} from '../format';
import type { ExecutionList, ExecutionRow, InspectorOptions, Stats, ViewMode } from '../types';
import { ExecutionDrawer } from './ExecutionDrawer';

type Props = PanelProps<InspectorOptions>;

/** Panel width (px) from which the error groups table also shows the example message column. */
const WIDE_PANEL = 1400;

const toOptions = (values: string[]): Array<ComboboxOption<string>> => values.map((v) => ({ label: v, value: v }));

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
  const client = useMemo(() => new SidecarClient({ baseUrl: sidecarUrl, readToken: options.readToken || undefined }), [sidecarUrl, options.readToken]);
  const fixedWorkflows = useMemo(() => splitList(replaceVariables(options.workflowFilter ?? '')), [options.workflowFilter, replaceVariables]);

  const defaultView = options.defaultView ?? 'executions';
  // View follows the panel option until the user picks one; changing the option resets it.
  const [viewState, setViewState] = useState<{ forDefault: ViewMode; value: ViewMode }>({ forDefault: defaultView, value: defaultView });
  const view = viewState.forDefault === defaultView ? viewState.value : defaultView;
  const setView = (value: ViewMode) => setViewState({ forDefault: defaultView, value });

  const [status, setStatus] = useState<string[]>(() => splitList(options.defaultStatus));
  const [workflows, setWorkflows] = useState<string[]>([]);
  const [outcomes, setOutcomes] = useState<string[]>([]);
  const [signature, setSignature] = useState<string | undefined>();
  const [item, setItem] = useState<string | undefined>();
  // Failed node of the selected error group: undefined = no node filter, null = failures without a node.
  const [node, setNode] = useState<string | null | undefined>();
  const nodeKey = node === undefined ? 0 : [node];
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
  const filterKey = JSON.stringify([from, to, status, effectiveWorkflows, outcomes, signature, nodeKey, item, q, pageSize]);
  // Uses the *raw* range ("now-24h") so a dashboard auto-refresh does not throw the user back to page 1.
  const pageKey = JSON.stringify([String(timeRange.raw.from), String(timeRange.raw.to), status, effectiveWorkflows, outcomes, signature, nodeKey, item, q, pageSize]);
  const [page, setPage] = useState<{ key: string; offset: number }>({ key: pageKey, offset: 0 });
  const offset = page.key === pageKey ? page.offset : 0;
  const setOffset = (o: number) => setPage({ key: pageKey, offset: o });

  // Results are stored with the request key they belong to, so `loading` is derived rather than set.
  const requestKey = `${filterKey}|${offset}|${tick}|${sidecarUrl}`;
  const [result, setResult] = useState<{ key: string; list: ExecutionList | null; stats: Stats | null; error: string | null }>({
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
    const [f, t, st, wf, oc, sig, nk, itm, query, limit] = JSON.parse(filterKey) as [
      number,
      number,
      string[],
      string[],
      string[],
      string | undefined,
      0 | [string | null],
      string | undefined,
      string,
      number,
    ];
    const failedNode = nk === 0 ? undefined : nk[0];
    Promise.all([
      client.executions({ from: f, to: t, status: st, workflow: wf, outcome_tag: oc, error_signature: sig ?? undefined, failed_node: failedNode, error_item: itm ?? undefined, q: query || undefined, limit, offset }, ac.signal),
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
    () => toOptions(Array.from(new Set(['ok', 'error', 'fallback_triggered', 'high_tokens', ...(stats?.by_outcome ?? []).map((o) => o.outcome_tag)]))),
    [stats]
  );

  const toggleSort = useCallback((key: SortKey) => {
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'workflow_name' ? 'asc' : 'desc' }));
  }, [setSort]);

  const errorCount = stats?.by_status.find((s) => s.status === 'error')?.count ?? 0;
  const hasFilters = status.length || workflows.length || outcomes.length || signature || item || search;

  // The example column only fits on wide panels; otherwise it moves into the pattern's tooltip.
  const showExample = width >= WIDE_PANEL;

  const drillDown = (sig: string, groupNode: string | null | undefined, it?: string) => {
    setSignature(sig);
    setNode(groupNode);
    setItem(it);
    setView('executions');
  };

  const sortHeader = (key: SortKey, label: string, className?: string) => (
    <th className={cx(styles.th, styles.sortable, className)} onClick={() => toggleSort(key)} aria-sort={sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      {label}
      {sort.key === key && <Icon name={sort.dir === 'asc' ? 'arrow-up' : 'arrow-down'} size="xs" className={styles.sortIcon} />}
    </th>
  );

  return (
    <div className={styles.root} style={{ width, height }} data-testid="n8n-inspector">
      {options.showStats && stats && (
        <div className={styles.stats}>
          <Stat label="Executions" value={formatNumber(stats.total)} />
          <Stat label="Errors" value={formatNumber(errorCount)} tone={errorCount ? 'error' : undefined} hint={stats.total ? `${((errorCount / stats.total) * 100).toFixed(1)}%` : undefined} />
          <Stat label="Avg duration" value={formatDuration(stats.avg_duration_ms)} />
          <Stat label="Tokens" value={formatNumber(stats.total_tokens)} />
          <Stat label="Error groups" value={formatNumber(stats.error_groups.length)} />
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
          ]}
        />
        <div className={styles.filter}>
          <MultiCombobox<string> placeholder="Status" options={toOptions(STATUS_OPTIONS)} value={status} onChange={(v) => setStatus(v.map((o) => o.value))} isClearable width={22} aria-label="Status filter" />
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
          <MultiCombobox<string> placeholder="Outcome" options={outcomeOptions} value={outcomes} onChange={(v) => setOutcomes(v.map((o) => o.value))} isClearable width={24} aria-label="Outcome filter" />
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
              setSearch('');
            }}
          >
            Clear
          </Button>
        ) : null}
        <div className={styles.spacer} />
        {loading && <Spinner inline />}
        <IconButton name="sync" tooltip="Refresh" onClick={() => setTick((n) => n + 1)} />
      </div>

      {signature && view === 'executions' && (
        <div className={styles.signatureChip}>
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
        </div>
      )}

      {error && (
        <Alert severity="error" title="Telemetry sidecar request failed" className={styles.alert}>
          {error}
        </Alert>
      )}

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
                <th className={cx(styles.th, styles.grow)}>Error message</th>
                {sortHeader('duration_ms', 'Duration', styles.num)}
                {sortHeader('token_count', 'Tokens', styles.num)}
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
                  <td className={styles.td} title={r.workflow_id ?? undefined}>
                    {r.workflow_name ?? r.workflow_id ?? '—'}
                  </td>
                  <td className={styles.td}>
                    <Badge text={r.status} color={statusColor(r.status)} />
                  </td>
                  <td className={styles.td}>{r.outcome_tag ? <Badge text={r.outcome_tag} color={outcomeColor(r.outcome_tag)} /> : '—'}</td>
                  <td className={styles.td}>{r.failed_node ?? '—'}</td>
                  <td className={cx(styles.td, styles.errorCell)}>
                    {r.error_message ? (
                      <Tooltip content={r.error_message} placement="top-start">
                        <span>{r.error_message}</span>
                      </Tooltip>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className={cx(styles.td, styles.num)}>{formatDuration(r.duration_ms)}</td>
                  <td className={cx(styles.td, styles.num)}>{formatNumber(r.token_count)}</td>
                  <td className={cx(styles.td, styles.mono)}>{formatTimestamp(r.ts)}</td>
                </tr>
              ))}
              {!loading && rows.length === 0 && !error && (
                <tr>
                  <td colSpan={9} className={styles.empty}>
                    No executions in this time range. Point n8n&apos;s Error Workflow and the telemetry sub-workflow at the sidecar to start collecting.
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
                  onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget && drillDown(g.error_signature, g.failed_node)}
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
                            key={t.item}
                            type="button"
                            className={styles.itemChip}
                            title={`Show executions for ${t.item}`}
                            data-testid="group-item"
                            onClick={(e) => {
                              e.stopPropagation();
                              drillDown(g.error_signature, g.failed_node, t.item);
                            }}
                          >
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
                </tr>
              ))}
              {!loading && (stats?.error_groups.length ?? 0) === 0 && !error && (
                <tr>
                  <td colSpan={showExample ? 6 : 5} className={styles.empty}>
                    No errors in this time range 🎉
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      {view === 'executions' && list && list.total > pageSize && (
        <div className={styles.pager}>
          <span>
            {offset + 1}–{Math.min(offset + pageSize, list.total)} of {formatNumber(list.total)}
          </span>
          <IconButton name="angle-left" tooltip="Previous page" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - pageSize))} />
          <IconButton name="angle-right" tooltip="Next page" disabled={offset + pageSize >= list.total} onClick={() => setOffset(offset + pageSize)} />
        </div>
      )}

      {selected && <ExecutionDrawer row={selected} client={client} n8nPublicUrl={options.n8nPublicUrl} onClose={() => setSelected(null)} />}
    </div>
  );
};

const Stat: React.FC<{ label: string; value: string; hint?: string; tone?: 'error' }> = ({ label, value, hint, tone }) => {
  const styles = useStyles2(getStyles);
  return (
    <div className={styles.stat}>
      <div className={styles.statLabel}>{label}</div>
      <div className={cx(styles.statValue, tone === 'error' && styles.statError)}>
        {value}
        {hint && <span className={styles.statHint}>{hint}</span>}
      </div>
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
  statValue: css({ fontSize: theme.typography.h4.fontSize, fontWeight: theme.typography.fontWeightMedium, fontVariantNumeric: 'tabular-nums' }),
  statError: css({ color: theme.colors.error.text }),
  statHint: css({ marginLeft: theme.spacing(1), fontSize: theme.typography.bodySmall.fontSize, color: theme.colors.text.secondary }),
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
  tableWrap: css({ flex: 1, overflow: 'auto', border: `1px solid ${theme.colors.border.weak}`, borderRadius: theme.shape.radius.default }),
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
  grow: css({ width: '35%' }),
  num: css({ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }),
  td: css({ padding: theme.spacing(0.5, 1), borderBottom: `1px solid ${theme.colors.border.weak}`, whiteSpace: 'nowrap', verticalAlign: 'middle' }),
  errorCell: css({ maxWidth: 420, overflow: 'hidden', textOverflow: 'ellipsis', color: theme.colors.text.secondary }),
  mono: css({ fontFamily: theme.typography.fontFamilyMonospace }),
  row: css({
    cursor: 'pointer',
    '&:hover': { background: theme.colors.action.hover },
    '&:focus-visible': { outline: `2px solid ${theme.colors.primary.border}`, outlineOffset: -2 },
  }),
  rowSelected: css({ background: theme.colors.action.selected }),
  groupText: css({ maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis', color: theme.colors.text.secondary }),
  groupNode: css({ fontFamily: theme.typography.fontFamily, fontSize: theme.typography.bodySmall.fontSize, color: theme.colors.text.disabled }),
  groupTooltip: css({ display: 'flex', flexDirection: 'column', gap: theme.spacing(0.5), maxWidth: 480, wordBreak: 'break-word' }),
  itemsCell: css({ whiteSpace: 'normal', minWidth: 80, maxWidth: 260 }),
  items: css({ display: 'flex', gap: theme.spacing(0.5), flexWrap: 'wrap' }),
  seen: css({ lineHeight: 1.4, color: theme.colors.text.secondary }),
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
  empty: css({ padding: theme.spacing(4), textAlign: 'center', color: theme.colors.text.secondary, whiteSpace: 'normal' }),
  pager: css({ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: theme.spacing(1), fontSize: theme.typography.bodySmall.fontSize }),
});
