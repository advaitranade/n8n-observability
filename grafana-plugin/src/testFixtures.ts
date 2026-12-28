import type { ExecutionRow, Inspection, Stats } from './types';

export const row: ExecutionRow = {
  id: 1,
  execution_id: '1042',
  workflow_id: 'wf_ai_1',
  workflow_name: 'Support Bot',
  status: 'error',
  outcome_tag: 'error',
  failed_node: 'Format Reply',
  error_message: "Cannot read properties of undefined (reading 'text')",
  error_stack: 'TypeError: at Format Reply',
  error_signature: "Cannot read properties of undefined (reading '<str>')",
  duration_ms: 2500,
  token_count: 32,
  mode: 'webhook',
  execution_url: null,
  retry_of: null,
  metadata: { customer: 'acme' },
  has_error_event: true,
  has_run_event: true,
  started_at: null,
  finished_at: 1766224802500,
  ts: 1766224802500,
  n8n_url: 'http://localhost:5678/workflow/wf_ai_1/executions/1042',
};

export const okRow: ExecutionRow = {
  ...row,
  id: 2,
  execution_id: '1043',
  status: 'success',
  outcome_tag: 'fallback_triggered',
  failed_node: null,
  error_message: null,
  error_signature: null,
  duration_ms: 900,
  ts: 1766224900000,
  n8n_url: 'http://localhost:5678/workflow/wf_ai_1/executions/1043',
};

export const stats: Stats = {
  total: 2,
  total_tokens: 64,
  avg_duration_ms: 1700,
  by_status: [
    { status: 'error', count: 1 },
    { status: 'success', count: 1 },
  ],
  by_outcome: [
    { outcome_tag: 'error', count: 1 },
    { outcome_tag: 'fallback_triggered', count: 1 },
  ],
  workflows: [{ workflow_id: 'wf_ai_1', workflow_name: 'Support Bot', count: 2, error_count: 1, avg_duration_ms: 1700, total_tokens: 64 }],
  error_groups: [
    { error_signature: "Cannot read properties of undefined (reading '<str>')", sample_message: row.error_message, count: 1, workflow_count: 1, last_seen: row.ts },
  ],
};

export const inspection: Inspection = {
  execution: {
    id: '1042',
    workflow_id: 'wf_ai_1',
    workflow_name: 'Support Bot',
    status: 'error',
    mode: 'webhook',
    started_at: '2025-12-20T10:00:00.000Z',
    stopped_at: '2025-12-20T10:00:02.500Z',
    duration_ms: 2500,
    retry_of: null,
    last_node_executed: 'Format Reply',
    error: { message: "Cannot read properties of undefined (reading 'text')", node: 'Format Reply' },
  },
  nodes: [
    {
      name: 'Webhook',
      type: 'n8n-nodes-base.webhook',
      run_index: 0,
      start_time: 1766224800000,
      execution_time_ms: 2,
      status: 'success',
      error: null,
      input: [],
      output: [{ connection: 'main', index: 0, items: [{ json: { chatInput: 'What is 2+2?' } }], total: 1, truncated: false }],
      llm: null,
    },
    {
      name: 'OpenAI Chat Model',
      type: '@n8n/n8n-nodes-langchain.lmChatOpenAi',
      run_index: 0,
      start_time: 1766224800050,
      execution_time_ms: 2100,
      status: 'success',
      error: null,
      input: [{ connection: 'ai_languageModel', index: 0, items: [{ json: { messages: ['Human: What is 2+2?'] } }], total: 1, truncated: false }],
      output: [{ connection: 'ai_languageModel', index: 0, items: [{ json: { response: { generations: [[{ text: '4' }]] } } }], total: 1, truncated: false }],
      llm: { model: 'gpt-4o-mini', prompt: 'Human: What is 2+2?', response: '2 + 2 = 4', prompt_tokens: 25, completion_tokens: 7, total_tokens: 32, estimated: false },
    },
    {
      name: 'Format Reply',
      type: 'n8n-nodes-base.set',
      run_index: 0,
      start_time: 1766224802400,
      execution_time_ms: 5,
      status: 'error',
      error: { message: "Cannot read properties of undefined (reading 'text')", description: "Check the expression in field 'reply'" },
      input: [],
      output: [],
      llm: null,
    },
  ],
  llm_summary: { calls: 1, prompt_tokens: 25, completion_tokens: 7, total_tokens: 32 },
  n8n_url: 'http://localhost:5678/workflow/wf_ai_1/executions/1042',
};

export function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}
