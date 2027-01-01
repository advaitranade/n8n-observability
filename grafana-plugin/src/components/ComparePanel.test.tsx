import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SidecarClient } from '../api';
import { jsonResponse } from '../testFixtures';
import { ComparePanel } from './ComparePanel';

const review = {
  execution_id: '1042',
  node_name: 'AI Agent',
  run_index: 0,
  verdict: 'good',
  corrected_answer: null,
  note: null,
  prompt: 'System: Be helpful\nHuman: What is 2+2?',
  answer: '2 + 2 = 4',
  model: 'gpt-4o-mini',
  workflow_id: 'wf_ai_1',
  workflow_name: 'Support Bot',
  created_at: 1766224000000,
  updated_at: 1766224000000,
};

const replay = (variant_index: number, model: string, extra: Record<string, unknown> = {}) => ({
  id: `r-${variant_index}`,
  execution_id: '1042',
  node_name: 'AI Agent',
  run_index: 0,
  workflow_id: 'wf_ai_1',
  workflow_name: 'Support Bot',
  source: 'n8n',
  provider: 'openai',
  model,
  answer_model: null,
  system_prompt: 'Be helpful',
  user_prompt: 'What is 2+2?',
  edited: false,
  answer: `${model} says 4`,
  error: null,
  input_tokens: 20,
  output_tokens: 3,
  duration_ms: 900,
  original_model: 'gpt-4o-mini',
  original_answer: '2 + 2 = 4',
  original_tools: [],
  comparison_id: 'c-1',
  variant_index,
  created_at: 1766224100000,
  ...extra,
});

const variants = [
  { label: 'A', provider: 'openai', model: 'gpt-4o-mini', system_prompt: null },
  { label: 'B', provider: 'openai', model: 'gpt-5-nano', system_prompt: null },
];

function sidecar(opts: { calls?: number; maxCalls?: number } = {}) {
  const sent: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
  const calls = opts.calls ?? 2;
  const comparison = {
    id: 'c-1',
    name: 'Cheaper',
    status: 'running',
    cases: [{ execution_id: '1042', node_name: 'AI Agent', run_index: 0 }],
    variants,
    calls_planned: calls,
    calls_done: 0,
    created_at: 1766224100000,
    finished_at: null,
  };
  const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    sent.push({ method, url, body });
    if (url.endsWith('/api/replay/status')) {
      return jsonResponse({ enabled: true, reason: null, providers: ['openai', 'anthropic'], max_output_tokens: 2048 });
    }
    if (url.includes('/api/reviews')) {
      return jsonResponse({ items: [review] });
    }
    if (url.endsWith('/api/comparisons/plan')) {
      const max = opts.maxCalls ?? 20;
      return jsonResponse({
        calls,
        max_calls: max,
        within_limit: calls <= max,
        enabled: true,
        reason: null,
        cases: [
          {
            ...comparison.cases[0],
            available: true,
            source: 'n8n',
            workflow_name: 'Support Bot',
            model: 'gpt-4o-mini',
          },
        ],
        variants,
      });
    }
    if (url.endsWith('/api/comparisons') && method === 'POST') {
      return jsonResponse(comparison, 202);
    }
    if (url.endsWith('/api/comparisons/c-1')) {
      return jsonResponse({
        ...comparison,
        status: 'done',
        calls_done: 2,
        replays: [
          replay(0, 'gpt-4o-mini'),
          replay(1, 'gpt-5-nano', { answer: null, error: 'model not found', input_tokens: null, output_tokens: null }),
        ],
      });
    }
    if (url.endsWith('/api/comparisons')) {
      return jsonResponse({
        items: sent.some((c) => c.method === 'POST' && c.url.endsWith('/api/comparisons'))
          ? [{ ...comparison, status: 'done', calls_done: 2 }]
          : [],
      });
    }
    return jsonResponse({}, 404);
  });
  return {
    client: new SidecarClient({
      baseUrl: 'http://sidecar.test',
      readToken: 'r',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }),
    sent,
  };
}

async function fillIn() {
  const pick = await screen.findByLabelText('Pick AI Agent of run 1042');
  fireEvent.click(pick);
  const models = screen.getAllByTestId('compare-model');
  fireEvent.change(models[0]!, { target: { value: 'gpt-4o-mini' } });
  fireEvent.change(models[1]!, { target: { value: 'gpt-5-nano' } });
  await waitFor(() => expect(screen.getByTestId('compare-run')).not.toBeDisabled());
}

describe('Compare', () => {
  it('shows how many model calls it will make, runs only after confirming, and shows the answers side by side', async () => {
    const { client, sent } = sidecar();
    render(<ComparePanel client={client} picked={[]} onPickedChange={jest.fn()} />);
    await fillIn();
    fireEvent.change(screen.getByTestId('compare-name'), { target: { value: 'Cheaper' } });
    fireEvent.click(screen.getByTestId('compare-run'));

    expect(await screen.findByTestId('compare-confirm')).toHaveTextContent(
      '1 answer × 2 variants = 2 model calls (limit 20)'
    );
    expect(sent.some((c) => c.method === 'POST' && c.url.endsWith('/api/comparisons'))).toBe(false);
    fireEvent.click(screen.getByText('Run 2 calls'));

    await waitFor(() => expect(sent.some((c) => c.method === 'POST' && c.url.endsWith('/api/comparisons'))).toBe(true));
    const start = sent.find((c) => c.method === 'POST' && c.url.endsWith('/api/comparisons'))!;
    expect(start.body).toEqual({
      name: 'Cheaper',
      cases: [{ execution_id: '1042', node_name: 'AI Agent', run_index: 0 }],
      variants: [
        { provider: 'openai', model: 'gpt-4o-mini', system_prompt: null },
        { provider: 'openai', model: 'gpt-5-nano', system_prompt: null },
      ],
      baseline: true,
      confirm_calls: 2,
    });

    const grid = await screen.findByTestId('compare-grid', undefined, { timeout: 4000 });
    await waitFor(
      () => expect(within(grid).getAllByTestId('compare-cell')[0]).toHaveTextContent('gpt-4o-mini says 4'),
      { timeout: 4000 }
    );
    const cells = within(grid).getAllByTestId('compare-cell');
    expect(cells[0]).toHaveTextContent('20 in · 3 out');
    expect(cells[1]).toHaveTextContent('model not found');
    expect(within(grid).getByTestId('compare-totals')).toHaveTextContent('1 error');
    expect(grid).toHaveTextContent('2 + 2 = 4');
  });

  it('does not offer to run more calls than the limit', async () => {
    const { client, sent } = sidecar({ calls: 30, maxCalls: 20 });
    render(<ComparePanel client={client} picked={[]} onPickedChange={jest.fn()} />);
    await fillIn();
    fireEvent.click(screen.getByTestId('compare-run'));
    expect(await screen.findByTestId('compare-too-many')).toHaveTextContent('the limit is 20');
    expect(screen.queryByTestId('compare-confirm')).toBeNull();
    expect(sent.some((c) => c.method === 'POST' && c.url.endsWith('/api/comparisons'))).toBe(false);
  });
});
