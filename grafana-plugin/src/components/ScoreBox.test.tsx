import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SidecarClient } from '../api';
import { jsonResponse } from '../testFixtures';
import { ScoreBox } from './ScoreBox';

const score = {
  cases: 3,
  references: { total: 2, corrected: 1, good: 1, without: 1 },
  variants: [
    {
      index: 0,
      label: 'A',
      provider: 'openai',
      model: 'terse-model',
      own_system_prompt: false,
      exact: { hits: 1, n: 2 },
      blind: { hits: 0, n: 0 },
      judge: { hits: 0, n: 0, unclear: 0, errors: 0 },
    },
    {
      index: 1,
      label: 'B',
      provider: 'anthropic',
      model: 'wordy-model',
      own_system_prompt: true,
      exact: { hits: 0, n: 2 },
      blind: { hits: 0, n: 0 },
      judge: { hits: 0, n: 0, unclear: 0, errors: 0 },
    },
  ],
  original: { blind: { hits: 0, n: 0 } },
  best: { exact: 'A', blind: null, judge: null },
  blind: { to_rate: 3, rated: 0 },
  judge: { status: null, provider: null, model: null, planned: 0, done: 0 },
  few_examples: 5,
};

const blind = {
  items: [
    {
      case: { execution_id: '2001', node_name: 'AI Agent', run_index: 0 },
      workflow_name: 'Support Bot',
      prompt: 'What is 2+2?',
      answers: [
        { token: 'aaaa000000000001', label: 'Answer 1', text: 'The answer is four', rating: null },
        { token: 'aaaa000000000002', label: 'Answer 2', text: '4.', rating: null },
        { token: 'aaaa000000000003', label: 'Answer 3', text: '2 + 2 = 4', rating: null },
      ],
    },
  ],
  to_rate: 3,
  rated: 0,
};

function sidecar() {
  const sent: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
  const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    sent.push({ method, url, body });
    if (url.endsWith('/score')) {
      return jsonResponse(score);
    }
    if (url.endsWith('/blind')) {
      return method === 'PUT' ? jsonResponse({ ok: true }) : jsonResponse(blind);
    }
    if (url.endsWith('/judge/plan')) {
      return jsonResponse({
        calls: 4,
        max_calls: 20,
        within_limit: true,
        without_reference: 1,
        enabled: true,
        reason: null,
      });
    }
    if (url.endsWith('/judge')) {
      return jsonResponse({ calls: 4, status: 'running' }, 202);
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

describe('Score', () => {
  it('scores against your reviews and always says how many examples a result rests on', async () => {
    const { client } = sidecar();
    render(<ScoreBox client={client} comparisonId="c-1" />);
    expect(await screen.findByTestId('score-references')).toHaveTextContent(
      '2 of 3 answers have a reference (1 corrected, 1 marked 👍); 1 without one'
    );
    const rows = screen.getAllByTestId('score-row');
    expect(rows[0]).toHaveTextContent('1 of 2 (50%)');
    expect(rows[1]).toHaveTextContent('0 of 2 (0%)');
    const verdicts = screen.getByTestId('score-verdicts');
    expect(verdicts).toHaveTextContent('Exact match: A (terse-model) does better, based on 2 examples.');
    expect(verdicts).toHaveTextContent('Your blind rating: no examples yet.');
    expect(verdicts).toHaveTextContent('This is an AI opinion, not your rating.');
    expect(screen.getAllByText('AI opinion').length).toBeGreaterThan(0);
    expect(screen.getByTestId('score-few')).toHaveTextContent('treat it as a hint');
  });

  it('rates answers blind, with no model names, by their opaque token', async () => {
    const { client, sent } = sidecar();
    render(<ScoreBox client={client} comparisonId="c-1" />);
    fireEvent.click(await screen.findByTestId('score-blind-open'));
    const rater = await screen.findByTestId('blind-rater');
    expect(rater).not.toHaveTextContent(/terse-model|wordy-model|openai|anthropic|original/i);
    expect(within(rater).getAllByTestId('blind-answer')).toHaveLength(3);
    fireEvent.click(within(rater).getByLabelText('Answer 2 is good'));
    await waitFor(() => expect(sent.some((c) => c.method === 'PUT')).toBe(true));
    expect(sent.find((c) => c.method === 'PUT')!.body).toEqual({ token: 'aaaa000000000002', rating: 'good' });
    expect(within(rater).getByLabelText('Answer 2 is good')).toHaveAttribute('aria-pressed', 'true');
  });

  it('asks the AI judge only after confirming the number of calls', async () => {
    const { client, sent } = sidecar();
    render(<ScoreBox client={client} comparisonId="c-1" />);
    fireEvent.change(await screen.findByTestId('judge-model'), { target: { value: 'judge-model' } });
    fireEvent.click(screen.getByTestId('judge-run'));
    expect(await screen.findByTestId('judge-confirm')).toHaveTextContent('4 model calls with judge-model (limit 20)');
    expect(screen.getByTestId('judge-confirm')).toHaveTextContent('AI opinion');
    expect(sent.some((c) => c.url.endsWith('/judge'))).toBe(false);
    fireEvent.click(screen.getByText('Run 4 calls'));
    await waitFor(() => expect(sent.some((c) => c.url.endsWith('/judge'))).toBe(true));
    expect(sent.find((c) => c.url.endsWith('/judge'))!.body).toEqual({
      provider: 'openai',
      model: 'judge-model',
      confirm_calls: 4,
    });
  });
});
