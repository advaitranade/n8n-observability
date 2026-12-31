import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SidecarClient } from '../api';
import { jsonResponse } from '../testFixtures';
import { PollingWarnings } from './PollingWarnings';

const status = (warnings: unknown[]) => ({
  enabled: true,
  n8n_configured: true,
  interval_ms: 60_000,
  last_poll_at: 1,
  backlog: 0,
  n8n_oldest_run_at: null,
  n8n_keeps_ms: null,
  warnings,
});

function client(body: unknown, status = 200) {
  const fetchImpl = jest.fn(async () => jsonResponse(body, status));
  return new SidecarClient({ baseUrl: 'http://sidecar.test', fetchImpl: fetchImpl as unknown as typeof fetch });
}

describe('PollingWarnings', () => {
  it('warns when runs may be deleted from n8n before they are read, and can be dismissed', async () => {
    const c = client(
      status([
        { code: 'short_retention', message: 'n8n keeps runs for only about 9 minutes', at: 2 },
        { code: 'rate_limited', message: 'rate limit slowed the sidecar down', at: 1 },
      ])
    );
    render(<PollingWarnings client={c} refreshKey="a" />);
    expect(await screen.findByTestId('polling-warning-short_retention')).toHaveTextContent(
      'n8n may delete runs before they are read'
    );
    expect(screen.getByTestId('polling-warning-short_retention')).toHaveTextContent('about 9 minutes');
    expect(screen.getByTestId('polling-warning-rate_limited')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /close/i })[0]!);
    await waitFor(() => expect(screen.queryByTestId('polling-warning-short_retention')).toBeNull());
  });

  it('shows nothing when all is well or the sidecar has no /api/polling', async () => {
    const { container, rerender } = render(<PollingWarnings client={client(status([]))} refreshKey="a" />);
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
    rerender(<PollingWarnings client={client({ error: 'not_found' }, 404)} refreshKey="b" />);
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
  });
});
