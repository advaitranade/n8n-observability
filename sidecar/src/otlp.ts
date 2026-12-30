import { gunzipSync } from 'node:zlib';
import { ValidationError } from './normalize.js';

/**
 * Reader for OTLP trace exports (ExportTraceServiceRequest, opentelemetry-proto trace/v1), as sent to
 * POST /v1/traces. n8n sends protobuf (N8N_OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf, its default); OTLP/JSON
 * is read too. Only the fields the sidecar uses are decoded; unknown fields are skipped.
 */

export type AttrValue = string | number | boolean | null | AttrValue[] | { [key: string]: AttrValue };
export type Attributes = Record<string, AttrValue>;

export interface OtlpEvent {
  name: string;
  timeMs: number | null;
  attributes: Attributes;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  startMs: number | null;
  endMs: number | null;
  attributes: Attributes;
  events: OtlpEvent[];
  /** Attributes of each link (n8n links a resumed segment with n8n.continuation.reason). */
  links: Attributes[];
  /** 0 unset, 1 ok, 2 error. */
  statusCode: number;
  statusMessage: string | null;
  /** Resource attributes of the process that sent the span (service.name, n8n.instance.role…). */
  resource: Attributes;
  scope: string | null;
}

/** Limit on decoded spans in one request, against memory abuse. */
export const MAX_SPANS = 20_000;

// ---------------------------------------------------------------------------------------------- protobuf

class Reader {
  pos: number;
  constructor(
    readonly buf: Uint8Array,
    start = 0,
    readonly end = buf.length
  ) {
    this.pos = start;
  }

  done(): boolean {
    return this.pos >= this.end;
  }

  varint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) {
        throw new ValidationError('Truncated protobuf (varint)');
      }
      const b = this.buf[this.pos++]!;
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        return result;
      }
      shift += 7n;
    }
    throw new ValidationError('Invalid protobuf varint');
  }

  uint(): number {
    return Number(this.varint());
  }

  fixed64(): bigint {
    this.need(8);
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).getBigUint64(0, true);
    this.pos += 8;
    return v;
  }

  double(): number {
    this.need(8);
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).getFloat64(0, true);
    this.pos += 8;
    return v;
  }

  /** A length-delimited field, returned as a reader over its bytes. */
  sub(): Reader {
    const len = this.uint();
    this.need(len);
    const r = new Reader(this.buf, this.pos, this.pos + len);
    this.pos += len;
    return r;
  }

  bytes(): Uint8Array {
    const r = this.sub();
    return this.buf.subarray(r.pos, r.end);
  }

  string(): string {
    return Buffer.from(this.bytes()).toString('utf8');
  }

  skip(wireType: number): void {
    switch (wireType) {
      case 0:
        this.varint();
        return;
      case 1:
        this.need(8);
        this.pos += 8;
        return;
      case 2:
        this.sub();
        return;
      case 5:
        this.need(4);
        this.pos += 4;
        return;
      default:
        throw new ValidationError(`Unsupported protobuf wire type ${wireType}`);
    }
  }

  /** Calls fn(field, wireType) for each field; fn returns false for fields it did not read. */
  fields(fn: (field: number, wireType: number) => boolean): void {
    while (!this.done()) {
      const tag = this.uint();
      const field = tag >>> 3;
      const wireType = tag & 7;
      if (field === 0) {
        throw new ValidationError('Invalid protobuf field number');
      }
      if (!fn(field, wireType)) {
        this.skip(wireType);
      }
    }
  }

  private need(n: number): void {
    if (this.pos + n > this.end) {
      throw new ValidationError('Truncated protobuf');
    }
  }
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const nanosToMs = (n: bigint): number | null => (n === 0n ? null : Number(n / 1_000_000n));

/** int64 as a JS number (values outside the safe range lose precision, which is fine for counts). */
function int64(v: bigint): number {
  return Number(BigInt.asIntN(64, v));
}

function anyValue(r: Reader, depth: number): AttrValue {
  let out: AttrValue = null;
  r.fields((f, w) => {
    if (f === 1 && w === 2) out = r.string();
    else if (f === 2 && w === 0) out = r.varint() !== 0n;
    else if (f === 3 && w === 0) out = int64(r.varint());
    else if (f === 4 && w === 1) out = r.double();
    else if (f === 5 && w === 2) out = depth > 8 ? (r.sub(), null) : arrayValue(r.sub(), depth + 1);
    else if (f === 6 && w === 2) out = depth > 8 ? (r.sub(), null) : kvList(r.sub(), depth + 1);
    else if (f === 7 && w === 2) out = Buffer.from(r.bytes()).toString('base64');
    else return false;
    return true;
  });
  return out;
}

function arrayValue(r: Reader, depth: number): AttrValue[] {
  const values: AttrValue[] = [];
  r.fields((f, w) => {
    if (f === 1 && w === 2) {
      values.push(anyValue(r.sub(), depth));
      return true;
    }
    return false;
  });
  return values;
}

function kvList(r: Reader, depth: number): Attributes {
  const out: Attributes = {};
  r.fields((f, w) => {
    if (f === 1 && w === 2) {
      keyValue(r.sub(), out, depth);
      return true;
    }
    return false;
  });
  return out;
}

function keyValue(r: Reader, into: Attributes, depth = 0): void {
  let key = '';
  let value: AttrValue = null;
  r.fields((f, w) => {
    if (f === 1 && w === 2) key = r.string();
    else if (f === 2 && w === 2) value = anyValue(r.sub(), depth);
    else return false;
    return true;
  });
  if (key) {
    into[key] = value;
  }
}

/** Reads repeated KeyValue attributes found at `field` of a message. */
function attributesIn(r: Reader, field: number): Attributes {
  const out: Attributes = {};
  r.fields((f, w) => {
    if (f === field && w === 2) {
      keyValue(r.sub(), out);
      return true;
    }
    return false;
  });
  return out;
}

function event(r: Reader): OtlpEvent {
  const ev: OtlpEvent = { name: '', timeMs: null, attributes: {} };
  r.fields((f, w) => {
    if (f === 1 && w === 1) ev.timeMs = nanosToMs(r.fixed64());
    else if (f === 2 && w === 2) ev.name = r.string();
    else if (f === 3 && w === 2) keyValue(r.sub(), ev.attributes);
    else return false;
    return true;
  });
  return ev;
}

function span(r: Reader, resource: Attributes, scope: string | null): OtlpSpan {
  const s: OtlpSpan = {
    traceId: '',
    spanId: '',
    parentSpanId: null,
    name: '',
    startMs: null,
    endMs: null,
    attributes: {},
    events: [],
    links: [],
    statusCode: 0,
    statusMessage: null,
    resource,
    scope,
  };
  r.fields((f, w) => {
    if (f === 1 && w === 2) s.traceId = hex(r.bytes());
    else if (f === 2 && w === 2) s.spanId = hex(r.bytes());
    else if (f === 4 && w === 2) s.parentSpanId = hex(r.bytes()) || null;
    else if (f === 5 && w === 2) s.name = r.string();
    else if (f === 7 && w === 1) s.startMs = nanosToMs(r.fixed64());
    else if (f === 8 && w === 1) s.endMs = nanosToMs(r.fixed64());
    else if (f === 9 && w === 2) keyValue(r.sub(), s.attributes);
    else if (f === 11 && w === 2) s.events.push(event(r.sub()));
    else if (f === 13 && w === 2) s.links.push(attributesIn(r.sub(), 4));
    else if (f === 15 && w === 2) {
      const st = r.sub();
      st.fields((sf, sw) => {
        if (sf === 2 && sw === 2) s.statusMessage = st.string() || null;
        else if (sf === 3 && sw === 0) s.statusCode = st.uint();
        else return false;
        return true;
      });
    } else return false;
    return true;
  });
  return s;
}

export function decodeTraceProtobuf(buf: Uint8Array): OtlpSpan[] {
  const spans: OtlpSpan[] = [];
  const top = new Reader(buf);
  top.fields((f, w) => {
    // resource_spans = 1; in each: resource = 1, scope_spans = 2; in each scope: scope = 1, spans = 2
    if (f !== 1 || w !== 2) {
      return false;
    }
    const rs = top.sub();
    let resource: Attributes = {};
    const scopes: Reader[] = [];
    rs.fields((rf, rw) => {
      if (rf === 1 && rw === 2) resource = attributesIn(rs.sub(), 1);
      else if (rf === 2 && rw === 2) scopes.push(rs.sub());
      else return false;
      return true;
    });
    for (const ss of scopes) {
      let scope: string | null = null;
      const raw: Reader[] = [];
      ss.fields((sf, sw) => {
        if (sf === 1 && sw === 2) {
          const sc = ss.sub();
          sc.fields((cf, cw) => {
            if (cf === 1 && cw === 2) {
              scope = sc.string() || null;
              return true;
            }
            return false;
          });
        } else if (sf === 2 && sw === 2) raw.push(ss.sub());
        else return false;
        return true;
      });
      for (const sr of raw) {
        if (spans.length >= MAX_SPANS) {
          throw new ValidationError(`More than ${MAX_SPANS} spans in one request`);
        }
        spans.push(span(sr, resource, scope));
      }
    }
    return true;
  });
  return spans;
}

// ---------------------------------------------------------------------------------------------- OTLP/JSON

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function jsonAny(v: unknown, depth = 0): AttrValue {
  if (!isObj(v) || depth > 8) {
    return null;
  }
  if (typeof v.stringValue === 'string') return v.stringValue;
  if (typeof v.boolValue === 'boolean') return v.boolValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return Number(v.doubleValue);
  if (isObj(v.arrayValue)) return list(v.arrayValue.values).map((x) => jsonAny(x, depth + 1));
  if (isObj(v.kvlistValue)) return jsonAttrs(v.kvlistValue.values, depth + 1);
  if (typeof v.bytesValue === 'string') return v.bytesValue;
  return null;
}

function jsonAttrs(v: unknown, depth = 0): Attributes {
  const out: Attributes = {};
  for (const kv of list(v)) {
    if (isObj(kv) && typeof kv.key === 'string' && kv.key) {
      out[kv.key] = jsonAny(kv.value, depth);
    }
  }
  return out;
}

function jsonNanos(v: unknown): number | null {
  if (v === undefined || v === null || v === '' || v === 0 || v === '0') {
    return null;
  }
  try {
    return Number(BigInt(String(v)) / 1_000_000n);
  } catch {
    return null;
  }
}

/** OTLP/JSON ids are hex; tolerate base64 (protobuf-JSON mapping) by converting it. */
function jsonId(v: unknown): string {
  if (typeof v !== 'string' || !v) {
    return '';
  }
  return /^[0-9a-f]+$/i.test(v) ? v.toLowerCase() : Buffer.from(v, 'base64').toString('hex');
}

export function decodeTraceJson(body: unknown): OtlpSpan[] {
  if (!isObj(body)) {
    throw new ValidationError('Body must be an OTLP ExportTraceServiceRequest');
  }
  const spans: OtlpSpan[] = [];
  for (const rs of list(body.resourceSpans ?? body.resource_spans)) {
    if (!isObj(rs)) continue;
    const resource = isObj(rs.resource) ? jsonAttrs(rs.resource.attributes) : {};
    for (const ss of list(rs.scopeSpans ?? rs.scope_spans)) {
      if (!isObj(ss)) continue;
      const scope = isObj(ss.scope) && typeof ss.scope.name === 'string' ? ss.scope.name || null : null;
      for (const sp of list(ss.spans)) {
        if (!isObj(sp)) continue;
        if (spans.length >= MAX_SPANS) {
          throw new ValidationError(`More than ${MAX_SPANS} spans in one request`);
        }
        const status = isObj(sp.status) ? sp.status : {};
        const code = status.code;
        spans.push({
          traceId: jsonId(sp.traceId),
          spanId: jsonId(sp.spanId),
          parentSpanId: jsonId(sp.parentSpanId) || null,
          name: typeof sp.name === 'string' ? sp.name : '',
          startMs: jsonNanos(sp.startTimeUnixNano),
          endMs: jsonNanos(sp.endTimeUnixNano),
          attributes: jsonAttrs(sp.attributes),
          events: list(sp.events)
            .filter(isObj)
            .map((e) => ({ name: typeof e.name === 'string' ? e.name : '', timeMs: jsonNanos(e.timeUnixNano), attributes: jsonAttrs(e.attributes) })),
          links: list(sp.links).filter(isObj).map((l) => jsonAttrs(l.attributes)),
          statusCode: code === 'STATUS_CODE_ERROR' ? 2 : code === 'STATUS_CODE_OK' ? 1 : Number(code) || 0,
          statusMessage: typeof status.message === 'string' && status.message ? status.message : null,
          resource,
          scope,
        });
      }
    }
  }
  return spans;
}

// ---------------------------------------------------------------------------------------------- request body

/** Largest decompressed body accepted, so a small gzip body cannot expand without bound. */
export const MAX_TRACE_BODY_BYTES = 32 * 1024 * 1024;

/**
 * Decodes a /v1/traces request body: protobuf (application/x-protobuf) or JSON (application/json), optionally
 * gzip-compressed (Content-Encoding: gzip, as sent with OTEL_EXPORTER_OTLP_COMPRESSION=gzip).
 */
export function decodeTraceRequest(body: Buffer, contentType: string | undefined, contentEncoding: string | undefined): { spans: OtlpSpan[]; json: boolean } {
  let raw = body;
  const enc = (contentEncoding ?? '').trim().toLowerCase();
  if (enc === 'gzip') {
    try {
      raw = gunzipSync(body, { maxOutputLength: MAX_TRACE_BODY_BYTES });
    } catch {
      throw new ValidationError('Body is not valid gzip, or too large once decompressed');
    }
  } else if (enc && enc !== 'identity') {
    throw new ValidationError(`Unsupported Content-Encoding "${enc}"`);
  }
  const type = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  if (type === 'application/json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new ValidationError('Body is not valid JSON');
    }
    return { spans: decodeTraceJson(parsed), json: true };
  }
  if (type === 'application/x-protobuf' || type === 'application/protobuf' || type === '') {
    return { spans: decodeTraceProtobuf(raw), json: false };
  }
  throw new ValidationError(`Unsupported Content-Type "${type}" (use application/x-protobuf or application/json)`);
}
