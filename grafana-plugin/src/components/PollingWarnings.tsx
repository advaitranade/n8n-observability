import React, { useEffect, useState } from 'react';
import { css } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';
import { Alert, useStyles2 } from '@grafana/ui';
import type { SidecarClient } from '../api';
import type { PollingStatus } from '../types';

const TITLES: Record<PollingStatus['warnings'][number]['code'], string> = {
  deleted_before_read: 'Runs may have been deleted from n8n before they were read',
  short_retention: 'n8n may delete runs before they are read',
  behind: 'Catching up with n8n',
  rate_limited: "n8n's API rate limit is slowing reads down",
  poll_failed: 'Reading n8n failed',
};
const SEVERE = new Set(['deleted_before_read', 'short_retention', 'poll_failed']);

/**
 * Shows the sidecar's warnings about reading n8n: runs that may be deleted from n8n before they are read,
 * falling behind, rate limits. Nothing when all is well, or when the sidecar is older and has no /api/polling.
 */
export const PollingWarnings: React.FC<{ client: SidecarClient; refreshKey: string }> = ({ client, refreshKey }) => {
  const styles = useStyles2(getStyles);
  const [status, setStatus] = useState<PollingStatus | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const ac = new AbortController();
    client
      .polling(ac.signal)
      .then(setStatus)
      .catch(() => undefined);
    return () => ac.abort();
  }, [client, refreshKey]);

  const shown = (status?.warnings ?? []).filter((w) => !dismissed.has(`${w.code}:${w.at}`));
  if (!shown.length) {
    return null;
  }
  return (
    <div data-testid="polling-warnings">
      {shown.map((w) => (
        <Alert
          key={w.code}
          severity={SEVERE.has(w.code) ? 'warning' : 'info'}
          title={TITLES[w.code] ?? 'Reading n8n'}
          className={styles.alert}
          onRemove={() => setDismissed((d) => new Set(d).add(`${w.code}:${w.at}`))}
          data-testid={`polling-warning-${w.code}`}
        >
          {w.message} <span className={styles.muted}>Last seen {new Date(w.at).toLocaleString()}.</span>
        </Alert>
      ))}
    </div>
  );
};

const getStyles = (theme: GrafanaTheme2) => ({
  alert: css({ margin: theme.spacing(0, 0, 1) }),
  muted: css({ color: theme.colors.text.secondary }),
});
