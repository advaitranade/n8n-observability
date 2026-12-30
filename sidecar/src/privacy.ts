import { REDACTED, maskString } from './webhook.js';

/**
 * Masks personal data and secrets in a prompt or answer before it is saved: emails, phone numbers, card
 * numbers, credentials (API keys, tokens, JWTs, passwords written as "password: ..."), and the values of any
 * extra field names listed in MASK_FIELDS ("customer_name: Jane" -> "customer_name: [REDACTED]").
 * Masking is one way: the original text is never stored.
 */

export const MASKS = { email: '[email]', phone: '[phone]', card: '[card]', secret: REDACTED } as const;

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

// 13-19 digits, optionally grouped by spaces or dashes; kept only when the Luhn check passes, so order numbers
// and other long numbers are left alone.
const CARD = /(?<![\w.-])\d(?:[ -]?\d){12,18}(?![\w.-]?\d)/g;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) {
        d -= 9;
      }
    }
    sum += d;
  }
  return sum % 10 === 0;
}

// Phone-shaped runs of digits: a leading +, parentheses or at least two separators ("+44 20 7946 0958",
// "(555) 123-4567", "555-123-4567"), or any 7-15 digits right after a word such as "phone" or "call".
const PHONE = /(?<![\w.+/-])(\+?\(?\d[\d\s().-]{5,}\d)(?![\w.-]?\d)/g;
const PHONE_WORD = /(?:phone|tel(?:ephone)?|mobile|cell|whats\s?app|call|sms|fax|contact|number)\s*(?:no\.?|number|#)?\s*[:=]?\s*["']?$/i;
const DATE_OR_TIME = /^\d{4}[-./]\d{1,2}[-./]\d{1,2}$|^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}$|^\d{1,2}:\d{2}/;

function maskPhones(text: string): string {
  return text.replace(PHONE, (match: string, _g: string, offset: number) => {
    const m = match.replace(/[\s.-]+$/, '');
    const digits = m.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15 || DATE_OR_TIME.test(m) || /^\d+\.\d+$/.test(m)) {
      return match;
    }
    const groups = m.split(/[\s().-]+/).filter(Boolean).length;
    const shaped = m.startsWith('+') || /\(\d+\)/.test(m) || groups >= 3;
    const named = PHONE_WORD.test(text.slice(Math.max(0, offset - 30), offset));
    return shaped || named ? MASKS.phone + match.slice(m.length) : match;
  });
}

/** Field names whose values are always masked: passwords, secrets, keys, tokens, card data. */
const BUILT_IN_FIELDS =
  '[\\w-]*(?:passw(?:or)?d|passphrase|secret|api[-_]?key|apikey|access[-_]?key|private[-_]?key|credentials?|card[-_]?number|cvv|cvc)[\\w-]*' +
  '|(?:access|refresh|auth|api|bearer|id|session|csrf|xsrf|reset|verification)?[-_]?token|pwd|pin|otp|ssn';

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Parses MASK_FIELDS: comma or newline separated field names, matched without regard to case. */
export function parseMaskFields(value: string | undefined): string[] {
  return [
    ...new Set(
      (value ?? '')
        .split(/[,\n]/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => /^[\w.$-]{1,100}$/.test(s))
    ),
  ];
}

const fieldPatterns = new Map<string, RegExp>();
/**
 * `name: value`, `"name": "value"` and `name=value`, for the built-in names and the extra ones. An unquoted value
 * runs to the next comma, semicolon, bracket or line end, so "customer_name: Jane Doe" is masked whole.
 */
function fieldPattern(extra: string[]): RegExp {
  const key = extra.join(',');
  let re = fieldPatterns.get(key);
  if (!re) {
    const names = [BUILT_IN_FIELDS, ...extra.map(escapeRe)].join('|');
    re = new RegExp(`(["']?)(?<![\\w-])(${names})(?![\\w-])\\1(\\s*[:=]\\s*)("(?:[^"\\\\\\n]|\\\\.)*"|'[^'\\n]*'|[^\\s,;}&\\])"']+(?:[ \\t]+[^\\s,;}&\\])"']+)*)`, 'gi');
    fieldPatterns.set(key, re);
  }
  return re;
}

export function maskText(text: string | null | undefined, extraFields: string[] = []): string | null {
  if (text === null || text === undefined) {
    return null;
  }
  let out = maskString(text);
  out = out.replace(fieldPattern(extraFields), (_m, q: string, name: string, sep: string, value: string) => {
    const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : '';
    return `${q}${name}${q}${sep}${quote}${MASKS.secret}${quote}`;
  });
  out = out.replace(EMAIL, MASKS.email);
  out = out.replace(CARD, (m) => {
    const digits = m.replace(/\D/g, '');
    return digits.length >= 13 && luhn(digits) ? MASKS.card : m;
  });
  return maskPhones(out);
}
