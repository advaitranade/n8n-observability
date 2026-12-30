import { STATUSES, type ExecutionStatus, type TelemetryEvent } from './types.js';

export class ValidationError extends Error {
  statusCode = 400;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function str(v: unknown, max = 2000): string | null {
  if (v === undefined || v === null) {
    return null;
  }
  const s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null;
  if (s === null) {
    return null;
  }
  const t = s.trim();
  return t === '' ? null : t.slice(0, max);
}

/** true/false sent as a boolean, "true"/"false", 1/0 or "yes"/"no"; null otherwise. */
function bool(v: unknown): boolean | null {
  if (typeof v === 'boolean') {
    return v;
  }
  if (typeof v === 'number') {
    return v === 1 ? true : v === 0 ? false : null;
  }
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase();
    return ['true', '1', 'yes'].includes(t) ? true : ['false', '0', 'no'].includes(t) ? false : null;
  }
  return null;
}

/** An error code sent by a workflow: up to 64 characters, no spaces. */
function codeValue(v: unknown): string | null {
  const s = str(v, 64);
  return s && /^[\w.:-]+$/.test(s) ? s : null;
}

function num(v: unknown): number | null {
  if (v === undefined || v === null || v === '') {
    return null;
  }
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < 0) {
    return null;
  }
  return Math.round(n);
}

/** Parses epoch seconds, epoch ms or ISO strings into epoch ms. */
export function parseTime(v: unknown): number | null {
  if (v === undefined || v === null || v === '') {
    return null;
  }
  if (typeof v === 'number' || (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()))) {
    const n = Number(v);
    if (!Number.isFinite(n)) {
      return null;
    }
    // Heuristic: values below 1e11 are seconds (1e11 s is the year 5138).
    return Math.round(n < 1e11 ? n * 1000 : n);
  }
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

const STATUS_ALIASES: Record<string, ExecutionStatus> = {
  ok: 'success',
  succeeded: 'success',
  successful: 'success',
  completed: 'success',
  done: 'success',
  failed: 'error',
  failure: 'error',
  fail: 'error',
  errored: 'error',
  cancelled: 'canceled',
  new: 'running',
};

export function normalizeStatus(v: unknown, fallback: ExecutionStatus = 'unknown'): ExecutionStatus {
  const s = str(v)?.toLowerCase();
  if (!s) {
    return fallback;
  }
  if ((STATUSES as readonly string[]).includes(s)) {
    return s as ExecutionStatus;
  }
  return STATUS_ALIASES[s] ?? 'unknown';
}

export function normalizeTag(v: unknown): string | null {
  const s = str(v, 64);
  if (!s) {
    return null;
  }
  return s
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, '_')
    .replace(/^_+|_+$/g, '') || null;
}

// ---------------------------------------------------------------- error signatures
//
// A signature is the first line of an error message with the values that change from run to run masked,
// so failures with the same cause group together while different causes stay apart. The rules below run in
// order; each match is either masked (replaced by a placeholder), kept (left as written), or skipped (left
// for the later rules). When it is unclear whether a value names a cause or a run, it is masked.

/** Bumped whenever the rules change; stored signatures are recalculated on startup (see SqlStore.init). */
export const SIGNATURE_VERSION = 3;

type TokenKind = 'url' | 'email' | 'uuid' | 'time' | 'host' | 'hex' | 'duration' | 'str' | 'status' | 'code' | 'id' | 'n';
type Decision = 'mask' | 'keep' | 'skip';

interface SignatureRule {
  kind: TokenKind;
  re: RegExp;
  /** Placeholder for a masked value. */
  mask: (match: string) => string;
  /** Default: always mask. */
  decide?: (value: string, before: string, after: string) => Decision;
}

/** Words before a number that make it a record identifier ("order 1234", "item #42", "id: 99"). */
const ID_KEYWORD =
  /(?:^|[^\w])(?:ids?|#|no\.?|nr\.?|number|ref(?:erence)?|key|order|item|record|row|user|customer|client|contact|lead|deal|account|invoice|ticket|issue|case|job|task|product|sku|subscription|payment|transaction|txn|shipment|document|doc|file|message|msg|post|entity|object|member|employee|patient|booking|reservation|execution|event)\s*(?:id)?\s*[:#=]?\s*#?$/i;

/** Text right before an HTTP status code: "status 503", "status code 401", "HTTP/1.1 404", "returned 500". */
const STATUS_BEFORE =
  /(?:^|[^\w])(?:status(?:[\s_-]*code)?|http(?:\/\d(?:\.\d)?)?|returned|responded(?:\s+with)?|response(?:[\s_-]*code)?|received|got|error|failed\s+with)\s*[:=]?\s*$/i;
/** Reason phrase right after an HTTP status code ("404 Not Found"). Case-sensitive, so "item 42 not found" does not count. */
const HTTP_REASON_AFTER =
  /^\s*[-:]?\s*(?:Not Found|Bad Request|Unauthori[sz]ed|Forbidden|Internal Server Error|Service Unavailable|Bad Gateway|Gateway Time-?out|Too Many Requests|Conflict|Unprocessable (?:Entity|Content)|Method Not Allowed|Payload Too Large|Request Timeout|Not Acceptable|Precondition Failed|Gone|NOT FOUND|BAD REQUEST|UNAUTHORI[SZ]ED|FORBIDDEN|INTERNAL SERVER ERROR|SERVICE UNAVAILABLE|BAD GATEWAY|TOO MANY REQUESTS)\b/;

/** Text right before an error code: "code 23505", "SQLSTATE 23505", "errno: 1213", "error code 1062". */
const CODE_BEFORE = /(?:^|[^\w])(?:error[\s_-]*code|errorcode|err(?:or)?[\s_-]*no|errno|code|sql[\s_-]*state|reason[\s_-]*code|exit[\s_-]*code|sub[\s_-]*code)\s*[:=#]?\s*["'(]?$/i;
/** ...except codes that are per-record data: zip codes, promo codes, verification codes. */
const DATA_CODE_BEFORE =
  /(?:zip|postal|post|promo|coupon|discount|voucher|gift|country|area|phone|auth(?:orization)?|verification|otp|access|confirmation|invite|invitation|referral|tracking|product|item|sku|order)[\s_-]*code\s*[:=#]?\s*["'(]?$/i;
/** Error codes recognisable on their own: Mongo E11000, Oracle ORA-00001, ERR_HTTP2_... style constants. */
const KNOWN_CODE = /^(?:E\d{4,5}|ORA-\d{5}|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/;

/** Text before a quoted value that makes it a field, property or column name ("field 'email'", "reading 'name'"). */
const FIELD_BEFORE =
  /(?:^|[^\w])(?:fields?|propert(?:y|ies)|props?|columns?|cols?|attributes?|attrs?|parameters?|params?|arguments?|args?|keys?|headers?|variables?|vars?|options?|settings?|reading|path|constraint|index|table|relation)\s*[:=]?\s*$/i;
/** Text after a quoted value that makes it a field name ('"email" is required', "'phone' must be a string"). */
const FIELD_AFTER =
  /^\s*(?:is\s+(?:required|a\s+required\b|not\s+allowed|not\s+a\s+valid|invalid)|must\s+(?:be|not|have|contain|match)\b|should\s+(?:be|not|have)\b|cannot\s+be\s+(?:empty|blank|null)|can't\s+be\s+(?:empty|blank|null)|(?:field|property|column|attribute|parameter)\b)/i;
/** A field-like name: email, user_id, address.line1, items[0]. */
const FIELD_NAME = /^[A-Za-z_$][\w$.\-[\]]{0,63}$/;
/** A display name with spaces, accepted only after a field keyword: n8n's 'Parameter "Template Name or ID"'. */
const SPACED_FIELD_NAME = /^[A-Za-z][\w .-]{0,63}$/;
/** Quoted values shaped like record ids are masked even after a field keyword: CUS-0042, A-77, user_8f3a. */
const ID_SHAPED = /^[A-Za-z]{0,6}[-_]?\d{2,}$|^[a-z]+_[0-9a-f]*\d[0-9a-f]*$/i;

const SENTINEL = /<([\uE000-\uF8FF])>/g;
const onlySentinels = (s: string) => s.trim() !== '' && s.replace(SENTINEL, '').trim() === '';

function decideQuoted(match: string, before: string, after: string): Decision {
  const inner = match.slice(1, -1);
  if (onlySentinels(inner)) {
    return 'keep'; // a quoted URL, email or uuid: keep the quotes, the inner value is already masked
  }
  if (/[\uE000-\uF8FF]/.test(inner) || ID_SHAPED.test(inner) || !/[A-Za-z]/.test(inner)) {
    return 'mask';
  }
  if (FIELD_BEFORE.test(before) && (FIELD_NAME.test(inner) || SPACED_FIELD_NAME.test(inner))) {
    return 'keep';
  }
  if (FIELD_AFTER.test(after) && FIELD_NAME.test(inner) && !/\d/.test(inner)) {
    return 'keep';
  }
  return 'mask';
}

const quoted = (q: string) => (m: string) => `${m[0] ?? q}<str>${m[m.length - 1] ?? q}`;

/** The ordered rules. Earlier rules win: a value masked or kept by one rule is not seen by the next ones. */
const SIGNATURE_RULES: SignatureRule[] = [
  // 1-6: values that are always per-run or per-environment
  { kind: 'url', re: /https?:\/\/[^\s"'`<>]+/gi, mask: () => '<url>' },
  { kind: 'email', re: /[\w.+-]+@[\w-]+\.[\w.-]+/g, mask: () => '<email>' },
  { kind: 'uuid', re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, mask: () => '<uuid>' },
  { kind: 'time', re: /\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?\b/gi, mask: () => '<time>' },
  { kind: 'host', re: /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, mask: () => '<host>' },
  { kind: 'hex', re: /\b0x[0-9a-f]+\b|\b[0-9a-f]{16,}\b/gi, mask: () => '<hex>' },
  // 7: durations ("30000ms", "30 seconds", "1.5s")
  {
    kind: 'duration',
    re: /(?<![\w.-])\d+(?:\.\d+)?\s?(?:ms|msecs?|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)(?![\w>])/gi,
    mask: () => '<duration>',
  },
  // 8: quoted values: field, property and column names are kept, everything else is masked
  { kind: 'str', re: /(?<![\w\\])"[^"\n]*"/g, mask: quoted('"'), decide: decideQuoted },
  { kind: 'str', re: /(?<![A-Za-z0-9\\])'[^'\n]*'(?![A-Za-z])/g, mask: quoted("'"), decide: decideQuoted },
  { kind: 'str', re: /`[^`\n]*`/g, mask: quoted('`'), decide: decideQuoted },
  // 9: HTTP status codes are kept when the text around them says so; other numbers fall through
  {
    kind: 'status',
    re: /(?<![\w.-])[1-5]\d\d(?![\w.-])/g,
    mask: () => '<n>',
    decide: (_v, before, after) => (!ID_KEYWORD.test(before) && (STATUS_BEFORE.test(before) || HTTP_REASON_AFTER.test(after)) ? 'keep' : 'skip'),
  },
  // 10: error codes are kept after "code"/"errno"/"SQLSTATE", or when recognisable on their own
  {
    kind: 'code',
    re: /(?<![\w<-])(?=[\w-]*\d)[A-Za-z0-9][\w-]*(?![\w>])/g,
    mask: () => '<n>',
    decide: (v, before) =>
      KNOWN_CODE.test(v) || (CODE_BEFORE.test(before) && !DATA_CODE_BEFORE.test(before) && /^[A-Z0-9_-]{2,12}$/i.test(v)) ? 'keep' : 'skip',
  },
  // 11: remaining tokens mixing letters and digits are ids (order D-412, user_8f3a, INV2024)
  { kind: 'id', re: /(?<![\w<-])(?=[\w-]*\d)(?=[\w-]*[a-z])[a-z0-9][\w-]*(?![\w>])/gi, mask: () => '<id>' },
  // 12: remaining numbers
  { kind: 'n', re: /\b\d+(?:\.\d+)?\b/g, mask: () => '<n>' },
];

interface Token {
  kind: TokenKind;
  /** The text as matched, with earlier tokens inside it still as sentinels. */
  match: string;
  /** The original text. */
  value: string;
  keep: boolean;
  before: string;
  after: string;
}

/** Runs the rules over the first line of a message; returns the text with every token as a sentinel. */
function tokenize(message: string): { text: string; tokens: Token[] } {
  let text = message.split(/\r?\n/)[0] ?? message;
  const tokens: Token[] = [];
  // Each token becomes "<c>" (the same shape as a placeholder, so later rules see the same context),
  // where c is a private-use character numbering the token.
  const restore = (s: string): string => s.replace(SENTINEL, (_m, c: string) => tokens[c.charCodeAt(0) - 0xe000]!.value);
  for (const rule of SIGNATURE_RULES) {
    const current = text;
    text = current.replace(rule.re, (match: string, ...rest: unknown[]) => {
      if (tokens.length >= 0x18ff) {
        return match;
      }
      const offset = rest.find((r) => typeof r === 'number') as number;
      const before = restore(current.slice(Math.max(0, offset - 40), offset));
      const after = restore(current.slice(offset + match.length, offset + match.length + 40));
      const decision = rule.decide ? rule.decide(match, before, after) : 'mask';
      if (decision === 'skip') {
        return match;
      }
      tokens.push({ kind: rule.kind, match, value: restore(match), keep: decision === 'keep', before, after });
      return `<${String.fromCharCode(0xe000 + tokens.length - 1)}>`;
    });
  }
  return { text, tokens };
}

/** The message (or description) part of a signature: its first line with the run-specific values masked. */
function messageSignature(message: string): string {
  const { text, tokens } = tokenize(message);
  const render = (s: string): string =>
    s.replace(SENTINEL, (_m, c: string) => {
      const t = tokens[c.charCodeAt(0) - 0xe000]!;
      return t.keep ? render(t.match) : SIGNATURE_RULES.find((r) => r.kind === t.kind)!.mask(t.match);
    });
  return render(text).replace(/\s+/g, ' ').trim();
}

/** Longest stored signature (also the longest the error_signature filter accepts). */
export const MAX_SIGNATURE_LENGTH = 300;

/**
 * Reduces an error to a stable "signature": failures with the same cause share it, while different causes stay
 * apart. "Item 42 not found" ~ "Item 7 not found", but "status code 401" ≠ "status code 503" and
 * 'field "email" is required' ≠ 'field "phone" is required'.
 *
 * n8n often reports different causes with the same short message ("The resource you are requesting could not
 * be found") and puts the cause in the description, or in an error code. Both are part of the signature, masked
 * by the same rules: "<message> — <description> (code <code>)". A code the message already names is not repeated.
 */
export function errorSignature(message: string | null | undefined, description?: string | null, code?: string | null): string | null {
  if (!message) {
    return null;
  }
  const parts = [messageSignature(message)];
  const desc = description ? messageSignature(description) : '';
  if (desc && desc !== parts[0]) {
    parts.push(desc);
  }
  let sig = parts.join(' — ');
  if (code) {
    // the code is masked like one in a message ("code 404" is kept, a per-run number is not)
    const codePart = messageSignature(`code ${code}`);
    const kept = codePart.replace(/^code /, '');
    if (!new RegExp(`(?:^|[^\\w-])${kept.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(sig)) {
      sig += ` (${codePart})`;
    }
  }
  return sig.slice(0, MAX_SIGNATURE_LENGTH) || null;
}

/**
 * The error code of an n8n error, when it has one: httpCode (NodeApiError), code (network and driver errors such
 * as ECONNREFUSED or 23505), or the code of its cause. Codes longer than 64 characters or with spaces are ignored.
 */
export function errorCodeOf(err: unknown): string | null {
  if (!isObj(err)) {
    return null;
  }
  const cause = isObj(err.cause) ? err.cause : {};
  for (const v of [err.httpCode, err.code, cause.httpCode, cause.code]) {
    if ((typeof v === 'string' || typeof v === 'number') && /^[\w.:-]{1,64}$/.test(String(v))) {
      return String(v);
    }
  }
  return null;
}

// ---------------------------------------------------------------- affected items

/** Words that make the number after them a quantity, limit, position or status code, never an identifier. */
const NOT_ID_BEFORE =
  /(?:^|[^\w])(?:status(?:\s*code)?|code|http(?:\/[\d.]+)?|returned|responded|response|error|after|timeout|timed\s+out|of|in|took|waited|wait|exceeded|limit|max(?:imum)?|min(?:imum)?|port|line|col(?:umn)?|position|pos|offset|index|attempts?|retry|retries|try|tries|length|size|page|top|first|last|version|than|over|under|least|most|only|to|every|per|vs\.?)\s*[:=]?\s*$|[<>]=?\s*$/i;
/** Units after a number: sizes, rates, counts (durations are masked as <duration> before this). */
const UNIT_AFTER =
  /^\s*(?:%|percent|b|bytes?|kb|mb|gb|kib|mib|gib|chars?|characters?|tokens?|requests?|req|calls?|attempts?|retries|times|items|records|rows|results|entries)(?![\w])/i;
/** n8n's default node names ("HTTP Request1", "Code2") look like ids but name a node, not an item. */
const NODE_NAME = /^[A-Z][a-z]+\d{1,2}$/;
/** Letter+digit tokens that are technical constants (units, versions, encodings, model names), not identifiers. */
const TECH_TOKEN =
  /^(?:\d+(?:\.\d+)?(?:kb|mb|gb|b|x|px|st|nd|rd|th)|[1-5]xx|v\d+(?:[.-]\w+)*|utf-?\d+|base\d+|sha-?\d+|md\d|https?\d?|h[1-6]|ipv[46]|oauth\d?|x\d{3}|s3|ec2|e\d+|es\d+|tls\d*|ssl\d*|gpt-[\w.-]+|o\d(?:-\w+)?|claude-[\w.-]+|gemini-[\w.-]+|llama[\w.-]*|mistral[\w.-]*|[a-z]+-?\d+(?:\.\d+)+)$/i;

/**
 * The identifiers in an error message, in order of appearance: the masked values that name a thing (order and
 * record numbers, mixed ids like D-412, uuids, hex ids, emails, id-like quoted values), but not durations,
 * sizes, limits, positions, status or error codes, field names, timestamps, hosts or URLs.
 * Returns [] when the message names nothing, so callers can show "—" instead of guessing.
 */
export function errorIdentifiers(message: string | null | undefined): string[] {
  if (!message) {
    return [];
  }
  const { text, tokens } = tokenize(message);
  const ids: string[] = [];
  for (const m of text.matchAll(SENTINEL)) {
    const t = tokens[m[1]!.charCodeAt(0) - 0xe000]!;
    if (!t.keep && isIdentifier(t)) {
      ids.push(t.kind === 'str' ? t.value.slice(1, -1).trim() : t.value);
    }
  }
  return ids;
}

function isIdentifier({ kind, value, before, after }: Token): boolean {
  switch (kind) {
    case 'uuid':
    case 'email':
    case 'hex':
      return true;
    case 'str': {
      // Masked quoted values are often names or free text: only id-like ones count.
      const inner = value.slice(1, -1).trim();
      if (!inner || inner.length > 100 || /\s/.test(inner)) {
        return false;
      }
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(inner) || /^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(inner)) {
        return true;
      }
      if (/^\d+$/.test(inner)) {
        return isIdentifier({ kind: 'n', value: inner, before, after, match: inner, keep: false });
      }
      return /\d/.test(inner) && /[a-z]/i.test(inner) && !TECH_TOKEN.test(inner) && !/^\d+(\.\d+)?\s*\w{0,3}$/.test(inner);
    }
    case 'id':
      return !TECH_TOKEN.test(value) && !NODE_NAME.test(value) && !UNIT_AFTER.test(after) && !FIELD_BEFORE.test(before);
    case 'n': {
      if (value.includes('.') || UNIT_AFTER.test(after)) {
        return false;
      }
      if (ID_KEYWORD.test(before)) {
        return true;
      }
      if (NOT_ID_BEFORE.test(before) || (/^[1-5]\d\d$/.test(value) && HTTP_REASON_AFTER.test(after))) {
        return false;
      }
      // Without a telling word before it, a number names something only when it is too long to be a count.
      return value.length >= 4 && !/^(19|20)\d\d$/.test(value);
    }
    default:
      return false; // url, time, host, duration, and kept status/error codes
  }
}

/** Key of the item an error message is about (its identifiers joined by " · "), or null when it names none. */
export function errorItem(message: string | null | undefined): string | null {
  const ids = errorIdentifiers(message);
  return ids.length ? ids.join(' · ').slice(0, 200) : null;
}

function metadataToJson(v: unknown): string | null {
  if (v === undefined || v === null || v === '') {
    return null;
  }
  let value = v;
  if (typeof v === 'string') {
    try {
      value = JSON.parse(v);
    } catch {
      value = { raw: v };
    }
  }
  const json = JSON.stringify(value);
  if (json.length > 64_000) {
    throw new ValidationError('metadata_json exceeds 64KB');
  }
  return json;
}

/**
 * Accepts the n8n Error Trigger output (either the item `{execution, workflow}` or an array of such
 * items, or the `{trigger, workflow}` variant emitted when a trigger node fails), plus optional flat
 * overrides (`workflow_id`, `execution_id`, `failed_node`, `error_message`, ...).
 */
export function normalizeErrorPayload(body: unknown, now = Date.now()): TelemetryEvent {
  const item = Array.isArray(body) ? body[0] : body;
  if (!isObj(item)) {
    throw new ValidationError('Body must be an object (or array) with Error Trigger data');
  }
  const json = isObj(item.json) ? item.json : item; // tolerate n8n item wrappers {json: {...}}
  const execution = isObj(json.execution) ? json.execution : {};
  const trigger = isObj(json.trigger) ? json.trigger : {};
  const workflow = isObj(json.workflow) ? json.workflow : {};
  const err = isObj(execution.error) ? execution.error : isObj(trigger.error) ? trigger.error : {};
  const errNode = isObj(err.node) ? err.node : {};

  const error_message =
    str(json.error_message, 4000) ??
    str(err.message, 4000) ??
    str(err.description, 4000) ??
    (Object.keys(err).length ? 'Unknown error' : null);
  const description = str(json.error_description, 4000) ?? str(err.description, 4000);
  const error_description = description && description !== error_message ? description : null;
  const error_code = codeValue(json.error_code) ?? errorCodeOf(err);

  const workflow_id = str(json.workflow_id, 128) ?? str(workflow.id, 128);
  const workflow_name = str(json.workflow_name, 512) ?? str(workflow.name, 512);
  if (!workflow_id && !workflow_name) {
    throw new ValidationError('Missing workflow.id / workflow_id');
  }

  const started_at = parseTime(json.started_at);
  const finished_at = parseTime(json.finished_at) ?? now;
  const sentTag = normalizeTag(json.outcome_tag);

  return {
    source: 'error',
    execution_id: str(json.execution_id, 128) ?? str(execution.id, 128),
    workflow_id,
    workflow_name,
    status: 'error',
    outcome_tag: sentTag ?? 'error',
    outcome_tag_source: sentTag ? 'workflow' : 'derived',
    failed_node: str(json.failed_node, 512) ?? str(execution.lastNodeExecuted, 512) ?? str(errNode.name, 512),
    error_message,
    error_description,
    error_code,
    error_stack: str(json.error_stack, 16000) ?? str(err.stack, 16000),
    error_signature: errorSignature(error_message, error_description, error_code),
    duration_ms: num(json.duration_ms) ?? (started_at ? Math.max(0, finished_at - started_at) : null),
    token_count: num(json.token_count),
    token_count_estimated: num(json.token_count) === null ? null : bool(json.token_count_estimated ?? json.tokens_estimated),
    mode: str(json.mode, 64) ?? str(execution.mode, 64) ?? str(trigger.mode, 64),
    execution_url: str(json.execution_url, 2048) ?? str(execution.url, 2048),
    retry_of: str(json.retry_of, 128) ?? str(execution.retryOf, 128),
    correlation_id: str(json.correlation_id, 200),
    metadata_json: metadataToJson(json.metadata_json ?? json.metadata),
    started_at,
    finished_at,
    ts: finished_at,
  };
}

export interface RunNormalizeOptions {
  highTokenThreshold: number;
}

/** Normalizes an end-of-workflow custom telemetry payload. */
export function normalizeRunPayload(body: unknown, opts: RunNormalizeOptions, now = Date.now()): TelemetryEvent {
  if (!isObj(body)) {
    throw new ValidationError('Body must be a JSON object');
  }
  const execution_id = str(body.execution_id, 128);
  if (!execution_id) {
    throw new ValidationError('execution_id is required');
  }
  const workflow_id = str(body.workflow_id, 128);
  const workflow_name = str(body.workflow_name, 512);
  if (!workflow_id && !workflow_name) {
    throw new ValidationError('workflow_id or workflow_name is required');
  }

  const error_message = str(body.error_message, 4000);
  const description = str(body.error_description, 4000);
  const error_description = description && description !== error_message ? description : null;
  const error_code = codeValue(body.error_code);
  const failed_node = str(body.failed_node, 512);
  const status = normalizeStatus(body.status, error_message || failed_node ? 'error' : 'success');
  const token_count = num(body.token_count);
  const started_at = parseTime(body.started_at);
  const finished_at = parseTime(body.finished_at) ?? now;

  let outcome_tag = normalizeTag(body.outcome_tag);
  const outcome_tag_source = outcome_tag ? 'workflow' : 'derived';
  if (!outcome_tag) {
    if (status === 'error') {
      outcome_tag = 'error';
    } else if (token_count !== null && token_count > opts.highTokenThreshold) {
      outcome_tag = 'high_tokens';
    } else {
      outcome_tag = 'ok';
    }
  }

  return {
    source: 'run',
    execution_id,
    workflow_id,
    workflow_name,
    status,
    outcome_tag,
    outcome_tag_source,
    failed_node,
    error_message,
    error_description,
    error_code,
    error_stack: null,
    error_signature: errorSignature(error_message, error_description, error_code),
    duration_ms: num(body.duration_ms) ?? (started_at ? Math.max(0, finished_at - started_at) : null),
    token_count,
    token_count_estimated: token_count === null ? null : bool(body.token_count_estimated ?? body.tokens_estimated),
    mode: str(body.mode, 64),
    execution_url: str(body.execution_url, 2048),
    retry_of: str(body.retry_of, 128),
    correlation_id: str(body.correlation_id, 200),
    metadata_json: metadataToJson(body.metadata_json ?? body.metadata),
    started_at,
    finished_at,
    ts: finished_at,
  };
}

/**
 * Builds an "enrich" event from n8n execution metadata (GET /api/v1/executions/:id). Returns null while
 * the execution is still running, so callers can retry later.
 */
export function normalizeN8nExecution(raw: unknown, now = Date.now()): TelemetryEvent | null {
  if (!isObj(raw) || raw.id === undefined || raw.id === null) {
    return null;
  }
  const status = normalizeStatus(raw.status, raw.finished === true ? 'success' : 'unknown');
  if (status === 'running' || status === 'waiting' || status === 'unknown') {
    return null;
  }
  const started_at = parseTime(raw.startedAt);
  const finished_at = parseTime(raw.stoppedAt);
  return {
    source: 'enrich',
    execution_id: str(raw.id, 128),
    workflow_id: str(raw.workflowId, 128),
    workflow_name: null,
    status,
    outcome_tag: status === 'error' || status === 'crashed' ? 'error' : null,
    outcome_tag_source: status === 'error' || status === 'crashed' ? 'derived' : null,
    failed_node: null,
    error_message: null,
    error_description: null,
    error_code: null,
    error_stack: null,
    error_signature: null,
    duration_ms: started_at !== null && finished_at !== null ? Math.max(0, finished_at - started_at) : null,
    token_count: null,
    token_count_estimated: null,
    mode: str(raw.mode, 64),
    execution_url: null,
    retry_of: str(raw.retryOf, 128),
    correlation_id: null,
    metadata_json: null,
    started_at,
    finished_at,
    ts: finished_at ?? started_at ?? now,
  };
}

/**
 * Error event for a failed execution that the Global Error Workflow did not report, built from the full
 * execution (GET /executions/:id?includeData=true).
 */
export function errorEventFromExecution(
  full: Record<string, unknown>,
  ev: Pick<TelemetryEvent, 'execution_id' | 'workflow_id' | 'workflow_name' | 'mode' | 'started_at' | 'finished_at'>
): TelemetryEvent {
  const data = isObj(full.data) ? full.data : {};
  const resultData = isObj(data.resultData) ? data.resultData : {};
  const err = isObj(resultData.error) ? resultData.error : { message: 'Execution failed' };
  return normalizeErrorPayload({
    execution: { id: ev.execution_id, error: err, lastNodeExecuted: resultData.lastNodeExecuted, mode: ev.mode },
    workflow: { id: ev.workflow_id, name: ev.workflow_name ?? ev.workflow_id },
    started_at: ev.started_at,
    finished_at: ev.finished_at,
  });
}
