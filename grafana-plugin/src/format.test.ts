import { tokenLabel } from './components/TokenCount';
import { formatDuration, formatNumber, formatShortTime, formatTimestamp, groupSummary, n8nLink, outcomeColor, shortNodeType, sortRows, splitList, statusColor } from './format';
import { buildQueryString } from './api';

describe('format helpers', () => {
  it('formats durations', () => {
    expect(formatDuration(null)).toBe('–');
    expect(formatDuration(250)).toBe('250 ms');
    expect(formatDuration(2500)).toBe('2.50 s');
    expect(formatDuration(42_000)).toBe('42.0 s');
    expect(formatDuration(125_000)).toBe('2m 5s');
  });

  it('formats numbers', () => {
    expect(formatNumber(1234567)).toBe('1,234,567');
    expect(formatNumber(null)).toBe('–');
  });

  it('maps statuses and outcome tags to badge colors', () => {
    expect(statusColor('success')).toBe('green');
    expect(statusColor('error')).toBe('red');
    expect(statusColor('whatever')).toBe('darkgrey');
    expect(outcomeColor('ok')).toBe('green');
    expect(outcomeColor('fallback_triggered')).toBe('orange');
    expect(outcomeColor('high_tokens')).toBe('purple');
    expect(outcomeColor('custom')).toBe('blue');
  });

  it('shortens node types', () => {
    expect(shortNodeType('@n8n/n8n-nodes-langchain.lmChatOpenAi')).toBe('lmChatOpenAi');
    expect(shortNodeType(null)).toBe('');
  });

  it('splits lists and ignores unresolved/all variables', () => {
    expect(splitList(' a, b ,,')).toEqual(['a', 'b']);
    expect(splitList('$workflow')).toEqual([]);
    expect(splitList('All')).toEqual([]);
  });

  it('builds n8n links with optional override', () => {
    const row = { n8n_url: 'http://sidecar-default/x', workflow_id: 'w 1', execution_id: '9' };
    expect(n8nLink(row)).toBe('http://sidecar-default/x');
    expect(n8nLink(row, 'https://n8n.example.com/')).toBe('https://n8n.example.com/workflow/w%201/executions/9');
  });

  it('sorts rows with nulls last', () => {
    const rows = [
      { ts: 1, duration_ms: null, token_count: 1, workflow_name: 'b', status: 'x', outcome_tag: null },
      { ts: 2, duration_ms: 5, token_count: 2, workflow_name: 'a', status: 'x', outcome_tag: null },
      { ts: 3, duration_ms: 1, token_count: 3, workflow_name: 'c', status: 'x', outcome_tag: null },
    ];
    expect(sortRows(rows, 'duration_ms', 'desc').map((r) => r.ts)).toEqual([2, 3, 1]);
    expect(sortRows(rows, 'duration_ms', 'asc').map((r) => r.ts)).toEqual([3, 2, 1]);
    expect(sortRows(rows, 'workflow_name', 'asc').map((r) => r.workflow_name)).toEqual(['a', 'b', 'c']);
  });

  it('builds query strings', () => {
    expect(buildQueryString({ a: 1, b: ['x', 'y'], c: undefined, d: '', e: [] })).toBe('?a=1&b=x%2Cy');
    expect(buildQueryString({})).toBe('');
  });
});

describe('groupSummary', () => {
  const base = { error_signature: 's', sample_message: null, workflow_count: 1, last_seen: 0 };
  it('tells one item failing repeatedly from many failing together', () => {
    expect(groupSummary({ ...base, count: 20, distinct_items: 1, peak_per_minute: 1 })).toBe('20 failures · 1 item');
    expect(groupSummary({ ...base, count: 20, distinct_items: 20, peak_per_minute: 20 })).toBe('20 failures · 20 items · peak 20/min');
    expect(groupSummary({ ...base, count: 3, distinct_items: null, peak_per_minute: 1 })).toBe('3 failures · —');
    expect(groupSummary({ ...base, count: 5000, distinct_items: 20000, items_sampled: true, peak_per_minute: 1 })).toMatch(/items\+$/);
  });
  it('degrades to the count on sidecars without item data', () => {
    expect(groupSummary({ ...base, count: 1 })).toBe('1 failure');
  });
});

describe('short time and token labels', () => {
  it('formats table times as "Dec 30, 12:25", with the year only when it is not this year', () => {
    const t = new Date(2026, 11, 30, 12, 25, 41).getTime();
    expect(formatShortTime(t, new Date(2026, 11, 31).getTime())).toBe('Dec 30, 12:25');
    expect(formatShortTime(new Date(2026, 0, 3, 7, 5).getTime(), t)).toBe('Jan 3, 07:05');
    expect(formatShortTime(t, new Date(2027, 1, 1).getTime())).toBe('Dec 30 2026, 12:25');
    expect(formatShortTime(null)).toBe('–');
    expect(formatTimestamp(t)).toBe('2026-12-30 12:25:41');
  });

  it('says "1 token", "tokens" otherwise, ~ for estimates, and the bare number without the unit', () => {
    expect(tokenLabel(1)).toBe('1 token');
    expect(tokenLabel(0)).toBe('0 tokens');
    expect(tokenLabel(1234)).toBe('1,234 tokens');
    expect(tokenLabel(11, true)).toBe('~11 tokens');
    expect(tokenLabel(1, true)).toBe('~1 token');
    expect(tokenLabel(11, true, false)).toBe('~11');
    expect(tokenLabel(null)).toBe('—');
  });
});
