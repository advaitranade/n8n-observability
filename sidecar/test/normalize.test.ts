import { describe, expect, it } from 'vitest';
import {
  ValidationError,
  errorIdentifiers,
  errorCodeOf,
  errorItem,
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

  it("keeps n8n's error description next to the message", () => {
    const ev = normalizeErrorPayload({
      execution: { id: '922', error: { message: 'The resource you are requesting could not be found', description: 'The model `gpt-5-mini` has been deprecated' } },
      workflow: { id: 'w' },
    });
    expect(ev).toMatchObject({ error_message: 'The resource you are requesting could not be found', error_description: 'The model `gpt-5-mini` has been deprecated' });
    // the cause is part of the group, masked like the message
    expect(ev.error_signature).toBe('The resource you are requesting could not be found — The model `<str>` has been deprecated');
    // no duplicate when the description is all there is
    expect(normalizeErrorPayload({ execution: { id: '1', error: { description: 'Only this' } }, workflow: { id: 'w' } })).toMatchObject({ error_message: 'Only this', error_description: null });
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
    expect(errorSignature('Payment API returned 503 for order D-412 [line 2]')).toBe('Payment API returned 503 for order <id> [line <n>]');
    expect(errorSignature('user_8f3a missing scope')).toBe('<id> missing scope');
    expect(errorSignature(null)).toBeNull();
  });

  it('extracts the identifiers errorSignature replaces, but not durations, sizes or status codes', () => {
    expect(errorIdentifiers('Payment API returned 503 for order D-412 [line 2]')).toEqual(['D-412']);
    expect(errorIdentifiers('Item 42 not found at https://api.x.com/v1/items/42 (id 3f2b8c1e-1111-4222-8333-944455556666)')).toEqual([
      '42',
      '3f2b8c1e-1111-4222-8333-944455556666',
    ]);
    expect(errorIdentifiers('Order 123456 not found')).toEqual(['123456']);
    expect(errorIdentifiers("Customer 'CUS-0042' does not exist")).toEqual(['CUS-0042']);
    expect(errorIdentifiers('Invalid email jane@example.com for contact 5521')).toEqual(['jane@example.com', '5521']);
    expect(errorIdentifiers('Order "A-77" for item #12 failed')).toEqual(['A-77', '12']);
    expect(errorIdentifiers('user_8f3a missing scope')).toEqual(['user_8f3a']);
    expect(errorItem('Order "A-77" for item #12 failed')).toBe('A-77 · 12');

    for (const noId of [
      'Request failed with status code 404',
      '404 Not Found',
      'timeout of 30000ms exceeded',
      'Timed out after 30 seconds',
      'Rate limit of 100 requests per minute exceeded, retry after 60s',
      'Payload too large: 2048 bytes > 1024',
      'Model gpt-4o returned 429 Too Many Requests',
      'Execution failed at 2025-12-20T10:00:00Z',
      'The resource "users" is missing',
      "Cannot read properties of undefined (reading 'name')",
      'Error in node HTTP Request1 on line 3',
    ]) {
      expect(errorIdentifiers(noId), noId).toEqual([]);
      expect(errorItem(noId)).toBeNull();
    }
    expect(errorIdentifiers(null)).toEqual([]);
  });

  describe('signature rules keep the cause and mask what changes per run', () => {
    it('keeps HTTP status codes: 401 and 503 are different causes', () => {
      const a = errorSignature('Request failed with status code 401');
      const b = errorSignature('Request failed with status code 503');
      expect(a).toBe('Request failed with status code 401');
      expect(b).toBe('Request failed with status code 503');
      expect(a).not.toBe(b);
      expect(errorSignature('404 Not Found')).toBe('404 Not Found');
      expect(errorSignature('Model gpt-4o returned 429 Too Many Requests')).toBe('Model <id> returned 429 Too Many Requests');
      // a 3-digit number that is a record id stays masked
      expect(errorSignature('Item 404 not found')).toBe('Item <n> not found');
      expect(errorSignature('Order D-404 Not Found')).toBe('Order <id> Not Found');
    });

    it('keeps quoted field names: "email" and "phone" are different causes', () => {
      const email = errorSignature('Missing required field "email"');
      const phone = errorSignature('Missing required field "phone"');
      expect(email).toBe('Missing required field "email"');
      expect(phone).toBe('Missing required field "phone"');
      expect(email).not.toBe(phone);
      expect(errorSignature('"email" is required')).not.toBe(errorSignature('"phone" is required'));
      expect(errorSignature("Cannot read properties of undefined (reading 'name')")).toBe("Cannot read properties of undefined (reading 'name')");
      expect(errorSignature('null value in column "phone" of relation "contacts" violates not-null constraint')).toBe(
        'null value in column "phone" of relation "contacts" violates not-null constraint'
      );
      expect(errorSignature('Unknown column `email` in field list')).toBe('Unknown column `email` in field list');
    });

    it('keeps error codes', () => {
      expect(errorSignature('connect ECONNREFUSED 127.0.0.1:5432')).toBe('connect ECONNREFUSED <host>');
      expect(errorSignature('duplicate key value violates unique constraint "users_email_key" (SQLSTATE 23505)')).toBe(
        'duplicate key value violates unique constraint "users_email_key" (SQLSTATE 23505)'
      );
      expect(errorSignature('error code: 23505')).not.toBe(errorSignature('error code: 40001'));
      expect(errorSignature('E11000 duplicate key error')).toBe('E11000 duplicate key error');
      expect(errorSignature('ORA-00001: unique constraint violated')).toBe('ORA-00001: unique constraint violated');
      // codes that are per-record data stay masked
      expect(errorSignature('Invalid zip code 90210')).toBe('Invalid zip code <n>');
    });

    it('masks what changes per run: two order ids with the same timeout stay one group', () => {
      const a = errorSignature('Order 1001 timed out after 30000ms');
      const b = errorSignature('Order 1002 timed out after 30000ms');
      expect(a).toBe('Order <n> timed out after <duration>');
      expect(b).toBe(a);
      expect(errorSignature('Order 1003 timed out after 45 seconds')).toBe(a);
      expect(errorSignature('Invalid email jane@example.com at 2025-12-20T10:00:00Z')).toBe('Invalid email <email> at <time>');
      expect(errorSignature('Customer "CUS-0042" not found')).toBe('Customer "<str>" not found');
      expect(errorSignature("Customer 'Acme Corp' does not exist")).toBe("Customer '<str>' does not exist");
      // unclear quoted values are masked: a resource name is not a field name
      expect(errorSignature('The resource "users" is missing')).toBe(errorSignature('The resource "orders" is missing'));
      expect(errorSignature("The 'DocuSeal' node has issues:")).toBe("The '<str>' node has issues:");
      // apostrophes are not quotes
      expect(errorSignature("can't find 'x' in list")).toBe("can't find '<str>' in list");
    });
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

describe('signatures with the error description and code', () => {
  const NOT_FOUND = 'The resource you are requesting could not be found';
  const sig = (description?: string | null, code?: string | null, message = NOT_FOUND) => errorSignature(message, description, code);

  it('keeps the same short message with different causes apart, and the same cause together', () => {
    const deprecated = sig('The model `gpt-5-mini` has been deprecated');
    const missing = sig('No workflow with id 4321 exists');
    expect(new Set([deprecated, missing, sig(null)]).size).toBe(3);
    // run-specific values in the description are masked by the same rules
    expect(sig('The model `gpt-4o` has been deprecated')).toBe(deprecated);
    expect(missing).toBe(`${NOT_FOUND} — No workflow with id <n> exists`);
    expect(sig('No workflow with id 9 exists')).toBe(missing);
    // only the first line, and nothing added when it repeats the message
    expect(sig('The model `x` has been deprecated\nat line 4 of 9')).toBe(deprecated);
    expect(sig(NOT_FOUND)).toBe(NOT_FOUND);
    expect(sig('')).toBe(NOT_FOUND);
  });

  it('adds the error code, kept or masked like a code in a message', () => {
    expect(sig(null, '404')).toBe(`${NOT_FOUND} (code 404)`);
    expect(sig(null, '500')).not.toBe(sig(null, '404'));
    expect(sig(null, 'ECONNREFUSED', 'connect failed')).toBe('connect failed (code ECONNREFUSED)');
    expect(sig(null, '23505', 'duplicate key value violates unique constraint')).toBe('duplicate key value violates unique constraint (code 23505)');
    // a value that changes every run is masked, so runs still group
    expect(sig(null, '8f3a9b2c1d4e5f60a7b8c9d0')).toBe(sig(null, 'aa3a9b2c1d4e5f60a7b8c9ff'));
    // not repeated when the message already names it
    expect(sig(null, '503', 'Request failed with status code 503')).toBe('Request failed with status code 503');
    expect(sig(null, 'ECONNREFUSED', 'connect ECONNREFUSED <host>')).toBe('connect ECONNREFUSED <host>');
    // message, description and code together
    expect(sig('The model `gpt-5-mini` has been deprecated', '404')).toBe(`${NOT_FOUND} — The model \`<str>\` has been deprecated (code 404)`);
  });

  it('reads the code from n8n errors and from workflow payloads', () => {
    expect(errorCodeOf({ httpCode: '404', message: 'x' })).toBe('404');
    expect(errorCodeOf({ code: 'ECONNREFUSED' })).toBe('ECONNREFUSED');
    expect(errorCodeOf({ cause: { code: 'ETIMEDOUT' } })).toBe('ETIMEDOUT');
    expect(errorCodeOf({ code: 'not a code at all' })).toBeNull();
    expect(errorCodeOf({ message: 'no code' })).toBeNull();
    const fromTrigger = normalizeErrorPayload({ execution: { id: '1', error: { message: NOT_FOUND, httpCode: '404' } }, workflow: { id: 'w' } });
    expect(fromTrigger).toMatchObject({ error_code: '404', error_signature: `${NOT_FOUND} (code 404)` });
    const sent = normalizeRunPayload({ workflow_id: 'w', execution_id: '2', status: 'error', error_message: 'Payment failed', error_code: 'card_declined' }, { highTokenThreshold: 1 });
    expect(sent).toMatchObject({ error_code: 'card_declined', error_signature: 'Payment failed (code card_declined)' });
    expect(normalizeRunPayload({ workflow_id: 'w', execution_id: '3', error_message: 'x', error_code: 'has spaces' }, { highTokenThreshold: 1 }).error_code).toBeNull();
  });
});
