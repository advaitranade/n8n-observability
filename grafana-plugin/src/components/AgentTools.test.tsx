import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SidecarClient } from '../api';
import { AgentCalls, AgentStatus, ToolDataSummary } from './AgentTools';
import { jsonResponse } from '../testFixtures';
import type { AgentReplayDetails, ReplayToolData } from '../types';

const toolData: ReplayToolData = {
  agent_node: 'AI Agent',
  agent_run: 0,
  tools: [
    {
      name: 'Lookup_Customer',
      node_name: 'Lookup Customer',
      node_type: 'n8n-nodes-base.httpRequestTool',
      description: 'Look up',
      schema_source: 'n8n',
      kind: 'read',
      kind_reason: 'an HTTP GET request',
      effective_kind: 'read',
      kind_source: 'auto',
    },
    {
      name: 'Send_Email',
      node_name: 'Send Email',
      node_type: 'n8n-nodes-base.gmailTool',
      description: 'Send',
      schema_source: 'rebuilt',
      kind: 'write',
      kind_reason: 'operation "send"',
      effective_kind: 'write',
      kind_source: 'auto',
    },
  ],
  calls: [
    {
      seq: 0,
      tool_name: 'Lookup_Customer',
      arguments: { customer_id: 'C-42' },
      response: { name: 'Ann' },
      error: null,
      approval: null,
      truncated: false,
    },
    {
      seq: 1,
      tool_name: 'Send_Email',
      arguments: { to: '[email]' },
      response: { id: 'm1' },
      error: null,
      approval: null,
      truncated: false,
    },
  ],
  final_answer_tool: false,
  estimated_calls: 4,
};

const agent: AgentReplayDetails = {
  status: 'answered',
  model_calls: 3,
  max_calls: 4,
  saved_calls: 2,
  responses_hash: 'abc',
  tool_calls: [
    {
      step: 1,
      tool_name: 'Lookup_Customer',
      arguments: { customer_id: 'C-42' },
      status: 'matched',
      kind: 'read',
      original_seq: 0,
      original_arguments: { customer_id: 'C-42' },
      reason: null,
      would_have_called: false,
      assumed: false,
      not_verified: [],
      drafts: [],
    },
    {
      step: 2,
      tool_name: 'Send_Email',
      arguments: { to: '[email]', message: 'New draft' },
      status: 'draft_differs',
      kind: 'write',
      original_seq: 1,
      original_arguments: { to: '[email]', message: 'Old draft' },
      reason: null,
      would_have_called: true,
      assumed: true,
      not_verified: ['$.to'],
      drafts: [{ path: '$.message', replay: 'New draft', original: 'Old draft' }],
    },
  ],
};

describe('agent replay details', () => {
  it('shows each tool call: would have called, drafts side by side, assumed approval and an unverified recipient', () => {
    render(<AgentCalls agent={agent} />);
    expect(screen.getByText(/3 model calls \(limit 4\)/)).toBeInTheDocument();
    const calls = screen.getAllByTestId('agent-call');
    expect(calls).toHaveLength(2);
    expect(within(calls[0]).queryByText(/would have called/)).not.toBeInTheDocument();
    expect(within(calls[1]).getByText('would have called (not run)')).toBeInTheDocument();
    expect(within(calls[1]).getByText('approval assumed')).toBeInTheDocument();
    expect(within(calls[1]).getByText('recipient not verified')).toBeInTheDocument();
    const drafts = within(calls[1]).getByTestId('agent-drafts');
    expect(drafts).toHaveTextContent('This replay');
    expect(drafts).toHaveTextContent('New draft');
    expect(drafts).toHaveTextContent('Old draft');
  });

  it('labels a diverged replay and one with no tool data', () => {
    const { rerender } = render(
      <AgentStatus replay={{ tool_mode: 'agent', agent: { ...agent, status: 'diverged' } }} />
    );
    expect(screen.getByTestId('agent-status')).toHaveTextContent(/Diverged/);
    rerender(<AgentStatus replay={{ tool_mode: 'no_tool_data', agent: null }} />);
    expect(screen.getByTestId('agent-no-tool-data')).toHaveTextContent(/No tool data/);
  });

  it('lets you relabel a tool read or write', async () => {
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      return jsonResponse({ name: 'Send_Email', kind: body.kind, kind_source: body.kind ? 'yours' : 'auto' });
    });
    const client = new SidecarClient({
      baseUrl: 'http://sidecar:4000',
      readToken: 'r',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    render(<ToolDataSummary data={toolData} workflowId="wf_tools" client={client} />);
    expect(screen.getByTestId('tool-Send_Email')).toHaveTextContent(/1 saved/);
    expect(screen.getByTestId('tool-Send_Email')).toHaveTextContent(/arguments rebuilt/);
    fireEvent.click(within(screen.getByTestId('tool-Send_Email')).getByText('Read'));
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://sidecar:4000/api/workflows/wf_tools/tools/Send_Email/kind');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ kind: 'read' });
  });
});
