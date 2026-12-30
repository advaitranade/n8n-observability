import { findCorrelationId } from './correlation.js';
import type { WebhookPayload } from './types.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export const REDACTED = '[REDACTED]';

/** Node types whose output is an HTTP request ({headers, params, query, body}). */
const WEBHOOK_NODE_TYPES = new Set(['n8n-nodes-base.webhook']);

/** Headers that carry credentials: removed entirely. */
export const AUTH_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-n8n-api-key',
  'x-auth-token',
  'x-access-token',
  'x-refresh-token',
  'x-ingest-token',
  'x-read-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-amz-security-token',
]);
export const AUTH_HEADER_PATTERN = /^x-[\w-]*(auth|token|api-?key|secret|password)/i;

/** Keys (in query, params, body and remaining headers) whose values are masked. */
export const SENSITIVE_KEY =
  /passw|passphrase|^pwd$|secret|token|api[-_]?key|apikey|access[-_]?key|private[-_]?key|credential|cookie|session[-_]?id|signature|^otp$|cvv|cvc|card[-_]?number|^pin$|^auth$|authorization|authentication/i;

/** Credential-looking values, masked wherever they appear in a string. */
const SENSITIVE_VALUES: [RegExp, string][] = [
  [/\b(Bearer|Basic|Token|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, REDACTED], // JWT
  [/\b(sk|pk|rk)[-_](live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}\b/g, REDACTED], // common API key prefixes (sk-, pk-, rk-)
  [/\b(ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, REDACTED], // Slack
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED], // AWS access key id
  [/([?&](?:token|access_token|api_key|apikey|key|secret|password|signature|sig)=)[^&#\s]+/gi, `$1${REDACTED}`],
];

export function maskString(s: string): string {
  let out = s;
  for (const [re, rep] of SENSITIVE_VALUES) {
    out = out.replace(re, rep);
  }
  return out;
}

/**
 * Deep copy with sensitive keys masked and credential-looking strings redacted. maskFields: extra field names
 * (lower case, as from MASK_FIELDS) whose values are masked too.
 */
export function redact(value: unknown, depth = 0, maskFields: readonly string[] = []): unknown {
  if (depth > 32) {
    return '[depth limit]';
  }
  if (typeof value === 'string') {
    return maskString(value);
  }
  if (Array.isArray(value)) {
    return value.map((v) => redact(v, depth + 1, maskFields));
  }
  if (isObj(value)) {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) {
      const masked = SENSITIVE_KEY.test(k) || maskFields.includes(k.toLowerCase());
      out[k] = masked && v !== null && v !== '' ? REDACTED : redact(v, depth + 1, maskFields);
    }
    return out;
  }
  return value;
}

/** Drops auth headers, then masks the rest like any other object. */
export function redactHeaders(headers: unknown, maskFields: readonly string[] = []): unknown {
  if (!isObj(headers)) {
    return headers ?? null;
  }
  const kept: Obj = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (AUTH_HEADERS.has(lk) || AUTH_HEADER_PATTERN.test(lk)) {
      continue;
    }
    kept[k] = v;
  }
  return redact(kept, 0, maskFields);
}

interface Candidate {
  name: string;
  type: string | null;
  json: Obj;
  binary: unknown;
  outputIndex: number;
  startTime: number;
  parameters: Obj;
}

function looksLikeHttpRequest(json: Obj): boolean {
  return isObj(json.headers) && ('body' in json || 'query' in json || 'params' in json);
}

function methodFor(c: Candidate): string | null {
  const p = c.parameters;
  if (p.multipleMethods === true && Array.isArray(p.httpMethod)) {
    // with several methods the webhook node has one output per method, in configuration order
    const m = p.httpMethod[c.outputIndex];
    return typeof m === 'string' ? m.toUpperCase() : null;
  }
  if (typeof p.httpMethod === 'string') {
    return p.httpMethod.toUpperCase();
  }
  return c.type && WEBHOOK_NODE_TYPES.has(c.type) ? 'GET' : null; // n8n's default for the Webhook node
}

function binaryMeta(binary: unknown): unknown {
  if (!isObj(binary)) {
    return null;
  }
  const out: Obj = {};
  for (const [k, v] of Object.entries(binary)) {
    if (isObj(v)) {
      out[k] = { fileName: v.fileName ?? null, mimeType: v.mimeType ?? null, fileSize: v.fileSize ?? null, fileExtension: v.fileExtension ?? null };
    }
  }
  return Object.keys(out).length ? out : null;
}

export interface ExtractOptions {
  /** Max size of the stored body JSON; larger bodies keep only a preview. */
  maxBodyBytes: number;
  /** Parsed CORRELATION_ID_PATHS; the id is read from the raw request (secret fields are never used). */
  correlationPaths?: string[][];
  /** Extra field names (MASK_FIELDS) whose values are masked. */
  maskFields?: string[];
  now?: number;
}

/**
 * Finds the webhook request that started an execution (the first webhook node to run) in an n8n
 * execution fetched with includeData=true, and returns it redacted. Returns null when the execution
 * was not started by a webhook. `workflow` (best effort) supplies node types and the HTTP method.
 */
export function extractWebhookPayload(execution: unknown, workflow: unknown, opts: ExtractOptions): WebhookPayload | null {
  if (!isObj(execution) || execution.id === undefined || execution.id === null) {
    return null;
  }
  const data = isObj(execution.data) ? execution.data : {};
  const resultData = isObj(data.resultData) ? data.resultData : {};
  const runData = isObj(resultData.runData) ? resultData.runData : {};
  const wfSource = isObj(workflow) ? workflow : isObj(execution.workflowData) ? execution.workflowData : {};
  const nodes = new Map<string, Obj>();
  for (const n of Array.isArray(wfSource.nodes) ? wfSource.nodes : []) {
    if (isObj(n) && typeof n.name === 'string') {
      nodes.set(n.name, n);
    }
  }

  const candidates: Candidate[] = [];
  for (const [name, runs] of Object.entries(runData)) {
    const run = Array.isArray(runs) && isObj(runs[0]) ? runs[0] : null;
    const main = run && isObj(run.data) && Array.isArray(run.data.main) ? run.data.main : [];
    const node = nodes.get(name);
    const type = node && typeof node.type === 'string' ? node.type : null;
    if (type !== null && !WEBHOOK_NODE_TYPES.has(type)) {
      continue; // known type that is not a webhook (e.g. an HTTP Request node's response)
    }
    main.forEach((output: unknown, outputIndex: number) => {
      const item = Array.isArray(output) && isObj(output[0]) ? output[0] : null;
      // A known Webhook node's output is the request even when it is pinned test data without headers;
      // for nodes of unknown type require the request shape.
      if (item && isObj(item.json) && (type !== null || looksLikeHttpRequest(item.json))) {
        candidates.push({
          name,
          type,
          json: item.json,
          binary: item.binary,
          outputIndex,
          startTime: typeof run!.startTime === 'number' ? run!.startTime : Number.MAX_SAFE_INTEGER,
          parameters: node && isObj(node.parameters) ? node.parameters : {},
        });
      }
    });
  }
  if (!candidates.length) {
    return null;
  }
  // Prefer nodes known to be webhook triggers, then the earliest to run.
  candidates.sort((a, b) => Number(b.type !== null) - Number(a.type !== null) || a.startTime - b.startTime);
  const c = candidates[0]!;

  // A real request has {headers, params, query, body}; pinned test data may be any object, kept whole as the body.
  const isRequest = looksLikeHttpRequest(c.json);
  const correlation_id = findCorrelationId(
    isRequest ? { headers: c.json.headers, query: c.json.query, params: c.json.params, body: c.json.body } : { body: c.json },
    opts.correlationPaths ?? []
  );
  const fields = opts.maskFields ?? [];
  let body = redact(isRequest ? (c.json.body ?? null) : c.json, 0, fields);
  let truncated = false;
  const bodyJson = JSON.stringify(body) ?? 'null';
  if (Buffer.byteLength(bodyJson) > opts.maxBodyBytes) {
    body = { _truncated: true, _original_bytes: Buffer.byteLength(bodyJson), preview: bodyJson.slice(0, 2048) };
    truncated = true;
  }

  const started = Date.parse(String(execution.startedAt ?? ''));
  const now = opts.now ?? Date.now();
  return {
    execution_id: String(execution.id),
    workflow_id: typeof execution.workflowId === 'string' ? execution.workflowId : null,
    node_name: c.name,
    node_type: c.type,
    method: methodFor(c),
    webhook_url: typeof c.json.webhookUrl === 'string' ? maskString(c.json.webhookUrl) : null,
    headers: isRequest ? redactHeaders(c.json.headers, fields) : null,
    query: isRequest ? redact(c.json.query ?? null, 0, fields) : null,
    params: isRequest ? redact(c.json.params ?? null, 0, fields) : null,
    body,
    binary: binaryMeta(c.binary),
    truncated,
    correlation_id,
    ts: Number.isFinite(started) ? started : now,
    captured_at: now,
  };
}
