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

  it('shows a helpful error when the sidecar is unreachable', async () => {
    global.fetch = jest.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    renderPanel();
    expect(await screen.findByText(/Cannot reach the telemetry sidecar/)).toBeInTheDocument();
  });
});
