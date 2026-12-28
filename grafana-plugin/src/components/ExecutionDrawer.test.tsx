import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SidecarClient, SidecarError } from '../api';
import { ExecutionDrawer } from './ExecutionDrawer';
import { inspection, jsonResponse, row } from '../testFixtures';

function clientReturning(impl: () => Promise<Response>) {
  return new SidecarClient({ baseUrl: 'http://sidecar.test', fetchImpl: jest.fn(impl) as unknown as typeof fetch });
}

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
    expect(screen.getByText(/25 in \/ 7 out \/ 32 total/)).toBeInTheDocument();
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
