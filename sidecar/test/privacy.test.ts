import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { postgresDriver, sqliteDriver } from '../src/db/index.js';
import { SqlStore, type Driver } from '../src/db/store.js';
import { normalizeRunPayload } from '../src/normalize.js';
import { maskText, parseMaskFields } from '../src/privacy.js';
import { REDACTED, extractWebhookPayload, redact } from '../src/webhook.js';

describe('masking prompts and answers', () => {
  it('masks emails, phone numbers and card numbers', () => {
    expect(maskText('Reply to jane.doe+orders@example.co.uk today')).toBe('Reply to [email] today');
    expect(maskText('Call +44 20 7946 0958 or (555) 123-4567 or 555-123-4567.')).toBe('Call [phone] or [phone] or [phone].');
    expect(maskText('phone: 5551234567')).toBe('phone: [phone]');
    expect(maskText('Card 4111 1111 1111 1111 exp 12/29')).toBe('Card [card] exp 12/29');
    expect(maskText('card=4242-4242-4242-4242')).toBe('card=[card]');
    expect(maskText('pay with 5555555555554444')).toBe('pay with [card]');
  });

  it('masks secrets and the values of sensitive fields', () => {
    expect(maskText('Use key sk-proj-abcdefghijklmnopqrstuvwx to call')).toBe(`Use key ${REDACTED} to call`);
    expect(maskText('Authorization: Bearer abc.def.ghijklmnop')).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(maskText('{"user":"bob","password":"hunter2","api_key":"k-123"}')).toBe(`{"user":"bob","password":"${REDACTED}","api_key":"${REDACTED}"}`);
    expect(maskText('password: hunter2, then pin=1234')).toBe(`password: ${REDACTED}, then pin=${REDACTED}`);
    expect(maskText("access_token='xyz'")).toBe(`access_token='${REDACTED}'`);
  });

  it('leaves dates, times, amounts, ids and token counts alone', () => {
    const text = 'Order 1234567 on 2026-12-30 at 12:00:50 cost $1,299.00; 1700000000000 ms; max_tokens: 500, prompt_tokens=25; v1.2.3';
    expect(maskText(text)).toBe(text);
    expect(maskText('Invoice 4111111111111112 is overdue')).toBe('Invoice 4111111111111112 is overdue'); // fails the card check
    expect(maskText('Tracking 1Z999AA10123456784')).toBe('Tracking 1Z999AA10123456784');
    expect(maskText('The token count was 32 tokens')).toBe('The token count was 32 tokens');
  });

  it('masks extra field names listed in MASK_FIELDS', () => {
    const fields = parseMaskFields(' customer_name, Address ,date_of_birth,\nbad name, ');
    expect(fields).toEqual(['customer_name', 'address', 'date_of_birth']);
    expect(maskText('customer_name: Jane, address = "1 Main St", date_of_birth: 1990-01-01, city: Leeds', fields)).toBe(
      `customer_name: ${REDACTED}, address = "${REDACTED}", date_of_birth: ${REDACTED}, city: Leeds`
    );
    expect(maskText('{"Customer_Name":"Jane"}', fields)).toBe(`{"Customer_Name":"${REDACTED}"}`);
    // the name has to match whole
    expect(maskText('billing_address: x', fields)).toBe('billing_address: x');
    expect(loadConfig({ MASK_FIELDS: 'customer_name,address' }).maskFields).toEqual(['customer_name', 'address']);
    expect(loadConfig({}).maskFields).toEqual([]);
  });

  it('keeps null and empty text as it is', () => {
    expect(maskText(null)).toBeNull();
    expect(maskText('')).toBe('');
  });
});

describe('extra fields in captured webhook requests', () => {
  it('masks MASK_FIELDS keys in body, query and params', () => {
    expect(redact({ customer_name: 'Jane', nested: { Address: '1 Main St' }, order: 7 }, 0, ['customer_name', 'address'])).toEqual({
      customer_name: REDACTED,
      nested: { Address: REDACTED },
      order: 7,
    });
    const execution = {
      id: '9',
      startedAt: '2026-12-30T12:00:00.000Z',
      data: {
        resultData: {
          runData: {
            Webhook: [
              {
                startTime: 1,
                data: { main: [[{ json: { headers: { 'content-type': 'application/json' }, params: {}, query: { address: 'x' }, body: { customer_name: 'Jane', order_id: 'ORD-1' } } }]] },
              },
            ],
          },
        },
      },
    };
    const wf = { nodes: [{ name: 'Webhook', type: 'n8n-nodes-base.webhook' }] };
    const p = extractWebhookPayload(execution, wf, { maxBodyBytes: 10_000, maskFields: ['customer_name', 'address'] })!;
    expect(p.body).toEqual({ customer_name: REDACTED, order_id: 'ORD-1' });
    expect(p.query).toEqual({ address: REDACTED });
    expect(extractWebhookPayload(execution, wf, { maxBodyBytes: 10_000 })!.body).toEqual({ customer_name: 'Jane', order_id: 'ORD-1' });
  });
});

const PG_URL = process.env.TEST_DATABASE_URL;
const drivers: Array<{ name: string; make: () => Driver; enabled: boolean }> = [
  { name: 'sqlite', make: () => sqliteDriver(':memory:'), enabled: true },
  { name: 'postgres', make: () => postgresDriver(PG_URL!), enabled: Boolean(PG_URL) },
];

for (const d of drivers) {
  describe.skipIf(!d.enabled)(`reviews are saved masked on ${d.name}`, () => {
    let store: SqlStore;
    let driver: Driver;
    beforeAll(async () => {
      driver = d.make();
      for (const t of ['executions', 'reviews']) {
        await driver.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      store = new SqlStore(driver, { maskFields: ['customer_name'] });
      await store.init();
    });
    afterAll(async () => store?.close());

    it('never stores the original prompt, answer, correction or note', async () => {
      await store.upsert(normalizeRunPayload({ workflow_id: 'w', execution_id: 'm1' }, { highTokenThreshold: 1 }));
      const saved = await store.saveReview({
        execution_id: 'm1',
        node_name: 'AI Agent',
        run_index: 0,
        verdict: 'bad',
        prompt: 'Customer jane@example.com (customer_name: Jane Doe) called from +1 415 555 0100',
        answer: 'Charged card 4111 1111 1111 1111.',
        corrected_answer: 'Email jane@example.com instead',
        note: 'token sk-live-abcdefghijklmnopqrstu leaked',
        model: 'gpt-4o-mini',
      });
      expect(saved).toMatchObject({
        prompt: `Customer [email] (customer_name: ${REDACTED}) called from [phone]`,
        answer: 'Charged card [card].',
        corrected_answer: 'Email [email] instead',
        note: `token ${REDACTED} leaked`,
      });
      const raw = JSON.stringify(await driver.query('SELECT * FROM reviews'));
      for (const original of ['jane@example.com', 'Jane Doe', '555 0100', '4111 1111', 'sk-live']) {
        expect(raw).not.toContain(original);
      }
    });
  });
}
