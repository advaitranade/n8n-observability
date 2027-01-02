import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { inspectExecution, tokenCountEstimated } from '../src/inspector.js';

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
    // the AI Agent and its model node are one call
    expect(result.llm_summary).toEqual({
      calls: 1,
      prompt_tokens: 25,
      completion_tokens: 7,
      total_tokens: 32,
      reasoning_tokens: null,
      tokens_estimated: false,
    });
    expect(result.nodes[1]!.llm!.tokens_counted_on).toBe('OpenAI Chat Model');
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

// Shaped like a real n8n 2.x AI run: a Basic LLM Chain ("AI step") with an OpenAI chat model sub-node.
type Usage = Record<string, unknown>;
interface Call {
  usage?: Usage;
  estimate?: Usage;
  usageReported?: boolean;
  text?: string;
}
function aiRun(opts: { calls: Call[]; stepTracing?: Record<string, unknown> | null; withWorkflow?: boolean; extraStep?: boolean }) {
  const modelRuns = opts.calls.map((c, i) => ({
    startTime: 100 + i,
    executionTime: 5,
    executionIndex: 2 + i,
    executionStatus: 'success',
    source: [],
    inputOverride: { ai_languageModel: [[{ json: { messages: ['Human: hi'], estimatedTokens: 9 } }]] },
    metadata: {
      tracing: { 'gen_ai.provider.name': 'openai', 'gen_ai.request.model': 'gpt-5.4-nano', 'n8n.llm.usage_reported': c.usageReported ?? c.usage !== undefined },
    },
    data: {
      ai_languageModel: [
        [
          {
            json: {
              response: { generations: [[{ text: c.text ?? 'hello' }]] },
              ...(c.usage ? { tokenUsage: c.usage } : {}),
              ...(c.estimate ? { tokenUsageEstimate: c.estimate } : {}),
            },
          },
        ],
      ],
    },
  }));
  const runData: Record<string, unknown[]> = {
    Trigger: [{ startTime: 1, executionTime: 1, executionIndex: 0, executionStatus: 'success', source: [], data: { main: [[{ json: { q: 'hi' } }]] } }],
    'AI step': [
      {
        startTime: 50,
        executionTime: 20,
        executionIndex: 1,
        executionStatus: 'success',
        source: [{ previousNode: 'Trigger' }],
        ...(opts.stepTracing === null ? {} : { metadata: { tracing: opts.stepTracing ?? {} } }),
        data: { main: [[{ json: { text: opts.calls.map((c) => c.text ?? 'hello').join(' ') } }]] },
      },
    ],
    'OpenAI model': modelRuns,
  };
  const workflow = {
    id: 'wf1',
    name: 'Tokens',
    nodes: [
      { name: 'Trigger', type: 'n8n-nodes-base.manualTrigger' },
      { name: 'AI step', type: '@n8n/n8n-nodes-langchain.chainLlm' },
      { name: 'OpenAI model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: { model: { value: 'gpt-5.4-nano' } } },
    ],
    connections: {
      Trigger: { main: [[{ node: 'AI step', type: 'main', index: 0 }]] },
      'OpenAI model': { ai_languageModel: [[{ node: 'AI step', type: 'ai_languageModel', index: 0 }]] },
    },
  };
  const raw = {
    id: '77',
    workflowId: 'wf1',
    status: 'success',
    ...(opts.withWorkflow === false ? {} : { workflowData: workflow }),
    data: { resultData: { runData } },
  };
  return inspectExecution(raw, { maxItemsPerNode: 50, n8nUrl: null });
}
const node = (r: ReturnType<typeof aiRun>, name: string, run = 0) => r.nodes.filter((n) => n.name === name)[run]!;

describe("an agent's answer", () => {
  it('is its structured output as JSON when it has an output parser (the form an agent replay answers in)', () => {
    const ex = structuredClone(execution);
    const answer = [{ recipient: 'ann@acme.com', subject: 'Renewal', message: 'Hi Ann' }];
    ex.data.resultData.runData['AI Agent'][0].data = { main: [[{ json: { output: answer } }]] };
    const agent = inspectExecution(ex, { maxItemsPerNode: 50, workflow, n8nUrl: null }).nodes.find((n) => n.name === 'AI Agent')!;
    expect(agent.llm?.response).toBe(JSON.stringify(answer));
    // a text answer is still read as text, and a model call's text wins over any output
    expect(result0().nodes.find((n) => n.name === 'OpenAI Chat Model')!.llm!.response).toBe('2 + 2 = 4');
  });
});
const result0 = () => inspectExecution(execution, { maxItemsPerNode: 50, workflow, n8nUrl: null });

describe('token counts: reported or estimated by n8n', () => {
  it('uses the usage the provider reported, with reasoning tokens', () => {
    const r = aiRun({
      calls: [
        {
          usage: { promptTokens: 120, completionTokens: 80, totalTokens: 200, completion_tokens_details: { reasoning_tokens: 64 } },
          // n8n may still write its own estimate next to it: the reported usage wins
          estimate: { promptTokens: 9, completionTokens: 1, totalTokens: 10 },
        },
      ],
      stepTracing: { 'llm.tokens.in': 120, 'llm.tokens.out': 80, 'llm.tokens.total': 200, 'llm.tokens.estimated': false },
    });
    expect(node(r, 'OpenAI model').llm).toMatchObject({
      prompt_tokens: 120,
      completion_tokens: 80,
      total_tokens: 200,
      reasoning_tokens: 64,
      tokens_estimated: false,
      tokens_counted_on: null,
    });
    expect(r.llm_summary).toEqual({ calls: 1, prompt_tokens: 120, completion_tokens: 80, total_tokens: 200, reasoning_tokens: 64, tokens_estimated: false });
    expect(tokenCountEstimated(200, r)).toBe(false);
  });

  it('marks n8n estimates (tokenUsageEstimate, usage_reported false, llm.tokens.estimated)', () => {
    const r = aiRun({
      calls: [{ estimate: { completionTokens: 1, promptTokens: 10, totalTokens: 11 } }],
      stepTracing: { 'llm.tokens.in': 10, 'llm.tokens.out': 1, 'llm.tokens.total': 11, 'llm.tokens.estimated': true },
    });
    expect(node(r, 'OpenAI model').llm).toMatchObject({ prompt_tokens: 10, completion_tokens: 1, total_tokens: 11, reasoning_tokens: null, tokens_estimated: true });
    expect(node(r, 'AI step').llm).toMatchObject({ total_tokens: 11, tokens_estimated: true });
    expect(r.llm_summary).toMatchObject({ total_tokens: 11, tokens_estimated: true, reasoning_tokens: null });
    expect(tokenCountEstimated(11, r)).toBe(true);
  });

  it('a usage object is an estimate when n8n says the provider reported none', () => {
    const r = aiRun({ calls: [{ usage: { promptTokens: 9, completionTokens: 2, totalTokens: 11 }, usageReported: false }] });
    expect(node(r, 'OpenAI model').llm!.tokens_estimated).toBe(true);
  });

  it('keeps 0 estimated output tokens of a blank answer', () => {
    const r = aiRun({
      calls: [{ text: '', estimate: { completionTokens: 0, promptTokens: 12, totalTokens: 12 } }],
      stepTracing: { 'llm.tokens.in': 12, 'llm.tokens.out': 0, 'llm.tokens.total': 12, 'llm.tokens.estimated': true },
    });
    expect(node(r, 'OpenAI model').llm).toMatchObject({ prompt_tokens: 12, completion_tokens: 0, total_tokens: 12, tokens_estimated: true });
    expect(r.llm_summary).toEqual({ calls: 1, prompt_tokens: 12, completion_tokens: 0, total_tokens: 12, reasoning_tokens: null, tokens_estimated: true });
  });

  it('marks a total that mixes reported and estimated counts as estimated', () => {
    const r = aiRun({
      calls: [
        { usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, reasoningTokens: 20 } },
        { estimate: { promptTokens: 30, completionTokens: 5, totalTokens: 35 } },
      ],
      stepTracing: { 'llm.tokens.in': 130, 'llm.tokens.out': 55, 'llm.tokens.total': 185, 'llm.tokens.estimated': true },
    });
    expect(node(r, 'OpenAI model', 0).llm!.tokens_estimated).toBe(false);
    expect(node(r, 'OpenAI model', 1).llm!.tokens_estimated).toBe(true);
    expect(r.llm_summary).toEqual({ calls: 2, prompt_tokens: 130, completion_tokens: 55, total_tokens: 185, reasoning_tokens: 20, tokens_estimated: true });
    // a saved token_count: the mixed total is estimated; the reported call alone is not; an unknown number can't be told
    expect(tokenCountEstimated(185, r)).toBe(true);
    expect(tokenCountEstimated(150, r)).toBe(false);
    expect(tokenCountEstimated(35, r)).toBe(true);
    expect(tokenCountEstimated(999, r)).toBeNull();
  });

  it('counts an AI step and its model node once', () => {
    const r = aiRun({
      calls: [{ estimate: { promptTokens: 9, completionTokens: 1, totalTokens: 10 } }, { estimate: { promptTokens: 9, completionTokens: 1, totalTokens: 10 } }],
      stepTracing: { 'llm.tokens.in': 18, 'llm.tokens.out': 2, 'llm.tokens.total': 20, 'llm.tokens.estimated': true },
    });
    // the step reports the same tokens as its model node's two runs
    expect(node(r, 'AI step').llm).toMatchObject({ total_tokens: 20, tokens_counted_on: 'OpenAI model' });
    expect(r.llm_summary).toMatchObject({ calls: 2, total_tokens: 20, prompt_tokens: 18, completion_tokens: 2 });
    // also without the workflow's connections
    expect(aiRun({ calls: [{ estimate: { promptTokens: 9, completionTokens: 1, totalTokens: 10 } }], stepTracing: { 'llm.tokens.total': 10, 'llm.tokens.estimated': true }, withWorkflow: false }).llm_summary).toMatchObject({ calls: 1, total_tokens: 10 });
  });

  it("uses the AI step's own count when its model node has none", () => {
    const r = aiRun({ calls: [{}], stepTracing: { 'llm.tokens.in': 9, 'llm.tokens.out': 1, 'llm.tokens.total': 10, 'llm.tokens.estimated': true } });
    expect(node(r, 'OpenAI model').llm!.total_tokens).toBeNull();
    expect(node(r, 'AI step').llm).toMatchObject({ total_tokens: 10, tokens_estimated: true, tokens_counted_on: null });
    expect(node(r, 'OpenAI model').llm!.tokens_counted_on).toBe('AI step');
    expect(r.llm_summary).toMatchObject({ calls: 1, total_tokens: 10, tokens_estimated: true });
    expect(tokenCountEstimated(10, r)).toBe(true);
    // no token data at all: unknown
    expect(tokenCountEstimated(10, aiRun({ calls: [{}], stepTracing: null }))).toBeNull();
  });
});
