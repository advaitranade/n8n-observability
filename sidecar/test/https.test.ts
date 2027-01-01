/**
 * End to end against an n8n over HTTPS that this project does not host: the real sidecar process
 * (src/server.ts) polls a mock n8n API whose certificate is signed by a company CA, trusted only through
 * NODE_EXTRA_CA_CERTS, as docker-compose.external.yml sets it. Without the CA it says why it cannot connect.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from 'selfsigned';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockN8n, type MockN8n } from './mockN8n.js';

type Obj = Record<string, any>;
const KEY = 'cloud-api-key';
const READ = 'read-token-1';
const sidecarDir = fileURLToPath(new URL('..', import.meta.url));
const orders = { id: 'wf_orders', name: 'Orders', active: true, nodes: [{ name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: { path: 'orders' } }], connections: {} };

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

async function until<T>(what: string, fn: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v !== undefined) {
        return v;
      }
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ''}`);
}

describe('a sidecar polling an n8n over HTTPS (n8n Cloud or a company server)', () => {
  let dir: string;
  let caFile: string;
  let mock: MockN8n;
  const children: ChildProcess[] = [];
  const logs = new Map<ChildProcess, string>();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'telescope-https-'));
    // a company CA, and n8n's certificate signed by it
    const ca = await generate([{ name: 'commonName', value: 'Test Company CA' }], {
      algorithm: 'sha256',
      keySize: 2048,
      extensions: [
        { name: 'basicConstraints', cA: true, critical: true },
        { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
      ],
    });
    const server = await generate([{ name: 'commonName', value: '127.0.0.1' }], {
      algorithm: 'sha256',
      keySize: 2048,
      ca: { key: ca.private, cert: ca.cert },
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }, { type: 2, value: 'localhost' }] },
      ],
    });
    caFile = join(dir, 'company-ca.pem');
    writeFileSync(caFile, ca.cert);
    const now = Date.now();
    mock = await startMockN8n({
      apiKey: KEY,
      workflows: [orders],
      tls: { key: server.private, cert: server.cert },
      runs: [
        { id: '101', workflowId: 'wf_orders', status: 'success', startedAt: now - 10 * 60_000 },
        { id: '102', workflowId: 'wf_orders', status: 'error', startedAt: now - 5 * 60_000, error: { message: 'Card declined', node: 'Webhook' } },
        { id: '103', workflowId: 'wf_orders', status: 'success', mode: 'manual', startedAt: now - 60_000 },
      ],
    });
  }, 60_000);

  afterAll(async () => {
    // wait for each sidecar to exit: on Windows its database files stay locked until then
    await Promise.all(
      children.map((c) => {
        const exited = c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise((resolve) => c.once('exit', resolve));
        c.kill();
        return exited;
      })
    );
    await mock?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Starts src/server.ts as docker-compose.external.yml would, with its own SQLite file. */
  async function startSidecar(name: string, extraEnv: Record<string, string>): Promise<{ url: string; proc: ChildProcess }> {
    const port = await freePort();
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) {
      // nothing from the shell or the user's .env may leak in
      if (/^(N8N_|DATABASE_URL|TEST_DATABASE_URL|READ_TOKEN|INGEST_TOKEN|MISSED_RUN_|NODE_EXTRA_CA_CERTS|PRICES_|REPLAY_)/.test(k)) {
        delete env[k];
      }
    }
    Object.assign(env, {
      PORT: String(port),
      HOST: '127.0.0.1',
      SQLITE_PATH: join(dir, `${name}.db`),
      N8N_BASE_URL: mock.url,
      N8N_API_KEY: KEY,
      READ_TOKEN: READ,
      INGEST_TOKEN: 'ingest-token-1',
      MISSED_RUN_POLL_SECONDS: '1',
      TRACES_ENABLED: 'false',
      RETENTION_DAYS: '0',
      LOG_LEVEL: 'warn',
      // tests never download the live price list
      PRICES_AUTO_UPDATE: 'false',
      ...extraEnv,
    });
    const proc = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: sidecarDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(proc);
    logs.set(proc, '');
    const keep = (b: Buffer) => logs.set(proc, (logs.get(proc)! + b.toString()).slice(-20_000));
    proc.stdout!.on('data', keep);
    proc.stderr!.on('data', keep);
    const url = `http://127.0.0.1:${port}`;
    await until(`${name} to start (log: ${logs.get(proc)})`, async () => ((await fetch(`${url}/health`)).ok ? true : undefined), 45_000);
    return { url, proc };
  }

  const api = async (url: string, path: string): Promise<Obj> => {
    const res = await fetch(`${url}${path}`, { headers: { 'x-read-token': READ } });
    expect(res.status, path).toBe(200);
    return (await res.json()) as Obj;
  };

  it('imports the runs by polling alone, over HTTPS with the company CA, after a rate limit', async () => {
    mock.rateLimitNext(1, 1); // n8n's first answer: 429, Retry-After 1 s
    const { url } = await startSidecar('trusted', { NODE_EXTRA_CA_CERTS: caFile });
    const list = await until('both production runs', async () => {
      const l = await api(url, '/api/executions');
      return l.items.length >= 2 && l.items.find((r: Obj) => r.execution_id === '102')?.error_message ? l : undefined;
    });
    expect(list.items.map((r: Obj) => r.execution_id).sort()).toEqual(['101', '102']); // the manual test run is skipped
    expect(list.items.find((r: Obj) => r.execution_id === '102')).toMatchObject({ status: 'error', error_message: 'Card declined', workflow_name: 'Orders' });
    expect(list.items.find((r: Obj) => r.execution_id === '101').n8n_url).toBe(`${mock.url}/workflow/wf_orders/executions/101`);

    const polling = await api(url, '/api/polling');
    expect(polling).toMatchObject({ enabled: true, n8n_configured: true, interval_ms: 1000 });
    expect(polling.rate_limit.limited).toBeGreaterThanOrEqual(1);
    expect(polling.last_poll_at).toEqual(expect.any(Number));
    // the read API needs READ_TOKEN
    expect((await fetch(`${url}/api/executions`)).status).toBe(401);
    // every call went over HTTPS to the n8n API with the key
    expect(mock.requests.some((r) => r.startsWith('/api/v1/executions?'))).toBe(true);
  }, 90_000);

  it("says the certificate is not trusted when the CA is missing, and imports nothing", async () => {
    const { url } = await startSidecar('untrusted', {});
    const polling = await until('a poll to fail', async () => {
      const p = await api(url, '/api/polling');
      return p.warnings.some((w: Obj) => w.code === 'poll_failed') ? p : undefined;
    });
    const w = polling.warnings.find((x: Obj) => x.code === 'poll_failed');
    expect(w.message).toMatch(/certificate is not trusted.*NODE_EXTRA_CA_CERTS/);
    expect((await api(url, '/api/executions')).items).toEqual([]);
  }, 90_000);
});
