import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SidecarClient, SidecarError } from '../api';
import { ExecutionDrawer } from './ExecutionDrawer';
import { inspection, jsonResponse, okRow, row } from '../testFixtures';

function clientReturning(impl: () => Promise<Response>) {
  return new SidecarClient({ baseUrl: 'http://sidecar.test', fetchImpl: jest.fn(impl) as unknown as typeof fetch });
}

describe('ExecutionDrawer empty results', () => {
  it('lists the empty steps and who set the outcome tag', async () => {
    const r = { ...okRow, outcome_tag: 'empty_result', outcome_tag_source: 'derived' as const, empty_result: [
      { node: 'AI Agent', check: 'ai' as const, reason: 'blank answer' },
      { node: 'Format Reply', check: 'result' as const, reason: 'no items' },
    ] };
    render(<ExecutionDrawer row={r} client={clientReturning(async () => jsonResponse(inspection))} onClose={jest.fn()} />);
    fireEvent.click(screen.getByText('Telemetry'));
    expect(screen.getByTestId('telemetry-outcome')).toHaveTextContent('empty_result (set by the sidecar)');
    expect(screen.getByTestId('telemetry-empty-result')).toHaveTextContent('AI Agent: blank answer (AI step)');
    expect(screen.getByTestId('telemetry-empty-result')).toHaveTextContent('Format Reply: no items (final result)');
  });

  it("shows n8n's error details next to the message", async () => {
    render(
      <ExecutionDrawer row={{ ...row, error_description: 'The model `gpt-5-mini` has been deprecated' }} client={clientReturning(async () => jsonResponse(inspection))} onClose={jest.fn()} />
    );
    fireEvent.click(screen.getByText('Telemetry'));
    expect(screen.getByTestId('telemetry-error-description')).toHaveTextContent('The model `gpt-5-mini` has been deprecated');
  });

  it('says when a run was not checked or nothing was empty', async () => {
    const { unmount } = render(<ExecutionDrawer row={row} client={clientReturning(async () => jsonResponse(inspection))} onClose={jest.fn()} />);
    fireEvent.click(screen.getByText('Telemetry'));
    expect(screen.getByTestId('telemetry-empty-result')).toHaveTextContent('not checked');
    expect(screen.getByTestId('telemetry-outcome')).toHaveTextContent('error (set by the sidecar)');
    unmount();
    render(<ExecutionDrawer row={{ ...okRow, empty_result: [] }} client={clientReturning(async () => jsonResponse(inspection))} onClose={jest.fn()} />);
    fireEvent.click(screen.getByText('Telemetry'));
    expect(screen.getByTestId('telemetry-empty-result')).toHaveTextContent('none found');
    expect(screen.getByTestId('telemetry-outcome')).toHaveTextContent('fallback_triggered (sent by the workflow)');
  });
});

describe('ExecutionDrawer', () => {
  it('lists nodes chronologically, expands failed nodes and shows I/O toggles', async () => {
    render(<ExecutionDrawer row={row} client={clientReturning(async () => jsonResponse(inspection))} onClose={jest.fn()} />);
    const nodes = await screen.findAllByTestId('node-row');
    expect(nodes.map((n) => n.textContent)).toEqual([
      expect.stringContaining('Webhook'),
      expect.stringContaining('OpenAI Chat Model'),
      expect.stringContaining('Format Reply'),
    ]);
    // failed node is expanded by default and shows its error description
    expect(screen.getByText("Check the expression in field 'reply'")).toBeInTheDocument();
    expect(screen.getByText(/Failed at Format Reply/)).toBeInTheDocument();
  });

  it('shows extracted LLM prompt, response and token counts', async () => {
    render(<ExecutionDrawer row={row} client={clientReturning(async () => jsonResponse(inspection))} onClose={jest.fn()} />);
    await screen.findAllByTestId('node-row');
    fireEvent.click(screen.getByText('LLM'));
    expect(screen.getByText('gpt-4o-mini')).toBeInTheDocument();
    expect(screen.getByText('Human: What is 2+2?')).toBeInTheDocument();
    expect(screen.getByText('2 + 2 = 4')).toBeInTheDocument();
    expect(screen.getByTestId('llm-call-tokens')).toHaveTextContent(/^32 tokens$/);
    expect(screen.getByTestId('llm-call-tokens')).toHaveAttribute('aria-label', expect.stringContaining('Prompt: 25'));
    expect(screen.queryByTestId('llm-estimate-note')).not.toBeInTheDocument();
  });

  it('uses the n8n URL override for the external link', async () => {
    render(
      <ExecutionDrawer row={row} n8nPublicUrl="https://n8n.example.com" client={clientReturning(async () => jsonResponse(inspection))} onClose={jest.fn()} />
    );
    await screen.findAllByTestId('node-row');
    expect(screen.getByRole('link', { name: /open in n8n/i })).toHaveAttribute('href', 'https://n8n.example.com/workflow/wf_ai_1/executions/1042');
  });

  it('falls back to stored telemetry when n8n has pruned the execution', async () => {
    render(
      <ExecutionDrawer row={row} client={clientReturning(async () => jsonResponse({ message: 'Execution not found in n8n (it may have been pruned)' }, 404))} onClose={jest.fn()} />
    );
    expect(await screen.findByText('Execution data no longer in n8n')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Telemetry'));
    await waitFor(() => expect(screen.getByText('TypeError: at Format Reply')).toBeInTheDocument());
    expect(screen.getByText('Error Trigger + run telemetry')).toBeInTheDocument();
  });

  it('names n8n\'s trace as a source of the run', async () => {
    render(<ExecutionDrawer row={{ ...row, has_run_event: false, has_trace_event: true }} client={clientReturning(async () => jsonResponse(inspection))} onClose={jest.fn()} />);
    await screen.findAllByTestId('node-row');
    fireEvent.click(screen.getByText('Telemetry'));
    expect(screen.getByTestId('telemetry-sources')).toHaveTextContent('Error Trigger + n8n trace');
  });

  it('shows the correlation id and lets it be clicked to see every run with it', async () => {
    const onShow = jest.fn();
    render(<ExecutionDrawer row={row} client={clientReturning(async () => jsonResponse(inspection))} onClose={jest.fn()} onShowCorrelation={onShow} />);
    fireEvent.click(await screen.findByTestId('correlation-link'));
    expect(onShow).toHaveBeenCalledWith('ORD-1');
    fireEvent.click(screen.getByText('Telemetry'));
    expect(screen.getByTestId('telemetry-correlation')).toHaveTextContent('ORD-1 (read from the webhook request)');
  });

  it('shows no correlation link for runs without an id', async () => {
    render(<ExecutionDrawer row={{ ...row, correlation_id: null }} client={clientReturning(async () => jsonResponse(inspection))} onClose={jest.fn()} onShowCorrelation={jest.fn()} />);
    await screen.findAllByTestId('node-row');
    expect(screen.queryByTestId('correlation-link')).not.toBeInTheDocument();
  });

  it('surfaces SidecarError status codes', async () => {
    const client = clientReturning(async () => jsonResponse({ message: 'n8n rejected the API key' }, 502));
    await expect(client.inspect('1')).rejects.toEqual(expect.any(SidecarError));
    await expect(client.inspect('1')).rejects.toMatchObject({ status: 502, message: 'n8n rejected the API key' });
  });

  describe('Webhook tab', () => {
    const payload = {
      execution_id: row.execution_id,
      workflow_id: 'wf_ai_1',
      node_name: 'Webhook',
      node_type: 'n8n-nodes-base.webhook',
      method: 'POST',
      webhook_url: 'https://n8n.example.com/webhook/support',
      headers: { 'content-type': 'application/json' },
      query: { lang: 'en' },
      params: {},
      body: { question: 'Where is my order?', password: '[REDACTED]' },
      binary: null,
      truncated: false,
      ts: 1766224800000,
      captured_at: 1766224820000,
    };
    const routed = (webhook: () => Response) =>
      new SidecarClient({
        baseUrl: 'http://sidecar.test',
        fetchImpl: jest.fn(async (url: string) => (String(url).endsWith('/webhook') ? webhook() : jsonResponse(inspection))) as unknown as typeof fetch,
      });

    it('shows the stored request and copies it as JSON', async () => {
      const writeText = jest.fn().mockResolvedValue(undefined);
      Object.assign(navigator, { clipboard: { writeText } });
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true }); // ClipboardButton uses the async API only then
      render(<ExecutionDrawer row={row} client={routed(() => jsonResponse(payload))} onClose={jest.fn()} />);
      fireEvent.click(screen.getByRole('tab', { name: /^Webhook/ }));

      const panel = await screen.findByTestId('webhook-data');
      expect(panel).toHaveTextContent('POST');
      expect(panel).toHaveTextContent('https://n8n.example.com/webhook/support');
      expect(panel).toHaveTextContent('Headers');
      expect(panel).toHaveTextContent('Body');
      expect(panel).not.toHaveTextContent('Params'); // empty sections are hidden

      fireEvent.click(screen.getAllByRole('button', { name: /Copy JSON/ })[0]!);
      await waitFor(() => expect(writeText).toHaveBeenCalled());
      expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({
        method: 'POST',
        url: 'https://n8n.example.com/webhook/support',
        headers: { 'content-type': 'application/json' },
        query: { lang: 'en' },
        params: {},
        body: { question: 'Where is my order?', password: '[REDACTED]' },
      });
    });

    it('explains when no webhook data was captured', async () => {
      render(<ExecutionDrawer row={row} client={routed(() => jsonResponse({ error: 'not_found' }, 404))} onClose={jest.fn()} />);
      fireEvent.click(screen.getByRole('tab', { name: /^Webhook/ }));
      expect(await screen.findByText(/No webhook data is stored for this execution/)).toBeInTheDocument();
    });
  });
});

describe('ExecutionDrawer token counts', () => {
  const step = inspection.nodes[0]!;
  const model = inspection.nodes[1]!;
  const estimatedRun = {
    ...inspection,
    nodes: [
      {
        ...step,
        name: 'AI step',
        type: '@n8n/n8n-nodes-langchain.chainLlm',
        llm: { model: null, prompt: 'hi', response: '', prompt_tokens: 12, completion_tokens: 0, total_tokens: 12, tokens_estimated: true, estimated: true, tokens_counted_on: 'OpenAI Chat Model' },
      },
      {
        ...model,
        llm: { ...model.llm!, response: '', prompt_tokens: 12, completion_tokens: 0, total_tokens: 12, reasoning_tokens: null, tokens_estimated: true, estimated: true, tokens_counted_on: null },
      },
    ],
    llm_summary: { calls: 1, prompt_tokens: 12, completion_tokens: 0, total_tokens: 12, reasoning_tokens: null, tokens_estimated: true },
  };

  it('marks n8n estimates with ~ and explains them, and counts an AI step and its model once', async () => {
    render(<ExecutionDrawer row={row} client={clientReturning(async () => jsonResponse(estimatedRun))} onClose={jest.fn()} />);
    const badges = await screen.findAllByTestId('node-tokens');
    expect(badges.map((b) => b.textContent)).toEqual(['~12 tokens', '~12 tokens']);
    // two cards (the AI step and its model) but one call: the tab counts calls, like the "LLM calls" tile
    expect(screen.getByRole('tab', { name: /LLM/ })).toHaveTextContent(/^LLM1$/);
    fireEvent.click(screen.getByText('LLM'));
    expect(screen.getByText('LLM calls').parentElement).toHaveTextContent('1');
    const calls = screen.getAllByTestId('llm-call-tokens');
    expect(calls[1]).toHaveTextContent(/^~12 tokens$/);
    expect(calls[1]).toHaveAttribute('aria-label', expect.stringContaining('Response: 0'));
    expect(screen.getByText(/counted on OpenAI Chat Model/)).toBeInTheDocument();
    expect(screen.getByTestId('llm-estimate-note')).toHaveTextContent("Estimated by n8n from visible text. Hidden reasoning tokens aren't included, so the billed amount may be higher.");
    expect(screen.getByText('Total tokens').parentElement).toHaveTextContent('~12');
    // hover shows the split
    fireEvent.mouseEnter(calls[1]!);
    fireEvent.focus(calls[1]!);
    expect(await screen.findByTestId('llm-call-tokens-tooltip')).toHaveTextContent(/Prompt: 12.*Response: 0/);
  });

  it('shows reported counts without ~ and the reasoning tokens when known', async () => {
    const reported = {
      ...inspection,
      nodes: inspection.nodes.map((n) => (n.llm ? { ...n, llm: { ...n.llm, prompt_tokens: 120, completion_tokens: 80, total_tokens: 200, reasoning_tokens: 64, tokens_estimated: false } } : n)),
      llm_summary: { calls: 1, prompt_tokens: 120, completion_tokens: 80, total_tokens: 200, reasoning_tokens: 64, tokens_estimated: false },
    };
    render(<ExecutionDrawer row={row} client={clientReturning(async () => jsonResponse(reported))} onClose={jest.fn()} />);
    expect(await screen.findByTestId('node-tokens')).toHaveTextContent(/^200 tokens$/);
    fireEvent.click(screen.getByText('LLM'));
    expect(screen.getByTestId('llm-call-tokens')).toHaveAttribute('aria-label', expect.stringMatching(/Reported by the model provider.*Prompt: 120.*Response: 80.*Reasoning: 64/s));
    expect(screen.getByText('Reasoning tokens').parentElement).toHaveTextContent('64');
    expect(screen.queryByTestId('llm-estimate-note')).not.toBeInTheDocument();
  });

  it("marks the run's saved token count when it is an estimate", async () => {
    render(<ExecutionDrawer row={{ ...row, token_count: 11, token_count_estimated: true }} client={clientReturning(async () => jsonResponse(inspection))} onClose={jest.fn()} />);
    fireEvent.click(screen.getByText('Telemetry'));
    expect(screen.getByTestId('telemetry-tokens')).toHaveTextContent(/^~11 tokens$/);
  });
});

describe('ExecutionDrawer reviews', () => {
  const saved = {
    execution_id: '1042',
    node_name: 'OpenAI Chat Model',
    run_index: 0,
    verdict: 'bad' as const,
    corrected_answer: '4',
    note: 'too wordy',
    prompt: 'Human: What is 2+2?',
    answer: '2 + 2 = 4',
    model: 'gpt-4o-mini',
    workflow_id: 'wf_ai_1',
    workflow_name: 'Support Bot',
    created_at: 1766224000000,
    updated_at: 1766224000000,
  };

  /** A sidecar that answers per URL and records what the drawer sends. */
  function sidecar(opts: { reviews?: unknown[]; n8nHasRun?: boolean } = {}) {
    const sent: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      sent.push({ method, url, body });
      if (url.includes('/reviews')) {
        if (method === 'PUT') {
          return jsonResponse({ ...saved, ...body, execution_id: '1042', updated_at: 1766224100000 });
        }
        if (method === 'DELETE') {
          return jsonResponse({ deleted: 1 });
        }
        return jsonResponse({ items: opts.reviews ?? [] });
      }
      if (url.includes('/api/n8n/execution/')) {
        return opts.n8nHasRun === false ? jsonResponse({ message: 'Execution not found in n8n (it may have been pruned)' }, 404) : jsonResponse(inspection);
      }
      return jsonResponse({}, 404);
    });
    return { client: new SidecarClient({ baseUrl: 'http://sidecar.test', fetchImpl: fetchImpl as unknown as typeof fetch }), sent };
  }

  it('marks an answer good at once, with the prompt and answer it showed', async () => {
    const { client, sent } = sidecar();
    render(<ExecutionDrawer row={row} client={client} onClose={jest.fn()} />);
    fireEvent.click(screen.getByText('LLM'));
    const box = await screen.findByTestId('review-box');
    expect(screen.getByTestId('review-good')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByTestId('review-good'));
    await waitFor(() => expect(sent.some((c) => c.method === 'PUT')).toBe(true));
    const put = sent.find((c) => c.method === 'PUT')!;
    expect(put.url).toBe('http://sidecar.test/api/executions/1042/reviews');
    expect(put.body).toEqual({
      node_name: 'OpenAI Chat Model',
      run_index: 0,
      verdict: 'good',
      corrected_answer: null,
      note: null,
      prompt: 'Human: What is 2+2?',
      answer: '2 + 2 = 4',
      model: 'gpt-4o-mini',
    });
    expect(await within(await screen.findByTestId('review-box')).findByTestId('review-status')).toHaveTextContent('Saved');
    expect(box).toBeDefined();
  });

  it('saves a corrected answer and a note with the verdict', async () => {
    const { client, sent } = sidecar();
    render(<ExecutionDrawer row={row} client={client} onClose={jest.fn()} />);
    fireEvent.click(screen.getByText('LLM'));
    fireEvent.click(await screen.findByTestId('review-open'));
    fireEvent.click(screen.getByTestId('review-bad')); // with the form open, nothing is sent until Save
    expect(sent.some((c) => c.method === 'PUT')).toBe(false);
    fireEvent.change(screen.getByTestId('review-corrected'), { target: { value: '4' } });
    fireEvent.change(screen.getByTestId('review-note'), { target: { value: 'too wordy' } });
    fireEvent.click(screen.getByTestId('review-save'));
    await waitFor(() => expect(sent.find((c) => c.method === 'PUT')?.body).toMatchObject({ verdict: 'bad', corrected_answer: '4', note: 'too wordy' }));
  });

  it('shows a saved review and deletes it after confirming', async () => {
    const { client, sent } = sidecar({ reviews: [saved] });
    render(<ExecutionDrawer row={row} client={client} onClose={jest.fn()} />);
    fireEvent.click(screen.getByText('LLM'));
    await waitFor(() => expect(screen.getByTestId('review-bad')).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByTestId('review-corrected')).toHaveValue('4');
    expect(screen.getByTestId('review-note')).toHaveValue('too wordy');
    fireEvent.click(screen.getByTestId('review-delete'));
    expect(sent.some((c) => c.method === 'DELETE')).toBe(false); // asks first
    fireEvent.click(screen.getByText('Delete review'));
    await waitFor(() => expect(sent.find((c) => c.method === 'DELETE')?.url).toBe('http://sidecar.test/api/executions/1042/reviews?node_name=OpenAI+Chat+Model&run_index=0'));
    await waitFor(() => expect(screen.getByTestId('review-bad')).toHaveAttribute('aria-pressed', 'false'));
  });

  it('shows saved reviews with their prompt and answer after n8n deleted the run', async () => {
    const { client } = sidecar({ reviews: [saved], n8nHasRun: false });
    render(<ExecutionDrawer row={row} client={client} onClose={jest.fn()} />);
    fireEvent.click(screen.getByText('LLM'));
    const card = await screen.findByTestId('saved-review');
    expect(card).toHaveTextContent('OpenAI Chat Model');
    expect(card).toHaveTextContent('Human: What is 2+2?');
    expect(card).toHaveTextContent('2 + 2 = 4');
    expect(card).toHaveTextContent('Corrected answer');
    expect(within(card).getByTestId('review-bad')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Execution data no longer in n8n')).toBeInTheDocument();
  });

  it('shows the error code in the Telemetry tab', async () => {
    const { client } = sidecar();
    render(<ExecutionDrawer row={{ ...row, error_code: '404' }} client={client} onClose={jest.fn()} />);
    fireEvent.click(screen.getByText('Telemetry'));
    expect(screen.getByTestId('telemetry-error-code')).toHaveTextContent('404');
  });
});
