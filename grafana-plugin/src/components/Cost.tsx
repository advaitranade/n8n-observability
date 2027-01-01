import React, { useEffect, useState } from 'react';
import { css } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';
import { Alert, Button, Spinner, Tooltip, useStyles2 } from '@grafana/ui';
import type { SidecarClient } from '../api';
import type {
  ComparisonCost,
  CostBrief,
  CostLine,
  CostReport,
  CostSummary,
  ModelPrice,
  PriceFileState,
} from '../types';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const NO_PRICE = 'no price set';

/** A cost in the file's currency: "~" when some of its tokens are estimates. Small costs keep their digits. */
export function formatCost(value: number, currency: string, estimated = false): string {
  const digits = value === 0 ? 2 : value < 0.01 ? 4 : value < 1 ? 3 : 2;
  let text: string;
  try {
    text = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(value);
  } catch {
    text = `${value.toFixed(digits)} ${currency}`;
  }
  return `${estimated ? '~' : ''}${text}`;
}

const tokens = (n: number | null) => (n === null ? '—' : n.toLocaleString('en-US'));

function costText(c: CostBrief): string {
  if (c.cost === null) {
    return NO_PRICE;
  }
  return formatCost(c.cost, c.currency, c.estimated || Boolean(c.price_estimated)) + (c.complete ? '' : ' +');
}

const EARLIEST_PRICE_HINT =
  '~: some runs are older than the first price downloaded, so the earliest known price is used.';

/** A date and time in short, as the browser shows it. */
export function shortDate(iso: string | null | undefined): string {
  if (!iso) {
    return '—';
  }
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Where a price came from, in words. */
export function priceSource(p: ModelPrice | null): string {
  if (!p) {
    return NO_PRICE;
  }
  if (p.source === 'auto') {
    const entry = p.model ? ` "${p.model}"` : '';
    return `LiteLLM${entry}, since ${shortDate(p.since)}`;
  }
  return 'your prices file';
}

function costHint(c: CostBrief): string {
  const parts: string[] = [];
  if (c.estimated) {
    parts.push('~: some tokens are n8n estimates (the provider reported no usage).');
  }
  if (c.price_estimated) {
    parts.push(EARLIEST_PRICE_HINT);
  }
  if (!c.complete) {
    parts.push(
      `No price set for ${c.unpriced_models.join(', ')}${c.cost !== null ? ': "+" means their cost is not included.' : '.'} Add them to your prices file.`
    );
  }
  return parts.join(' ');
}

/** A cost in a table cell or a field: "—" without tokens, "no price set" without prices. */
export const CostValue: React.FC<{ cost: CostBrief | null | undefined; testId?: string }> = ({ cost, testId }) => {
  if (!cost) {
    return <span data-testid={testId}>—</span>;
  }
  const hint = costHint(cost);
  const text = <span data-testid={testId}>{costText(cost)}</span>;
  return hint ? (
    <Tooltip content={hint}>
      <span tabIndex={0}>{text}</span>
    </Tooltip>
  ) : (
    text
  );
};

const lineCost = (l: CostLine, currency: string) =>
  l.cost === null ? NO_PRICE : formatCost(l.cost, currency, l.estimated || Boolean(l.price_estimated));

/** "in / out" per million tokens, and per search for rerank models. */
function priceText(p: ModelPrice | null, currency: string): string {
  if (!p) {
    return NO_PRICE;
  }
  const money = (v: number | null | undefined) => (v === null || v === undefined ? '—' : formatCost(v, currency));
  const parts: string[] = [];
  if (p.input_per_million !== null || p.output_per_million !== null) {
    parts.push(`${money(p.input_per_million)} / ${money(p.output_per_million)}`);
  }
  if (p.per_search !== null && p.per_search !== undefined) {
    parts.push(`${money(p.per_search)} per search`);
  }
  return parts.join(', ') || NO_PRICE;
}

const ModelTable: React.FC<{ lines: CostLine[]; currency: string; testId: string }> = ({ lines, currency, testId }) => {
  const styles = useStyles2(getStyles);
  return (
    <table className={styles.table} data-testid={testId}>
      <thead>
        <tr>
          <th className={styles.th}>Model</th>
          <th className={styles.th}>Calls</th>
          <th className={styles.th}>Input tokens</th>
          <th className={styles.th}>Output tokens</th>
          <th className={styles.th}>Price per million (in / out)</th>
          <th className={styles.th}>Price from</th>
          <th className={styles.th}>Cost</th>
        </tr>
      </thead>
      <tbody>
        {lines.map((l) => (
          <tr key={l.model} data-testid="cost-model-row">
            <td className={styles.td}>{l.model}</td>
            <td className={styles.td}>{l.calls}</td>
            <td className={styles.td}>{tokens(l.input_tokens)}</td>
            <td className={styles.td}>
              {tokens(l.output_tokens)}
              {l.searches !== undefined && (
                <span className={styles.muted}>
                  {' '}
                  · {l.searches === null ? 'searches not known' : `${l.searches} searches`}
                </span>
              )}
            </td>
            <td className={styles.td}>{priceText(l.price, currency)}</td>
            <td className={styles.td} data-testid="cost-price-source">
              {priceSource(l.price)}
            </td>
            <td className={styles.td}>
              {l.price_estimated ? (
                <Tooltip content={EARLIEST_PRICE_HINT}>
                  <span tabIndex={0}>{lineCost(l, currency)}</span>
                </Tooltip>
              ) : (
                lineCost(l, currency)
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
};

/** The cost of one run, per model (in the run drawer). */
export const RunCost: React.FC<{ client: SidecarClient; executionId: string }> = ({ client, executionId }) => {
  const styles = useStyles2(getStyles);
  const [cost, setCost] = useState<CostSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    client
      .executionCost(executionId, ac.signal)
      .then(setCost)
      .catch((e: unknown) => !ac.signal.aborted && setError(errorText(e)));
    return () => ac.abort();
  }, [client, executionId]);
  if (error) {
    return <span className={styles.muted}>Cost not available: {error}</span>;
  }
  if (!cost) {
    return <Spinner inline />;
  }
  if (!cost.lines.length) {
    return <span data-testid="run-cost">— (no tokens per model recorded)</span>;
  }
  return (
    <div>
      <CostValue cost={cost} testId="run-cost" />
      <ModelTable lines={cost.lines} currency={cost.currency} testId="run-cost-models" />
    </div>
  );
};

/** The cost of a comparison's model calls: each variant's replays and the AI judge. */
export const ComparisonCostBox: React.FC<{ client: SidecarClient; comparisonId: string }> = ({
  client,
  comparisonId,
}) => {
  const styles = useStyles2(getStyles);
  const [cost, setCost] = useState<ComparisonCost | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    client
      .comparisonCost(comparisonId, ac.signal)
      .then(setCost)
      .catch(() => undefined);
    return () => ac.abort();
  }, [client, comparisonId]);
  if (!cost) {
    return null;
  }
  return (
    <div className={styles.row} data-testid="comparison-cost">
      <strong>Cost:</strong>
      {cost.variants.map((v) => (
        <span key={v.label}>
          {v.label} ({v.model}) <CostValue cost={v.lines.length ? v : null} />
        </span>
      ))}
      {cost.judge.lines.length > 0 && (
        <span>
          AI judge <CostValue cost={cost.judge} />
        </span>
      )}
      <span>
        · total{' '}
        <CostValue
          cost={cost.variants.some((v) => v.lines.length) || cost.judge.lines.length ? cost.total : null}
          testId="comparison-cost-total"
        />
      </span>
    </div>
  );
};

interface ViewProps {
  client: SidecarClient;
  from: number;
  to: number;
  workflow: string[];
}

/** Where prices come from: your file and the automatic prices, when each was last updated, and "Refresh prices". */
export const PriceSources: React.FC<{ client: SidecarClient; prices: PriceFileState; onRefreshed: () => void }> = ({
  client,
  prices,
  onRefreshed,
}) => {
  const styles = useStyles2(getStyles);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const auto = prices.auto;
  const refresh = () => {
    setBusy(true);
    setMessage(null);
    client
      .refreshPrices()
      .then((r) => {
        setMessage(
          r.ok
            ? { ok: true, text: `Prices updated: ${r.changed} new or changed.` }
            : { ok: false, text: `Not updated: ${r.error}. The last good prices are kept.` }
        );
        onRefreshed();
      })
      .catch((e: unknown) => setMessage({ ok: false, text: errorText(e) }))
      .finally(() => setBusy(false));
  };
  return (
    <div className={styles.sources} data-testid="cost-price-sources">
      <div>
        <strong>Prices from:</strong> your prices file{' '}
        <span className={styles.muted}>
          {prices.loaded
            ? `(${prices.prices.length} models, changed ${shortDate(prices.updated_at)}; it wins over the automatic prices)`
            : `(${prices.error ?? 'none'})`}
        </span>
      </div>
      {auto && (
        <div className={styles.row}>
          <span>
            then automatic prices from{' '}
            <a className={styles.link} href="https://github.com/BerriAI/litellm" target="_blank" rel="noreferrer">
              LiteLLM
            </a>{' '}
            <span className={styles.muted} data-testid="cost-auto-prices">
              {auto.enabled
                ? `(${auto.model_count} models, updated ${shortDate(auto.fetched_at)}${auto.used ? '' : ', not used'})`
                : '(off)'}
            </span>
          </span>
          {auto.enabled && (
            <Button
              size="sm"
              variant="secondary"
              icon="sync"
              onClick={refresh}
              disabled={busy}
              data-testid="cost-refresh-prices"
            >
              {busy ? 'Refreshing…' : 'Refresh prices'}
            </Button>
          )}
        </div>
      )}
      {auto?.note && <div className={styles.muted}>{auto.note}</div>}
      {auto?.error && !message && (
        <div className={styles.muted} data-testid="cost-auto-error">
          Last download at {shortDate(auto.checked_at)} not used: {auto.error}. The last good prices are kept.
        </div>
      )}
      {message && (
        <div className={message.ok ? styles.muted : styles.error} data-testid="cost-refresh-message">
          {message.text}
        </div>
      )}
    </div>
  );
};

/** Cost per workflow and per model for the dashboard's time range. */
export const CostView: React.FC<ViewProps> = ({ client, from, to, workflow }) => {
  const styles = useStyles2(getStyles);
  const [reload, setReload] = useState(0);
  const key = JSON.stringify([from, to, workflow, reload]);
  const [result, setResult] = useState<{ key: string; report: CostReport | null; error: string | null }>({
    key: '',
    report: null,
    error: null,
  });
  useEffect(() => {
    const ac = new AbortController();
    const [f, t, wf] = JSON.parse(key) as [number, number, string[], number];
    client
      .cost({ from: f, to: t, workflow: wf }, ac.signal)
      .then((report) => setResult({ key, report, error: null }))
      .catch((e: unknown) => !ac.signal.aborted && setResult({ key, report: null, error: errorText(e) }));
    return () => ac.abort();
  }, [client, key]);

  if (result.key !== key && !result.report) {
    return <Spinner />;
  }
  if (result.error || !result.report) {
    return (
      <Alert severity="error" title="Cost not available">
        {result.error}
      </Alert>
    );
  }
  const r = result.report;
  const currency = r.prices.currency;
  const autoPrices = Boolean(r.prices.auto?.used && r.prices.auto.fetched_at);
  return (
    <div className={styles.view} data-testid="cost-view">
      {r.prices.loaded && r.prices.error && (
        <Alert severity="warning" title="Some prices in your file were skipped" data-testid="cost-prices-note">
          {r.prices.error}
        </Alert>
      )}
      {!r.prices.loaded && !autoPrices && (
        <Alert severity="info" title="No prices set" data-testid="cost-prices-note">
          {r.prices.error} Add prices to your prices file (PRICES_FILE, per million input and output tokens), or turn on
          automatic prices (PRICES_AUTO_UPDATE); a model without a price shows &quot;{NO_PRICE}&quot;.
        </Alert>
      )}
      <PriceSources client={client} prices={r.prices} onRefreshed={() => setReload((n) => n + 1)} />
      <div className={styles.row}>
        <strong>Total</strong> <CostValue cost={r.models.length ? r.total : null} testId="cost-total" />
        <span className={styles.muted}>
          Production runs in this time range (manual test runs are not counted), each priced as of its time.
          &quot;~&quot;: some tokens are estimates, or a run is older than the first price known.
        </span>
      </div>
      {r.workflows.length === 0 ? (
        <p className={styles.muted}>No AI tokens recorded in this time range.</p>
      ) : (
        <>
          <h5 className={styles.h}>Per workflow</h5>
          <table className={styles.table} data-testid="cost-workflows">
            <thead>
              <tr>
                <th className={styles.th}>Workflow</th>
                <th className={styles.th}>Runs with tokens</th>
                <th className={styles.th}>Input tokens</th>
                <th className={styles.th}>Output tokens</th>
                <th className={styles.th}>Cost</th>
              </tr>
            </thead>
            <tbody>
              {r.workflows.map((w) => (
                <tr key={w.workflow_id ?? ''} data-testid="cost-workflow-row">
                  <td className={styles.td}>{w.workflow_name ?? w.workflow_id ?? '—'}</td>
                  <td className={styles.td}>{w.runs}</td>
                  <td className={styles.td}>{tokens(w.input_tokens)}</td>
                  <td className={styles.td}>{tokens(w.output_tokens)}</td>
                  <td className={styles.td}>
                    <CostValue cost={{ ...w, currency }} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <h5 className={styles.h}>Per model</h5>
          <ModelTable lines={r.models} currency={currency} testId="cost-models" />
        </>
      )}
    </div>
  );
};

const getStyles = (theme: GrafanaTheme2) => ({
  view: css({ padding: theme.spacing(1), overflow: 'auto' }),
  h: css({ margin: theme.spacing(2, 0, 0.5) }),
  row: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(1),
    flexWrap: 'wrap',
    marginTop: theme.spacing(1),
  }),
  muted: css({ color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize }),
  error: css({ color: theme.colors.error.text, fontSize: theme.typography.bodySmall.fontSize }),
  link: css({ color: theme.colors.text.link }),
  sources: css({ display: 'flex', flexDirection: 'column', gap: theme.spacing(0.5), marginBottom: theme.spacing(1) }),
  table: css({ width: '100%', borderCollapse: 'collapse', marginTop: theme.spacing(0.5) }),
  th: css({
    textAlign: 'left',
    padding: theme.spacing(0.5, 1),
    borderBottom: `1px solid ${theme.colors.border.medium}`,
  }),
  td: css({ padding: theme.spacing(0.5, 1), borderBottom: `1px solid ${theme.colors.border.weak}` }),
});
