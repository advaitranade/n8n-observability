/** Badge colours: the names Grafana badges use, so the panel passes them straight through. */
export type BadgeColor = 'blue' | 'red' | 'green' | 'orange' | 'purple' | 'darkgrey' | 'brand';
import type { ErrorGroup, WebhookPayload } from './types';

export const STATUS_OPTIONS = ['success', 'error', 'running', 'waiting', 'canceled', 'crashed', 'unknown'];

export function statusColor(status: string | null | undefined): BadgeColor {
  switch (status) {
    case 'success':
      return 'green';
    case 'error':
    case 'crashed':
      return 'red';
    case 'running':
    case 'waiting':
      return 'blue';
    case 'canceled':
      return 'orange';
    default:
      return 'darkgrey';
  }
}

export function outcomeColor(tag: string | null | undefined): BadgeColor {
  if (!tag) {
    return 'darkgrey';
  }
  if (tag === 'ok') {
    return 'green';
  }
  if (tag === 'error') {
    return 'red';
  }
  if (tag.includes('fallback') || tag.includes('retry') || tag.includes('empty')) {
    return 'orange';
  }
  if (tag.includes('token') || tag.includes('cost')) {
    return 'purple';
  }
  return 'blue';
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return '–';
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  }
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

export function formatNumber(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) {
    return '–';
  }
  return new Intl.NumberFormat('en-US').format(n);
}

export function formatTimestamp(ms: number | null | undefined): string {
  if (!ms) {
    return '–';
  }
  const d = new Date(ms);
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Short local time for table cells: "Dec 30, 12:25" (24-hour). The year is added when it is not the current one. */
export function formatShortTime(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) {
    return '–';
  }
  const d = new Date(ms);
  const pad = (v: number) => String(v).padStart(2, '0');
  const year = d.getFullYear() !== new Date(now).getFullYear() ? ` ${d.getFullYear()}` : '';
  return `${MONTHS[d.getMonth()]} ${d.getDate()}${year}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "@n8n/n8n-nodes-langchain.lmChatOpenAi" -> "lmChatOpenAi" */
export function shortNodeType(type: string | null | undefined): string {
  if (!type) {
    return '';
  }
  const i = type.lastIndexOf('.');
  return i >= 0 ? type.slice(i + 1) : type;
}

export function splitList(v: string | undefined | null): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    // unresolved or "All" dashboard variables should not filter anything
    .filter((s) => s !== '' && !s.startsWith('$') && s !== 'All' && s !== '$__all');
}

export function n8nLink(row: { n8n_url: string | null; workflow_id: string | null; execution_id: string | null }, publicUrlOverride?: string): string | null {
  const base = publicUrlOverride?.trim().replace(/\/+$/, '');
  if (base && row.workflow_id && row.execution_id) {
    return `${base}/workflow/${encodeURIComponent(row.workflow_id)}/executions/${encodeURIComponent(row.execution_id)}`;
  }
  return row.n8n_url;
}

export type SortKey = 'ts' | 'duration_ms' | 'token_count' | 'workflow_name' | 'status' | 'outcome_tag';

export function sortRows<T extends Record<SortKey, unknown>>(rows: T[], key: SortKey, dir: 'asc' | 'desc'): T[] {
  const mult = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const av = a[key];
    const bv = b[key];
    if (av === bv) {
      return 0;
    }
    if (av === null || av === undefined) {
      return 1; // nulls last regardless of direction
    }
    if (bv === null || bv === undefined) {
      return -1;
    }
    if (typeof av === 'number' && typeof bv === 'number') {
      return (av - bv) * mult;
    }
    return String(av).localeCompare(String(bv)) * mult;
  });
}

/** The request to replay a workflow with: what a re-test needs, without sidecar bookkeeping. */
export function replayableRequest(p: WebhookPayload) {
  return { method: p.method, url: p.webhook_url, headers: p.headers, query: p.query, params: p.params, body: p.body };
}

export const plural = (n: number, one: string, many: string) => `${formatNumber(n)} ${n === 1 ? one : many}`;

/**
 * "20 failures · 1 item" (one item failing repeatedly) or "20 failures · 20 items · peak 20/min" (many at once).
 * The item count is "—" when no message names an item; the peak is shown when more than one failure shared a minute.
 */
export function groupSummary(g: ErrorGroup): string {
  const parts = [plural(g.count, 'failure', 'failures')];
  if (g.distinct_items !== undefined) {
    parts.push(g.distinct_items === null ? '—' : `${plural(g.distinct_items, 'item', 'items')}${g.items_sampled ? '+' : ''}`);
  }
  if ((g.peak_per_minute ?? 0) > 1) {
    parts.push(`peak ${formatNumber(g.peak_per_minute!)}/min`);
  }
  return parts.join(' · ');
}
