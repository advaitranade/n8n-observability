import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

  const auto = {
    enabled: true,
    used: true,
    note: null,
    source: 'LiteLLM',
    license: 'MIT',
    url: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
    fetched_at: '2026-12-15T08:45:00.000Z',
    checked_at: '2026-12-15T08:45:00.000Z',
    model_count: 5673,
    error: null,
    refreshing: false,
  };
  const autoReport = {
    ...report,
    prices: {
      path: '/prices/prices.json',
      loaded: false,
      currency: 'USD',
      error: 'No prices file at /prices/prices.json',
      prices: [],
      auto,
    },
    total: { ...report.total, price_estimated: true },
    models: [
      {
        ...report.models[0],
        model: 'gpt-4o-mini',
        price_estimated: true,
        price: {
          model: 'gpt-4o-mini',
          input_per_million: 0.15,
          output_per_million: 0.6,
          per_search: null,
          source: 'auto',
          provider: 'openai',
          since: '2026-12-01T10:00:00.000Z',
          estimated: true,
        },
      },
      {
        model: 'rerank-v3.5',
        calls: 2,
        input_tokens: null,
        output_tokens: null,
        searches: 3,
        estimated: false,
        price_estimated: false,
        price: {
          model: 'rerank-v3.5',
          input_per_million: 0,
          output_per_million: 0,
          per_search: 0.002,
          source: 'auto',
          provider: 'cohere',
          since: '2026-12-01T10:00:00.000Z',
        },
        cost: 0.006,
      },
      report.models[1],
    ],
  };

  it('shows where each price came from and when the automatic prices were last updated', async () => {
    const { client: c } = client(autoReport);
    render(<CostView client={c} from={1000} to={2000} workflow={[]} />);
    expect(await screen.findByTestId('cost-auto-prices')).toHaveTextContent('5673 models, updated');
    // the automatic prices are set: no "no prices set" note
    expect(screen.queryByTestId('cost-prices-note')).toBeNull();
    const rows = within(screen.getByTestId('cost-models')).getAllByTestId('cost-model-row');
    expect(rows[0]).toHaveTextContent('LiteLLM "gpt-4o-mini", since');
    expect(rows[0]).toHaveTextContent('~$5.00');
    expect(rows[1]).toHaveTextContent('3 searches');
    expect(rows[1]).toHaveTextContent('$0.0020 per search');
    expect(rows[1]).toHaveTextContent('$0.006');
    expect(rows[2]).toHaveTextContent('no price set');
    expect(screen.getByTestId('cost-total')).toHaveTextContent('~$6.30 +');
  });

  it('refreshes the prices with the button, then reloads the costs', async () => {
    const fetchImpl = jest.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? jsonResponse({
            ok: false,
            updated: false,
            error: 'the price list answered HTTP 503',
            changed: 0,
            prices: autoReport.prices,
          })
        : jsonResponse(autoReport)
    );
    const c = new SidecarClient({ baseUrl: 'http://sidecar.test', fetchImpl: fetchImpl as unknown as typeof fetch });
    render(<CostView client={c} from={1000} to={2000} workflow={[]} />);
    fireEvent.click(await screen.findByTestId('cost-refresh-prices'));
    expect(await screen.findByTestId('cost-refresh-message')).toHaveTextContent(
      'Not updated: the price list answered HTTP 503. The last good prices are kept.'
    );
    const calls = fetchImpl.mock.calls as unknown as Array<[string, RequestInit | undefined]>;
    expect(calls.find(([u, i]) => i?.method === 'POST')?.[0]).toBe('http://sidecar.test/api/prices/refresh');
    await waitFor(() => expect(calls.filter(([u]) => u.includes('/api/cost?')).length).toBe(2));
  });

  it('has no refresh button when automatic prices are off', async () => {
    const { client: c } = client({
      ...autoReport,
      prices: {
        ...autoReport.prices,
        auto: {
          ...auto,
          enabled: false,
          used: false,
          note: 'Automatic prices are off (PRICES_AUTO_UPDATE=false): only your prices file is used.',
        },
      },
    });
    render(<CostView client={c} from={1000} to={2000} workflow={[]} />);
    expect(await screen.findByTestId('cost-auto-prices')).toHaveTextContent('(off)');
    expect(screen.queryByTestId('cost-refresh-prices')).toBeNull();
    expect(screen.getByTestId('cost-price-sources')).toHaveTextContent('PRICES_AUTO_UPDATE=false');
  });
});
