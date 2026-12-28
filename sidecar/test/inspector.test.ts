import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { inspectExecution } from '../src/inspector.js';

const load = (f: string) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const execution = load('execution-ai.json');
const workflow = load('workflow-ai.json');

describe('inspectExecution', () => {
  const result = inspectExecution(execution, { maxItemsPerNode: 50, workflow, n8nUrl: 'http://n8n/workflow/wf_ai_1/executions/1042' });

  it('summarizes execution metadata', () => {
    expect(result.execution).toMatchObject({
      id: '1042',
      workflow_id: 'wf_ai_1',
      workflow_name: 'Support Bot',
      status: 'error',
      mode: 'webhook',
      duration_ms: 2500,
      last_node_executed: 'Format Reply',
      error: { message: "Cannot read properties of undefined (reading 'text')", node: 'Format Reply' },
    });
    expect(result.n8n_url).toBe('http://n8n/workflow/wf_ai_1/executions/1042');
  });

  it('orders nodes chronologically with types, timings and status', () => {
    expect(result.nodes.map((n) => n.name)).toEqual(['Webhook', 'AI Agent', 'OpenAI Chat Model', 'Format Reply']);
    expect(result.nodes[2]).toMatchObject({ type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', execution_time_ms: 2100, status: 'success' });
    expect(result.nodes[3]).toMatchObject({
      status: 'error',
      error: { message: "Cannot read properties of undefined (reading 'text')", description: "Check the expression in field 'reply'" },
    });
  });

  it("reconstructs node input from the parent node's output", () => {
    const agent = result.nodes[1]!;
    expect(agent.input).toHaveLength(1);
    expect(agent.input[0]!.items[0]).toMatchObject({ json: { chatInput: 'What is 2+2?' } });
    expect(agent.output[0]).toMatchObject({ connection: 'main', index: 0, total: 1, truncated: false });
  });

  it('strips binary payload bytes but keeps their metadata', () => {
    const item = result.nodes[0]!.output[0]!.items[0] as { binary: Record<string, unknown> };
    expect(item.binary.attachment).toEqual({ fileName: 'a.png', mimeType: 'image/png', fileSize: '12 kB' });
    expect(JSON.stringify(result)).not.toContain('iVBORw0KGgo');
  });

  it('extracts LLM prompt, response, model and token usage', () => {
    const llm = result.nodes[2]!.llm!;
    expect(llm).toMatchObject({
      model: 'gpt-4o-mini',
      response: '2 + 2 = 4',
      prompt_tokens: 25,
      completion_tokens: 7,
      total_tokens: 32,
      estimated: false,
    });
    expect(llm.prompt).toContain('What is 2+2?');
    expect(result.nodes[2]!.input[0]!.connection).toBe('ai_languageModel');
    expect(result.nodes[0]!.llm).toBeNull();
    expect(result.llm_summary).toEqual({ calls: 2, prompt_tokens: 25, completion_tokens: 7, total_tokens: 32 });
  });

  it('truncates long item lists and oversized items', () => {
    const many = {
      id: '1',
      workflowId: 'w',
      data: {
        resultData: {
          runData: {
            Big: [{ startTime: 1, executionTime: 1, source: [], data: { main: [[...Array(10)].map((_, i) => ({ json: { i, blob: i === 0 ? 'x'.repeat(5000) : '' } }))] } }],
          },
        },
      },
    };
    const r = inspectExecution(many, { maxItemsPerNode: 3, maxItemBytes: 1000, n8nUrl: null });
    const block = r.nodes[0]!.output[0]!;
    expect(block).toMatchObject({ total: 10, truncated: true });
    expect(block.items).toHaveLength(3);
    expect(block.items[0]).toMatchObject({ json: { _truncated: true } });
  });

  it('tolerates empty or legacy payloads', () => {
    const r = inspectExecution({ id: 5, finished: true, data: { runData: {} } }, { maxItemsPerNode: 5, n8nUrl: null });
    expect(r.execution.status).toBe('success');
    expect(r.nodes).toEqual([]);
  });
});
