import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { dateTime, type PanelProps } from '@grafana/data';
import { InspectorPanel } from './InspectorPanel';
import type { InspectorOptions } from '../types';
import { inspection, jsonResponse, okRow, row, stats } from '../testFixtures';

const options: InspectorOptions = {
  sidecarUrl: 'http://sidecar.test',
  readToken: 'rt',
  n8nPublicUrl: '',
  defaultView: 'executions',
  workflowFilter: '',
  defaultStatus: '',
  pageSize: 100,
  showStats: true,
  autoRefreshSeconds: 0,
};

function renderPanel(overrides: Partial<InspectorOptions> = {}, width = 1200) {
  const from = dateTime(1766224000000);
  const to = dateTime(1766228000000);
  const props = {
    options: { ...options, ...overrides },
    width,
    height: 600,
    timeRange: { from, to, raw: { from, to } },
    replaceVariables: (s: string) => s,
  } as unknown as PanelProps<InspectorOptions>;
  return render(<InspectorPanel {...props} />);
}

describe('InspectorPanel empty results', () => {
  let fetchMock: jest.Mock;
  beforeEach(() => {
    fetchMock = jest.fn(async (url: string) => {
      if (url.includes('/api/executions')) {
        const emptyOnly = new URL(url).searchParams.get('empty_result') === 'true';
        return jsonResponse(emptyOnly ? { total: 1, items: [okRow] } : { total: 2, items: [row, okRow] });
      }
      if (url.includes('/api/stats')) {
        return jsonResponse(stats);
      }
      return jsonResponse({ message: 'nope' }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  const lastExecutionsQuery = () =>
    new URL(String([...fetchMock.mock.calls].reverse().find(([u]) => String(u).includes('/api/executions'))![0])).searchParams;

  it('shows the empty result count and filters by it from the stat tile and the toolbar', async () => {
    renderPanel();
    expect(await screen.findByTestId('stat-empty-results')).toHaveTextContent('Empty results1');
    expect(screen.getByTestId('empty-result-toggle')).toHaveTextContent('Empty results (1)');
    // a run whose sent tag was kept still shows that it was empty
    expect(await screen.findByTestId('empty-mark')).toBeInTheDocument();
    expect(lastExecutionsQuery().has('empty_result')).toBe(false);

    fireEvent.click(screen.getByTestId('stat-empty-results'));
    await waitFor(() => expect(lastExecutionsQuery().get('empty_result')).toBe('true'));
    expect(await screen.findByTestId('empty-result-filter')).toHaveTextContent('Empty results only');
    await waitFor(() => expect(screen.getAllByTestId('execution-row')).toHaveLength(1));
    expect(screen.getByTestId('stat-empty-results')).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByTestId('empty-result-toggle'));
    await waitFor(() => expect(lastExecutionsQuery().has('empty_result')).toBe(false));
    expect(screen.queryByTestId('empty-result-filter')).not.toBeInTheDocument();
  });

  it('clears the empty result filter with Clear', async () => {
    renderPanel();
    fireEvent.click(await screen.findByTestId('empty-result-toggle'));
    await screen.findByTestId('empty-result-filter');
    fireEvent.click(screen.getByRole('button', { name: /clear/i }));
    await waitFor(() => expect(screen.queryByTestId('empty-result-filter')).not.toBeInTheDocument());
    await waitFor(() => expect(lastExecutionsQuery().has('empty_result')).toBe(false));
  });
});

describe('InspectorPanel Replay tab', () => {
  it('holds the comparisons, and says "Comparisons are off" only in that tab', async () => {
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/api/replay/status')) {
        return jsonResponse({
          enabled: false,
          reason: 'Replay is off: set REPLAY_WEBHOOK_URL on the sidecar.',
          providers: [],
          max_output_tokens: 2048,
        });
      }
      if (url.includes('/api/executions')) {
        return jsonResponse({ total: 1, items: [okRow] });
      }
      if (url.includes('/api/stats')) {
        return jsonResponse(stats);
      }
      if (url.includes('/api/reviews') || url.includes('/api/comparisons')) {
        return jsonResponse({ items: [] });
      }
      return jsonResponse({ message: 'nope' }, 404);
    }) as unknown as typeof fetch;
    renderPanel();
    await screen.findAllByTestId('execution-row');
    expect(screen.queryByRole('radio', { name: /^Compare/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId('compare-off')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: /^Replay/ }));
    expect(await screen.findByTestId('compare-panel')).toBeInTheDocument();
    expect(await screen.findByTestId('compare-off')).toHaveTextContent(/Comparisons are off.*REPLAY_WEBHOOK_URL/);
    // the same comparison view as before: saved comparisons and the original-model option
    expect(screen.getByTestId('compare-baseline')).toBeInTheDocument();
    expect(screen.getByText('Saved comparisons')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: /^Executions/ }));
    await waitFor(() => expect(screen.queryByTestId('compare-off')).not.toBeInTheDocument());
  });

  it('opens on the Replay tab when it is the default view', async () => {
    global.fetch = jest.fn(async (url: string) =>
      url.includes('/api/replay/status')
        ? jsonResponse({ enabled: true, reason: null, providers: ['openai'], max_output_tokens: 2048 })
        : url.includes('/api/reviews') || url.includes('/api/comparisons')
          ? jsonResponse({ items: [] })
          : jsonResponse(url.includes('/api/stats') ? stats : { total: 0, items: [] })
    ) as unknown as typeof fetch;
    renderPanel({ defaultView: 'compare' });
    expect(await screen.findByTestId('compare-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('compare-off')).not.toBeInTheDocument();
  });
});

describe('InspectorPanel', () => {
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn(async (url: string) => {
      if (url.includes('/api/executions')) {
        return jsonResponse({ total: 2, items: [row, okRow] });
      }
      if (url.includes('/api/stats')) {
        return jsonResponse(stats);
      }
      if (url.includes('/api/n8n/execution/1042')) {
        return jsonResponse(inspection);
      }
      return jsonResponse({ message: 'nope' }, 404);
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('queries the sidecar with the dashboard time range and read token', async () => {
    renderPanel();
    await screen.findAllByTestId('execution-row');
    const [url, init] = fetchMock.mock.calls.find(([u]) => String(u).includes('/api/executions'))!;
    expect(url).toContain('http://sidecar.test/api/executions?from=1766224000000&to=1766228000000');
    expect(init.headers['X-Read-Token']).toBe('rt');
  });

  it('renders execution rows with status, outcome, failed node and stats', async () => {
    renderPanel();
    const rows = await screen.findAllByTestId('execution-row');
    expect(rows).toHaveLength(2);
    // default sort: newest first
    expect(within(rows[0]).getByText('1043')).toBeInTheDocument();
    expect(within(rows[0]).getByText('fallback_triggered')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Format Reply')).toBeInTheDocument();
    expect(screen.getByText('Error groups', { selector: 'div' })).toBeInTheDocument();
    expect(screen.getByText('50.0%')).toBeInTheDocument();
  });

  it('opens the inspector drawer on row click and loads the execution via the proxy', async () => {
    renderPanel();
    const rows = await screen.findAllByTestId('execution-row');
    fireEvent.click(rows[1]);
    expect(await screen.findByText('Execution 1042')).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByTestId('node-row')).toHaveLength(3));
    expect(fetchMock.mock.calls.some(([u]) => String(u) === 'http://sidecar.test/api/n8n/execution/1042')).toBe(true);
    expect(screen.getByRole('link', { name: /open in n8n/i })).toHaveAttribute('href', 'http://localhost:5678/workflow/wf_ai_1/executions/1042');
  });

  it('switches to error groups and drills down into a group', async () => {
    renderPanel({ defaultView: 'groups' });
    const groups = await screen.findAllByTestId('error-group-row');
    fireEvent.click(groups[0]);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) => {
          const p = new URL(String(u)).searchParams;
          return p.get('error_signature') === "Cannot read properties of undefined (reading 'text')" && p.get('failed_node') === 'Format Reply';
        })
      ).toBe(true)
    );
    expect(await screen.findByTestId('node-filter')).toHaveTextContent('Format Reply');
  });

  it('summarises each error group by failures, distinct items and peak per minute', async () => {
    renderPanel({ defaultView: 'groups' });
    const summaries = await screen.findAllByTestId('group-summary');
    expect(summaries.map((s) => s.textContent)).toEqual([
      '1 failure · —', // no identifier in the message: no guess
      '20 failures · 1 item', // one item failing repeatedly
      '20 failures · 20 items · peak 20/min', // many items failing together
    ]);
    expect(screen.getAllByTestId('group-item').map((b) => b.textContent)).toEqual([
      'D-412 ×20',
      '10001 ×1',
      '10002 ×1',
      '10003 ×1',
      '10004 ×1',
      '10005 ×1',
    ]);
  });

  it('shows each group\'s failed node and filters to failures without a node', async () => {
    renderPanel({ defaultView: 'groups' });
    const nodes = await screen.findAllByTestId('group-node');
    expect(nodes.map((n) => n.textContent)).toEqual(['in Format Reply', 'in Charge Card', 'no failed node']);
    fireEvent.click(screen.getAllByTestId('error-group-row')[2]);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) => {
          const p = new URL(String(u)).searchParams;
          return p.get('error_signature') === 'Sync failed for contact <n>' && p.has('failed_node') && p.get('failed_node') === '';
        })
      ).toBe(true)
    );
    expect(await screen.findByTestId('node-filter')).toHaveTextContent('(none)');
  });

  it('fits the error groups table to the panel width', async () => {
    const { unmount } = renderPanel({ defaultView: 'groups' }); // 1200px wide
    await screen.findAllByTestId('group-summary');
    expect(screen.queryByRole('columnheader', { name: 'Example' })).not.toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'First / last seen' })).toBeInTheDocument();
    expect(screen.getAllByTestId('group-seen')[1].children).toHaveLength(2);
    unmount();
    renderPanel({ defaultView: 'groups' }, 1600);
    expect(await screen.findByRole('columnheader', { name: 'Example' })).toBeInTheDocument();
  });

  it('filters the executions table to an item when it is clicked', async () => {
    renderPanel({ defaultView: 'groups' });
    const [d412] = await screen.findAllByTestId('group-item');
    fireEvent.click(d412);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) => {
          const p = new URL(String(u)).searchParams;
          return p.get('error_signature') === 'Order <id> failed: card declined' && p.get('failed_node') === 'Charge Card' && p.get('error_item') === 'D-412';
        })
      ).toBe(true)
    );
    expect(await screen.findByTestId('item-filter')).toHaveTextContent('D-412');
    await screen.findAllByTestId('execution-row');
    fireEvent.click(screen.getByRole('button', { name: 'Remove item filter' }));
    await waitFor(() => expect(screen.queryByTestId('item-filter')).not.toBeInTheDocument());
  });

  it('filters the executions table to a correlation id clicked in an error group', async () => {
    const group = {
      ...stats.error_groups[0],
      error_signature: 'Payment gateway timeout',
      failed_node: 'Charge Card',
      distinct_items: 2,
      top_items: [
        { item: 'ORD-7', count: 4, kind: 'correlation' as const },
        { item: 'D-9', count: 1, kind: 'message' as const },
      ],
    };
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string) => (url.includes('/api/stats') ? jsonResponse({ ...stats, error_groups: [group] }) : base(url)));
    renderPanel({ defaultView: 'groups' });
    const chips = await screen.findAllByTestId('group-item');
    expect(chips.map((c) => c.getAttribute('data-kind'))).toEqual(['correlation', 'message']);
    fireEvent.click(chips[0]);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) => {
          const p = new URL(String(u)).searchParams;
          return p.get('error_signature') === 'Payment gateway timeout' && p.get('correlation_id') === 'ORD-7' && !p.has('error_item');
        })
      ).toBe(true)
    );
    expect(await screen.findByTestId('correlation-filter')).toHaveTextContent('ORD-7');
    expect(screen.queryByTestId('item-filter')).not.toBeInTheDocument();
  });

  it('shows every run with the correlation id clicked in the drawer', async () => {
    renderPanel({ defaultStatus: 'error' });
    const rows = await screen.findAllByTestId('execution-row');
    fireEvent.click(rows[1]);
    fireEvent.click(await screen.findByTestId('correlation-link'));
    await waitFor(() => expect(screen.queryByText('Execution 1042')).not.toBeInTheDocument());
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([u]) => {
          const p = new URL(String(u)).searchParams;
          // every run with the id: the status preset and other filters are cleared
          return String(u).includes('/api/executions') && p.get('correlation_id') === 'ORD-1' && !p.has('status') && !p.has('error_signature');
        })
      ).toBe(true)
    );
    expect(screen.getByTestId('correlation-filter')).toHaveTextContent('ORD-1');
    fireEvent.click(screen.getByRole('button', { name: 'Remove correlation id filter' }));
    await waitFor(() => expect(screen.queryByTestId('correlation-filter')).not.toBeInTheDocument());
  });

  it('shows a helpful error when the sidecar is unreachable', async () => {
    global.fetch = jest.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    renderPanel();
    expect(await screen.findByText(/Cannot reach the telemetry sidecar/)).toBeInTheDocument();
  });
});

describe('InspectorPanel token counts', () => {
  beforeEach(() => {
    const estimatedRow = { ...okRow, token_count: 11, token_count_estimated: true, token_count_source: 'derived' as const };
    const reportedRow = { ...row, token_count: 32, token_count_estimated: false };
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/api/executions')) {
        return jsonResponse({ total: 2, items: [reportedRow, estimatedRow] });
      }
      if (url.includes('/api/stats')) {
        return jsonResponse({ ...stats, total_tokens: 43, total_tokens_estimated: true });
      }
      return jsonResponse({ message: 'nope' }, 404);
    }) as unknown as typeof fetch;
  });

  it('shows estimated counts as ~N tok and reported ones as N tok', async () => {
    renderPanel();
    await waitFor(() => expect(screen.getAllByTestId('row-tokens')).toHaveLength(2));
    const cells = screen.getAllByTestId('row-tokens');
    const reported = cells.find((c) => c.getAttribute('data-estimated') === 'false')!;
    const estimated = cells.find((c) => c.getAttribute('data-estimated') === 'true')!;
    // the column header says Tokens: the cell is just the number
    expect(reported).toHaveTextContent(/^32$/);
    expect(reported).toHaveAttribute('data-estimated', 'false');
    expect(estimated).toHaveTextContent(/^~11$/);
    expect(estimated).toHaveAttribute('aria-label', expect.stringMatching(/^~11 tokens\. /));
    expect(estimated).toHaveAttribute('aria-label', expect.stringContaining("Estimated by n8n from visible text. Hidden reasoning tokens aren't included"));
    // the total includes an estimate
    expect(screen.getByTestId('stat-tokens')).toHaveTextContent(/^Tokens~43 tokens$/);
    expect(screen.getByTestId('stat-tokens')).toHaveAttribute('title', expect.stringContaining('Estimated by n8n'));
    expect(estimated).toHaveAttribute('aria-label', expect.stringContaining('Counted by the sidecar'));
  });

  it('shows — in the tile when no run has a token count', async () => {
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/api/executions')) {
        return jsonResponse({ total: 1, items: [{ ...okRow, token_count: null, token_count_source: 'none' }] });
      }
      return jsonResponse({ ...stats, total_tokens: 0, token_count_runs: 0, total_tokens_estimated: false });
    }) as unknown as typeof fetch;
    renderPanel();
    expect(await screen.findByTestId('stat-tokens')).toHaveTextContent(/^Tokens—$/);
    expect(await screen.findByTestId('row-tokens')).toHaveTextContent(/^—$/);
  });
});

describe('InspectorPanel executions table columns', () => {
  const longError = 'The resource you are requesting could not be found because the model has been retired and replaced';
  beforeEach(() => {
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/api/executions')) {
        return jsonResponse({ total: 1, items: [{ ...row, error_message: longError, error_description: 'The model `gpt-5-mini` has been deprecated' }] });
      }
      return jsonResponse(stats);
    }) as unknown as typeof fetch;
  });

  it('shows a short time with the full date and time on hover', async () => {
    renderPanel();
    const cell = await screen.findByTestId('row-time');
    const d = new Date(row.ts);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    expect(cell).toHaveTextContent(new RegExp(`^${months[d.getMonth()]} ${d.getDate()}( ${d.getFullYear()})?, \\d\\d:\\d\\d$`));
    const target = within(cell).getByLabelText(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    fireEvent.mouseEnter(target);
    fireEvent.focus(target);
    expect(await screen.findByText(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/, { selector: 'div[role="tooltip"] *, div[role="tooltip"]' })).toBeInTheDocument();
  });

  it('cuts long workflow names with the full name and id on hover', async () => {
    renderPanel();
    expect(await screen.findByTestId('row-workflow')).toHaveAttribute('title', 'Support Bot · wf_ai_1');
  });

  it('shows the full error with n8n details on hover', async () => {
    renderPanel();
    const err = await screen.findByTestId('row-error');
    fireEvent.mouseEnter(err);
    fireEvent.focus(err);
    expect(await screen.findByText(`${longError} — The model \`gpt-5-mini\` has been deprecated`)).toBeInTheDocument();
  });
});

describe('InspectorPanel counting and waiting', () => {
  it('says how many runs are not counted and shows the average without waiting', async () => {
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes('/api/executions')) {
        return jsonResponse({ total: 2, items: [row, okRow] });
      }
      return jsonResponse({
        ...stats,
        total: 13,
        avg_duration_ms: 25_000,
        avg_active_duration_ms: 5_000,
        waiting_runs: 1,
        wait_unknown_runs: 2,
        not_counted: { manual: 22, sub_workflow: 1 },
      });
    }) as unknown as typeof fetch;
    renderPanel();
    const runs = await screen.findByTestId('stat-executions');
    expect(runs).toHaveTextContent(/^Executions1323 not counted$/);
    expect(runs).toHaveAttribute('title', expect.stringContaining('Not counted: 22 manual test runs and 1 sub-workflow run.'));
    const duration = screen.getByTestId('stat-duration');
    expect(duration).toHaveTextContent(/^Avg duration25\.0 s5\.00 s without waiting$/);
    expect(duration).toHaveAttribute('title', expect.stringContaining('2 runs are not read yet'));
  });

  it('shows no extra figures when nothing was left out or nothing waited', async () => {
    global.fetch = jest.fn(async (url: string) =>
      url.includes('/api/executions')
        ? jsonResponse({ total: 0, items: [] })
        : jsonResponse({ ...stats, avg_active_duration_ms: stats.avg_duration_ms, not_counted: { manual: 0, sub_workflow: 0 } })
    ) as unknown as typeof fetch;
    renderPanel();
    expect(await screen.findByTestId('stat-executions')).toHaveTextContent(/^Executions2$/);
    expect(screen.getByTestId('stat-duration')).not.toHaveTextContent(/without waiting/);
  });
});

describe('InspectorPanel reviews', () => {
  it('filters reviewed runs and marks them in the table', async () => {
    const fetchMock = jest.fn(async (url: string) => {
      if (url.includes('/api/executions')) {
        const p = new URL(url).searchParams;
        const reviewed = { ...row, review_state: 'bad' as const };
        return jsonResponse(p.get('review_verdict') === 'bad' ? { total: 1, items: [reviewed] } : { total: 2, items: [reviewed, okRow] });
      }
      return jsonResponse(stats);
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderPanel();
    expect(await screen.findByTestId('review-mark')).toHaveTextContent('bad');
    expect(screen.getAllByTestId('review-mark')).toHaveLength(1);

    const input = screen.getByLabelText('Review filter');
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: 'Bad' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      const last = [...fetchMock.mock.calls].reverse().find(([u]) => String(u).includes('/api/executions'))!;
      expect(new URL(String(last[0])).searchParams.get('review_verdict')).toBe('bad');
    });
    expect(screen.getByTestId('review-filter-chip')).toHaveTextContent('Bad answers');
    fireEvent.click(within(screen.getByTestId('review-filter-chip')).getByRole('button'));
    await waitFor(() => expect(screen.queryByTestId('review-filter-chip')).not.toBeInTheDocument());
    const last = [...fetchMock.mock.calls].reverse().find(([u]) => String(u).includes('/api/executions'))!;
    expect(new URL(String(last[0])).searchParams.has('review_verdict')).toBe(false);
  });
});

describe('InspectorPanel error group status', () => {
  it('marks a group fixed and reopens it, without opening the group', async () => {
    let groupState: 'open' | 'fixed' = 'open';
    const sent: Array<{ method: string; body: unknown }> = [];
    const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/error-groups/state')) {
        const body = JSON.parse(String(init!.body)) as { fixed: boolean };
        sent.push({ method: init!.method!, body });
        groupState = body.fixed ? 'fixed' : 'open';
        return jsonResponse({ status: groupState, fixed_at: body.fixed ? 1766225000000 : null });
      }
      if (url.includes('/api/executions')) {
        return jsonResponse({ total: 0, items: [] });
      }
      return jsonResponse({
        ...stats,
        error_groups: stats.error_groups.map((g, i) => (i === 0 ? { ...g, state: groupState, fixed_at: groupState === 'fixed' ? 1766225000000 : null } : { ...g, state: 'open', fixed_at: null })),
      });
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderPanel({ defaultView: 'groups' });
    const first = (await screen.findAllByTestId('error-group-row'))[0]!;
    expect(within(first).getByTestId('group-state')).toHaveTextContent('openMark fixed');
    fireEvent.click(within(first).getByTestId('group-fix-toggle'));
    await waitFor(() => expect(within(screen.getAllByTestId('error-group-row')[0]!).getByTestId('group-state')).toHaveTextContent('fixedReopen'));
    expect(sent[0]).toEqual({ method: 'PUT', body: { error_signature: stats.error_groups[0]!.error_signature, failed_node: stats.error_groups[0]!.failed_node ?? null, fixed: true } });
    // the click did not drill into the group
    expect(screen.getAllByTestId('error-group-row').length).toBeGreaterThan(0);
    fireEvent.click(within(screen.getAllByTestId('error-group-row')[0]!).getByTestId('group-fix-toggle'));
    await waitFor(() => expect(sent[1]?.body).toMatchObject({ fixed: false }));
  });

  it('shows no status column for an older sidecar', async () => {
    global.fetch = jest.fn(async (url: string) => (url.includes('/api/executions') ? jsonResponse({ total: 0, items: [] }) : jsonResponse(stats))) as unknown as typeof fetch;
    renderPanel({ defaultView: 'groups' });
    await screen.findAllByTestId('error-group-row');
    expect(screen.queryByTestId('group-state')).not.toBeInTheDocument();
  });
});
