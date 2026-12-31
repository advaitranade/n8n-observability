import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { DEFAULT_CORRELATION_ID_PATHS } from '../src/correlation.js';

// docker-compose.yml must pass every setting the sidecar reads, or setting it in .env does nothing.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const configSource = read('../src/config.ts');
const compose = read('../../docker-compose.yml');
const envExample = read('../../.env.example');

/** The `environment:` map of one service, as written (the compose file uses the map form). */
function serviceEnv(service: string): Map<string, string> {
  const lines = compose.split('\n');
  const start = lines.findIndex((l) => l === `  ${service}:`);
  expect(start, `service ${service} in docker-compose.yml`).toBeGreaterThan(-1);
  const env = new Map<string, string>();
  let inEnv = false;
  for (const line of lines.slice(start + 1)) {
    if (/^ {0,3}\S/.test(line)) break; // next service or top-level key
    if (/^ {4}environment:\s*$/.test(line)) {
      inEnv = true;
      continue;
    }
    if (/^ {4}\S/.test(line)) {
      inEnv = false;
      continue;
    }
    const m = inEnv ? /^ {6}([A-Z0-9_]+):\s*(.*?)\s*(?:#.*)?$/.exec(line) : null;
    if (m) {
      env.set(m[1]!, m[2]!.replace(/^"(.*)"$/, '$1'));
    }
  }
  return env;
}

/** What compose puts in the container for a value when .env and the shell set nothing. */
function resolveUnset(value: string): string {
  return value.replace(/\$\{([A-Z0-9_]+)(:?-)?((?:[^{}]|\$\{[^}]*\})*)\}/g, (_m, _name: string, op: string | undefined, fallback: string) =>
    op ? resolveUnset(fallback) : ''
  );
}

const configVars = [...new Set([...configSource.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]!))].sort();
const sidecarEnv = serviceEnv('sidecar');

describe('docker-compose.yml passes every sidecar setting', () => {
  it('finds the settings the sidecar reads', () => {
    expect(configVars.length).toBeGreaterThan(30);
    expect(configVars).toEqual(expect.arrayContaining(['MASK_FIELDS', 'ALERT_WEBHOOK_URL', 'ALERT_WEBHOOK_TOKEN', 'ALERT_DELAY_MS', 'ALERT_DASHBOARD_URL', 'CORRELATION_ID_PATHS', 'EMPTY_RESULT_WORKFLOWS', 'TRACES_ENABLED']));
  });

  it('passes each variable that config.ts reads to the sidecar service', () => {
    const missing = configVars.filter((v) => !sidecarEnv.has(v));
    expect(missing, `add these to the sidecar service's environment in docker-compose.yml: ${missing.join(', ')}`).toEqual([]);
  });

  it('explains every .env variable it reads in .env.example', () => {
    const fromEnv = [...new Set([...sidecarEnv.values()].flatMap((v) => [...v.matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1]!)))];
    const undocumented = fromEnv.filter((name) => !new RegExp(`^#? ?${name}=`, 'm').test(envExample));
    expect(undocumented, `add these to .env.example: ${undocumented.join(', ')}`).toEqual([]);
  });

  it('keeps the current default for a variable that is not set', () => {
    const unset = loadConfig({});
    for (const [name, value] of sidecarEnv) {
      const resolved = resolveUnset(value);
      // the ones compose leaves empty must mean "default" in the sidecar
      if (resolved === '') {
        expect(loadConfig({ [name]: '' }), `${name}= (empty) must keep the sidecar's default`).toEqual(unset);
      }
    }
    // values compose fills in itself: the ones that were already there before every setting was passed
    expect(Object.fromEntries([...sidecarEnv].map(([k, v]) => [k, resolveUnset(v)]).filter(([, v]) => v !== ''))).toEqual({
      PORT: '4000',
      HOST: '0.0.0.0',
      SQLITE_PATH: '/data/telemetry.db',
      N8N_BASE_URL: 'http://n8n:5678',
      RETENTION_DAYS: '90',
      N8N_PUBLIC_URL: 'http://localhost:5678',
      CORS_ORIGINS: 'http://localhost:3000',
      TRACES_ENABLED: 'true',
      CORRELATION_ID_PATHS: DEFAULT_CORRELATION_ID_PATHS,
      HIGH_TOKEN_THRESHOLD: '4000',
      LOG_LEVEL: 'info',
      // the mounted prices folder (prices/prices.json); a missing file means no prices
      PRICES_FILE: '/prices/prices.json',
    });
  });

  it('treats an empty CORRELATION_ID_PATHS as "off" and an unset one as the default', () => {
    // ${VAR-default} uses the default only when VAR is unset; ${VAR:-default} would also replace an empty value
    expect(sidecarEnv.get('CORRELATION_ID_PATHS')).toBe(`\${CORRELATION_ID_PATHS-${DEFAULT_CORRELATION_ID_PATHS}}`);
    expect(loadConfig({ CORRELATION_ID_PATHS: '' }).correlationIdPaths).toEqual([]);
    expect(loadConfig({ CORRELATION_ID_PATHS: DEFAULT_CORRELATION_ID_PATHS }).correlationIdPaths).toEqual(loadConfig({}).correlationIdPaths);
    expect(loadConfig({}).correlationIdPaths.length).toBeGreaterThan(0);
  });
});

describe('n8n sends its traces to the sidecar', () => {
  const n8nEnv = serviceEnv('n8n');

  it('over the internal network, production runs only, with node spans and no outbound trace headers', () => {
    expect(Object.fromEntries([...n8nEnv].filter(([k]) => k.startsWith('N8N_OTEL_') || k.startsWith('OTEL_')))).toEqual({
      N8N_OTEL_ENABLED: '${TRACES_ENABLED:-true}',
      N8N_OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      N8N_OTEL_EXPORTER_OTLP_ENDPOINT: 'http://sidecar:4000',
      N8N_OTEL_EXPORTER_OTLP_TRACING_PATH: '/v1/traces',
      N8N_OTEL_EXPORTER_OTLP_HEADERS: 'x-ingest-token=${INGEST_TOKEN:-}',
      N8N_OTEL_TRACES_PRODUCTION_ONLY: 'true',
      N8N_OTEL_TRACES_INCLUDE_NODE_SPANS: 'true',
      N8N_OTEL_TRACES_INJECT_OUTBOUND: 'false',
      N8N_OTEL_TRACES_SAMPLE_RATE: '1',
      OTEL_TRACES_SAMPLER: 'always_on',
    });
    // one switch turns tracing off on both sides
    expect(sidecarEnv.get('TRACES_ENABLED')).toBe('${TRACES_ENABLED:-true}');
  });
});

describe('published ports stay on this machine by default', () => {
  /** The `ports:` entries of one service, as written. */
  const portsOf = (service: string): string[] => {
    const lines = compose.split('\n');
    const start = lines.findIndex((l) => l === `  ${service}:`);
    const out: string[] = [];
    let inPorts = false;
    for (const line of lines.slice(start + 1)) {
      if (/^ {0,3}\S/.test(line)) break;
      if (/^ {4}ports:\s*$/.test(line)) {
        inPorts = true;
        continue;
      }
      if (/^ {4}\S/.test(line)) inPorts = false;
      const m = inPorts ? /^ {6}- "([^"]+)"/.exec(line) : null;
      if (m) out.push(m[1]!);
    }
    return out;
  };

  it('publishes n8n, the sidecar and Grafana on BIND_ADDRESS, 127.0.0.1 unless set', () => {
    for (const [service, port] of [['n8n', 5678], ['sidecar', 4000], ['grafana', 3000]] as const) {
      const ports = portsOf(service);
      expect(ports, service).toHaveLength(1);
      expect(ports[0]).toMatch(new RegExp(`^\\$\\{BIND_ADDRESS:-127\\.0\\.0\\.1\\}:\\$\\{[A-Z0-9_]+_HOST_PORT:-${port}\\}:${port}$`));
      expect(resolveUnset(ports[0]!)).toBe(`127.0.0.1:${port}:${port}`);
    }
    expect(envExample).toMatch(/^BIND_ADDRESS=127\.0\.0\.1$/m);
  });
});
