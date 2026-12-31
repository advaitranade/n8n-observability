import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { SidecarClient } from '../api';
import { jsonResponse } from '../testFixtures';
import { CostValue, CostView, formatCost } from './Cost';

const report = {
  prices: { path: '/prices/prices.json', loaded: true, currency: 'USD', error: null, prices: [] },
  total: { cost: 6.3, estimated: true, complete: false, currency: 'USD', unpriced_models: ['mystery-model'] },
  workflows: [
    {
      workflow_id: 'wf_a',
      workflow_name: 'Support Bot',
      runs: 2,
      input_tokens: 1_000_100,
      output_tokens: 1_000_010,
      cost: 5,
      estimated: true,
      complete: false,
      currency: 'USD',
      unpriced_models: ['mystery-model'],
    },
    {
      workflow_id: 'wf_b',
      workflow_name: 'Triage',
      runs: 1,
      input_tokens: 100_000,
      output_tokens: 10_000,
      cost: 1.3,
      estimated: false,
      complete: true,
      currency: 'USD',
      unpriced_models: [],
    },
  ],
  models: [
    {
      model: 'cheap-model',
      calls: 2,
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      estimated: true,
      price: { model: 'cheap-model', input_per_million: 1, output_per_million: 4 },
      cost: 5,
    },
    {
      model: 'mystery-model',
      calls: 1,
      input_tokens: 100,
      output_tokens: 10,
      estimated: false,
      price: null,
      cost: null,
    },
  ],
};

function client(body: unknown) {
  const fetchImpl = jest.fn(async () => jsonResponse(body));
  return {
    client: new SidecarClient({ baseUrl: 'http://sidecar.test', fetchImpl: fetchImpl as unknown as typeof fetch }),
    fetchImpl,
  };
}

describe('Cost', () => {
  it('formats costs, with "~" for estimated tokens', () => {
    expect(formatCost(5, 'USD')).toBe('$5.00');
    expect(formatCost(0.0123, 'USD', true)).toBe('~$0.012');
    expect(formatCost(0.00042, 'USD')).toBe('$0.0004');
    expect(formatCost(2, 'EUR')).toBe('€2.00');
  });

  it('says "no price set" instead of a price, and "—" for a run without tokens', () => {
    const { rerender } = render(
      <CostValue
        cost={{ cost: null, estimated: false, complete: false, currency: 'USD', unpriced_models: ['x'] }}
        testId="c"
      />
    );
    expect(screen.getByTestId('c')).toHaveTextContent('no price set');
    rerender(<CostValue cost={null} testId="c" />);
    expect(screen.getByTestId('c')).toHaveTextContent('—');
    rerender(
      <CostValue
        cost={{ cost: 4, estimated: true, complete: false, currency: 'USD', unpriced_models: ['x'] }}
        testId="c"
      />
    );
    expect(screen.getByTestId('c')).toHaveTextContent('~$4.00 +');
  });

  it('shows cost per workflow and per model for the time range', async () => {
    const { client: c, fetchImpl } = client(report);
    render(<CostView client={c} from={1000} to={2000} workflow={['wf_a', 'wf_b']} />);
    expect(await screen.findByTestId('cost-total')).toHaveTextContent('~$6.30 +');
    expect(String((fetchImpl.mock.calls[0] as unknown[])[0])).toContain('/api/cost?');
    const wf = screen.getAllByTestId('cost-workflow-row');
    expect(wf[0]).toHaveTextContent('Support Bot');
    expect(wf[0]).toHaveTextContent('~$5.00 +');
    expect(wf[1]).toHaveTextContent('$1.30');
    const models = within(screen.getByTestId('cost-models')).getAllByTestId('cost-model-row');
    expect(models[0]).toHaveTextContent('$1.00 / $4.00');
    expect(models[1]).toHaveTextContent('mystery-model');
    expect(models[1]).toHaveTextContent('no price set');
    expect(screen.queryByTestId('cost-prices-note')).toBeNull();
  });

  it('says when there is no prices file', async () => {
    const { client: c } = client({
      ...report,
      prices: { ...report.prices, loaded: false, error: 'PRICES_FILE is not set' },
    });
    render(<CostView client={c} from={1000} to={2000} workflow={[]} />);
    expect(await screen.findByTestId('cost-prices-note')).toHaveTextContent('PRICES_FILE is not set');
  });
});
