import { describe, expect, it } from 'vitest';
import {
  ValidationError,
  errorSignature,
  normalizeErrorPayload,
  normalizeRunPayload,
  normalizeStatus,
  normalizeTag,
  parseTime,
} from '../src/normalize.js';

const NOW = 1_766_224_800_000;
const errorTriggerItem = {
  execution: {
    id: '231',
    url: 'https://n8n.example.com/execution/231',
    retryOf: '34',
    error: { message: 'Example Error Message', stack: 'Stacktrace' },
    lastNodeExecuted: 'Node With Error',
    mode: 'manual',
  },
  workflow: { id: '1', name: 'Example Workflow' },
};

describe('normalizeErrorPayload', () => {
  it('maps the documented Error Trigger payload', () => {
    const ev = normalizeErrorPayload(errorTriggerItem, NOW);
    expect(ev).toMatchObject({
      source: 'error',
      execution_id: '231',
      workflow_id: '1',
      workflow_name: 'Example Workflow',
      status: 'error',
      outcome_tag: 'error',
      failed_node: 'Node With Error',
      error_message: 'Example Error Message',
      error_stack: 'Stacktrace',
      mode: 'manual',
      execution_url: 'https://n8n.example.com/execution/231',
      retry_of: '34',
      ts: NOW,
    });
  });

  it('accepts the array form and n8n item wrappers', () => {
    expect(normalizeErrorPayload([errorTriggerItem], NOW).execution_id).toBe('231');
    expect(normalizeErrorPayload({ json: errorTriggerItem }, NOW).execution_id).toBe('231');
  });

  it('handles the trigger-failure variant without an execution id', () => {
    const ev = normalizeErrorPayload(
      { trigger: { error: { message: 'Webhook auth failed', node: { name: 'Webhook' } }, mode: 'trigger' }, workflow: { id: '9', name: 'W' } },
      NOW
    );
    expect(ev.execution_id).toBeNull();
    expect(ev.failed_node).toBe('Webhook');
    expect(ev.error_message).toBe('Webhook auth failed');
    expect(ev.mode).toBe('trigger');
  });

  it('lets flat fields override and parses metadata strings', () => {
    const ev = normalizeErrorPayload({ ...errorTriggerItem, failed_node: 'Override', metadata_json: '{"customer":"acme"}' }, NOW);
    expect(ev.failed_node).toBe('Override');
    expect(JSON.parse(ev.metadata_json!)).toEqual({ customer: 'acme' });
  });

  it('rejects payloads without a workflow', () => {
    expect(() => normalizeErrorPayload({ execution: { id: '1' } })).toThrow(ValidationError);
    expect(() => normalizeErrorPayload('nope')).toThrow(ValidationError);
  });
});

describe('normalizeRunPayload', () => {
  const opts = { highTokenThreshold: 4000 };
  const base = { workflow_id: 'wf1', workflow_name: 'Flow', execution_id: 77 };

  it('derives outcome tags when none supplied', () => {
    expect(normalizeRunPayload({ ...base, status: 'success' }, opts, NOW).outcome_tag).toBe('ok');
    expect(normalizeRunPayload({ ...base, status: 'success', token_count: 9000 }, opts, NOW).outcome_tag).toBe('high_tokens');
    expect(normalizeRunPayload({ ...base, status: 'failed' }, opts, NOW)).toMatchObject({ status: 'error', outcome_tag: 'error' });
  });

  it('infers error status from failure fields and normalizes tags', () => {
    const ev = normalizeRunPayload({ ...base, failed_node: 'HTTP', error_message: 'boom', outcome_tag: 'Fallback Triggered' }, opts, NOW);
    expect(ev.status).toBe('error');
    expect(ev.outcome_tag).toBe('fallback_triggered');
    expect(ev.execution_id).toBe('77');
  });

  it('coerces numeric strings and blank values', () => {
    const ev = normalizeRunPayload({ ...base, duration_ms: '1500', token_count: '', metadata_json: { a: 1 } }, opts, NOW);
    expect(ev.duration_ms).toBe(1500);
    expect(ev.token_count).toBeNull();
    expect(ev.metadata_json).toBe('{"a":1}');
  });

  it('computes duration from started_at when duration_ms is absent', () => {
    const ev = normalizeRunPayload({ ...base, started_at: new Date(NOW - 2500).toISOString() }, opts, NOW);
    expect(ev.duration_ms).toBe(2500);
  });

  it('requires execution_id and a workflow identifier', () => {
    expect(() => normalizeRunPayload({ workflow_id: 'x' }, opts)).toThrow(/execution_id/);
    expect(() => normalizeRunPayload({ execution_id: '1' }, opts)).toThrow(/workflow/);
  });

  it('rejects oversized metadata', () => {
    expect(() => normalizeRunPayload({ ...base, metadata_json: { big: 'x'.repeat(70_000) } }, opts)).toThrow(/64KB/);
  });
});

describe('helpers', () => {
  it('groups error messages that differ only by variable parts', () => {
    const a = errorSignature('Item 42 not found at https://api.x.com/v1/items/42 (id 3f2b8c1e-1111-4222-8333-944455556666)');
    const b = errorSignature('Item 7 not found at https://api.x.com/v1/items/7 (id 00000000-1111-4222-8333-944455556666)');
    expect(a).toBe(b);
    expect(a).toBe('Item <n> not found at <url> (id <uuid>)');
    expect(errorSignature('The resource "users" is missing')).toBe(errorSignature('The resource "orders" is missing'));
    expect(errorSignature('Payment API returned 503 for order D-412 [line 2]')).toBe(
      errorSignature('Payment API returned 503 for order E-999 [line 2]')
    );
    expect(errorSignature('Payment API returned 503 for order D-412 [line 2]')).toBe('Payment API returned <n> for order <id> [line <n>]');
    expect(errorSignature('user_8f3a missing scope')).toBe('<id> missing scope');
    expect(errorSignature(null)).toBeNull();
  });

  it('normalizes statuses and tags', () => {
    expect(normalizeStatus('SUCCESS')).toBe('success');
    expect(normalizeStatus('cancelled')).toBe('canceled');
    expect(normalizeStatus('weird')).toBe('unknown');
    expect(normalizeStatus(undefined, 'success')).toBe('success');
    expect(normalizeTag('  High Tokens!! ')).toBe('high_tokens');
  });

  it('parses seconds, milliseconds and ISO times', () => {
    expect(parseTime(1_766_224_800)).toBe(NOW);
    expect(parseTime(String(NOW))).toBe(NOW);
    expect(parseTime('2025-12-20T10:00:00.000Z')).toBe(NOW);
    expect(parseTime('garbage')).toBeNull();
  });
});

describe('normalizeN8nExecution', () => {
  it('maps finished executions and skips running ones', async () => {
    const { normalizeN8nExecution } = await import('../src/normalize.js');
    expect(normalizeN8nExecution({ id: 1, status: 'running' })).toBeNull();
    expect(normalizeN8nExecution({ id: 1, status: 'new' })).toBeNull();
    expect(normalizeN8nExecution({ id: 1, finished: true, workflowId: 3, startedAt: '2025-12-20T10:00:00Z', stoppedAt: '2025-12-20T10:00:00.250Z' })).toMatchObject({
      source: 'enrich',
      execution_id: '1',
      workflow_id: '3',
      status: 'success',
      outcome_tag: null,
      duration_ms: 250,
    });
  });
});
