import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SidecarClient } from '../api';
import { ExecutionDrawer } from './ExecutionDrawer';
import { inspection, jsonResponse, row } from '../testFixtures';

const source = {
  execution_id: '1042',
  node_name: 'OpenAI Chat Model',
  run_index: 0,
  workflow_id: 'wf_ai_1',
  workflow_name: 'Support Bot',
  source: 'n8n',
  provider: 'openai',
  model: 'gpt-4o-mini',
  system_prompt: 'You are a helpful assistant',
  user_prompt: 'What is 2+2?',
  original_answer: '2 + 2 = 4',
  original_tools: ['Send email'],
  notes: [
    'The original answer could use tools (Send email); this replay called the model with no tools, so its answer may differ for that reason.',
  ],
};

const replayed = {
  id: 'r-1',
  execution_id: '1042',
  node_name: 'OpenAI Chat Model',
  run_index: 0,
  workflow_id: 'wf_ai_1',
  workflow_name: 'Support Bot',
  source: 'n8n',
  provider: 'anthropic',
  model: 'claude-haiku-5-5',
  answer_model: null,
  system_prompt: 'Answer in one word',
  user_prompt: 'What is 2+2?',
  edited: true,
  answer: 'Four',
  error: null,
  input_tokens: 18,
  output_tokens: 2,
  duration_ms: 840,
  original_model: 'gpt-4o-mini',
  original_answer: '2 + 2 = 4',
  original_tools: ['Send email'],
  created_at: 1766224100000,
  notes: source.notes,
};

function sidecar(opts: { enabled?: boolean; masked?: boolean } = {}) {
  const sent: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
  const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    sent.push({ method, url, body });
    if (url.endsWith('/api/replay/status')) {
      return opts.enabled === false
        ? jsonResponse({
            enabled: false,
            reason: 'Replay is off: set REPLAY_WEBHOOK_URL, REPLAY_WEBHOOK_TOKEN on the sidecar.',
            providers: ['openai', 'anthropic'],
            max_output_tokens: 2048,
          })
        : jsonResponse({ enabled: true, reason: null, providers: ['openai', 'anthropic'], max_output_tokens: 2048 });
    }
    if (url.includes('/replay-source')) {
      return jsonResponse(
        opts.masked
          ? {
              ...source,
              source: 'masked_copy',
              original_tools: [],
              notes: ['n8n no longer has this run, so this replay uses the masked copy saved with your review.'],
            }
          : source
      );
    }
    if (url.includes('/replays')) {
      return jsonResponse({ items: [] });
    }
    if (url.endsWith('/api/replay') && method === 'POST') {
      return jsonResponse(replayed);
    }
    if (url.includes('/reviews')) {
      return jsonResponse({ items: [] });
    }
    if (url.includes('/api/n8n/execution/')) {
      return jsonResponse(inspection);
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

describe('Replay in the drawer', () => {
  it('is off, with the reason, until the sidecar has the Replay webhook', async () => {
    const { client, sent } = sidecar({ enabled: false });
    render(<ExecutionDrawer row={row} client={client} onClose={jest.fn()} />);
    fireEvent.click(screen.getByText('LLM'));
    expect(await screen.findByTestId('replay-off')).toHaveTextContent('REPLAY_WEBHOOK_URL');
    expect(screen.getByTestId('replay-open')).toBeDisabled();
    expect(sent.some((c) => c.method === 'POST')).toBe(false);
  });

  it('fills the prompt and model, says tools are left out, and replays the edited prompt once', async () => {
    const { client, sent } = sidecar();
    render(<ExecutionDrawer row={row} client={client} onClose={jest.fn()} />);
    fireEvent.click(screen.getByText('LLM'));
    await waitFor(() => expect(screen.getByTestId('replay-open')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('replay-open'));

    expect(await screen.findByTestId('replay-system')).toHaveValue('You are a helpful assistant');
    expect(screen.getByTestId('replay-user')).toHaveValue('What is 2+2?');
    expect(screen.getByTestId('replay-model')).toHaveValue('gpt-4o-mini');
    expect(screen.getByTestId('replay-note')).toHaveTextContent('this replay called the model with no tools');
    // nothing is called before the button is pressed
    expect(sent.some((c) => c.method === 'POST')).toBe(false);

    fireEvent.change(screen.getByTestId('replay-system'), { target: { value: 'Answer in one word' } });
    fireEvent.change(screen.getByTestId('replay-model'), { target: { value: 'claude-haiku-5-5' } });
    fireEvent.click(screen.getByLabelText('Anthropic'));
    fireEvent.click(screen.getByTestId('replay-run'));

    const result = await screen.findByTestId('replay-result');
    expect(result).toHaveTextContent('Four');
    expect(result).toHaveTextContent('18 in · 2 out');
    expect(result).toHaveTextContent('edited prompt');
    expect(within(result).getByText(/none of its tool calls were saved/)).toHaveTextContent('Send email');
    const posts = sent.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe('http://sidecar.test/api/replay');
    expect(posts[0]!.body).toEqual({
      execution_id: '1042',
      node_name: 'OpenAI Chat Model',
      run_index: 0,
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      system_prompt: 'Answer in one word',
      user_prompt: 'What is 2+2?',
    });
  });

  it('warns when the replay uses the masked copy because n8n no longer has the run', async () => {
    const { client } = sidecar({ masked: true });
    render(<ExecutionDrawer row={row} client={client} onClose={jest.fn()} />);
    fireEvent.click(screen.getByText('LLM'));
    await waitFor(() => expect(screen.getByTestId('replay-open')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('replay-open'));
    expect(await screen.findByTestId('replay-note')).toHaveTextContent('masked copy');
  });
});
