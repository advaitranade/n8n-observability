import { AUTH_HEADER_PATTERN, AUTH_HEADERS, REDACTED, SENSITIVE_KEY, maskString } from './webhook.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Where a run's correlation id came from. A source only replaces an id from a lower-ranked one. */
export type CorrelationSource = 'ingest' | 'retry' | 'webhook';
export const CORRELATION_RANK: Record<CorrelationSource, number> = { webhook: 1, retry: 2, ingest: 3 };

/** Business ids first: a per-delivery header id would split one order retried 20 times into 20 items. */
export const DEFAULT_CORRELATION_ID_PATHS = 'body.order_id,body.order.id,body.correlation_id,headers.x-correlation-id,body.id';
export const MAX_CORRELATION_ID_LENGTH = 200;

const ROOTS = new Set(['headers', 'query', 'params', 'body']);

/**
 * Parses CORRELATION_ID_PATHS ("body.order_id, headers.x-correlation-id"). Each path starts with
 * headers, query, params or body, and is followed by keys (or array indexes) separated by dots.
 * Paths with another root are ignored.
 */
export function parseCorrelationPaths(value: string | undefined): string[][] {
  return (value ?? '')
    .split(',')
    .map((p) => p.trim().split('.').map((k) => k.trim()))
    .filter((parts) => parts.length >= 2 && ROOTS.has(parts[0]!.toLowerCase()) && parts.every(Boolean))
    .map(([root, ...rest]) => [root!.toLowerCase(), ...rest]);
}

/** The request as seen by a webhook node, raw or redacted. */
export interface RequestParts {
  headers?: unknown;
  query?: unknown;
  params?: unknown;
  body?: unknown;
}

function isSecretKey(root: string, key: string): boolean {
  if (SENSITIVE_KEY.test(key)) {
    return true;
  }
  const lk = key.toLowerCase();
  return root === 'headers' && (AUTH_HEADERS.has(lk) || AUTH_HEADER_PATTERN.test(lk));
}

function child(value: unknown, key: string, caseInsensitive: boolean): unknown {
  if (Array.isArray(value)) {
    return /^\d+$/.test(key) ? value[Number(key)] : undefined;
  }
  if (!isObj(value)) {
    return undefined;
  }
  if (key in value) {
    return value[key];
  }
  if (caseInsensitive) {
    const lk = key.toLowerCase();
    const found = Object.keys(value).find((k) => k.toLowerCase() === lk);
    return found === undefined ? undefined : value[found];
  }
  return undefined;
}

/** A usable id: a non-empty string or a finite number, not masked and not credential-looking. */
function asId(value: unknown): string | null {
  let s: string;
  if (typeof value === 'number' && Number.isFinite(value)) {
    s = String(value);
  } else if (typeof value === 'string') {
    s = value.trim();
  } else {
    return null;
  }
  if (!s || s.length > MAX_CORRELATION_ID_LENGTH || s.includes(REDACTED) || maskString(s) !== s) {
    return null;
  }
  return s;
}

/**
 * The correlation id of a webhook request: the value at the first configured path that holds a usable id.
 * Never reads a secret field (a key that redaction masks, or an auth header) and never returns a value that
 * looks like a credential, so the result is the same before and after the request is redacted.
 */
export function findCorrelationId(request: RequestParts, paths: string[][]): string | null {
  for (const [root, ...keys] of paths) {
    let value: unknown = request[root as keyof RequestParts];
    for (const key of keys) {
      if (isSecretKey(root!, key)) {
        value = undefined;
        break;
      }
      // header names are case-insensitive
      value = child(value, key, root === 'headers');
      if (value === undefined || value === null) {
        break;
      }
    }
    if (Array.isArray(value) && root === 'headers') {
      value = value[0]; // repeated header
    }
    const id = asId(value);
    if (id !== null) {
      return id;
    }
  }
  return null;
}
