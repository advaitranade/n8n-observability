import type { Store } from './db/index.js';
import { maskText } from './privacy.js';
import type { DueAlert } from './types.js';

export interface AlertOptions {
  /** n8n webhook (or any URL) that receives a POST per alert. */
  url: string;
  /** Sent as the X-Alert-Token header, for the webhook's Header Auth. */
  token?: string;
  /** How often due alerts are looked for (default 5 s). */
  pollMs?: number;
  timeoutMs?: number;
  /** Delivery attempts before an alert is given up (default 5); retries back off from 1 minute. */
  maxAttempts?: number;
  maskFields?: string[];
  /** Grafana dashboard URL, linked in the alert. */
  dashboardUrl?: string;
  fetchImpl?: typeof fetch;
  log?: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
}

/** What the webhook receives. Error messages are masked like saved prompts (emails, phones, cards, secrets). */
export function alertPayload(a: DueAlert, opts: Pick<AlertOptions, 'maskFields' | 'dashboardUrl'> = {}) {
  const s = a.sample;
  const mask = (t: string | null) => maskText(t, opts.maskFields ?? []);
  return {
    event: a.kind === 'new' ? 'error_group.new' : 'error_group.returned',
    summary:
      a.kind === 'new'
        ? `New error in ${s.workflow_name ?? s.workflow_id ?? 'a workflow'}${a.group.failed_node ? ` at ${a.group.failed_node}` : ''}: ${a.group.error_signature}`
        : `Error marked fixed is back in ${s.workflow_name ?? s.workflow_id ?? 'a workflow'}${a.group.failed_node ? ` at ${a.group.failed_node}` : ''}: ${a.group.error_signature}`,
    error_signature: a.group.error_signature,
    failed_node: a.group.failed_node,
    first_seen: new Date(a.group.first_seen).toISOString(),
    last_seen: new Date(a.group.last_seen).toISOString(),
    fixed_at: a.group.fixed_at === null ? null : new Date(a.group.fixed_at).toISOString(),
    failures: a.count,
    workflows: a.workflow_count,
    latest: {
      execution_id: s.execution_id,
      workflow_id: s.workflow_id,
      workflow_name: s.workflow_name,
      error_message: mask(s.error_message),
      error_description: mask(s.error_description),
      error_code: s.error_code,
      correlation_id: s.correlation_id,
      at: new Date(s.ts).toISOString(),
      n8n_url: s.execution_url,
    },
    dashboard_url: opts.dashboardUrl ?? null,
  };
}

/**
 * Sends the alerts the store has queued: one per error group when it first appears, and one when a group marked
 * fixed fails again. Repeats of an open group never alert. Runs in the background and never throws.
 */
export class Alerter {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private closed = false;
  private readonly doFetch: typeof fetch;

  constructor(
    private readonly store: Store,
    private readonly opts: AlertOptions
  ) {
    this.doFetch = opts.fetchImpl ?? ((...args) => fetch(...args));
  }

  start(): void {
    if (this.timer || this.closed) {
      return;
    }
    this.timer = setInterval(() => void this.tick(), this.opts.pollMs ?? 5000);
    this.timer.unref();
  }

  stop(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Sends what is due now. Returns how many were sent and how many failed. */
  async tick(now = Date.now()): Promise<{ sent: number; failed: number }> {
    const out = { sent: 0, failed: 0 };
    if (this.running) {
      return out;
    }
    this.running = true;
    try {
      for (const a of await this.store.dueAlerts(now)) {
        if (this.closed) {
          break;
        }
        const ok = await this.send(a);
        if (ok) {
          out.sent++;
          await this.store.alertDone(a.group, { sent: true });
          this.opts.log?.info({ event: a.kind, error_signature: a.group.error_signature, failed_node: a.group.failed_node }, 'error group alert sent');
        } else {
          out.failed++;
          const attempts = a.group.alert_attempts + 1;
          const giveUp = attempts >= (this.opts.maxAttempts ?? 5);
          await this.store.alertDone(a.group, { sent: false, retryAt: giveUp ? null : now + 60_000 * 2 ** (attempts - 1) });
          if (giveUp) {
            this.opts.log?.warn({ error_signature: a.group.error_signature, attempts }, 'error group alert given up');
          }
        }
      }
    } catch (err) {
      this.opts.log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'error group alerts skipped');
    } finally {
      this.running = false;
    }
    return out;
  }

  private async send(a: DueAlert): Promise<boolean> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), this.opts.timeoutMs ?? 10_000);
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (this.opts.token) {
        headers['X-Alert-Token'] = this.opts.token;
      }
      const res = await this.doFetch(this.opts.url, { method: 'POST', headers, body: JSON.stringify(alertPayload(a, this.opts)), signal: ac.signal });
      if (!res.ok) {
        this.opts.log?.warn({ status: res.status }, 'error group alert rejected by the webhook');
      }
      return res.ok;
    } catch (err) {
      this.opts.log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'error group alert could not be sent');
      return false;
    } finally {
      clearTimeout(t);
    }
  }
}
