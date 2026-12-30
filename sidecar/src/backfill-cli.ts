// Usage: node dist/backfill-cli.js [--days 30] [--include-manual] [--webhook-data]
import { runBackfill } from './backfill.js';
import { loadConfig } from './config.js';
import { createStore } from './db/index.js';
import { createN8nClient } from './n8n.js';

const args = process.argv.slice(2);
const daysIdx = args.indexOf('--days');
const days = daysIdx >= 0 ? Number(args[daysIdx + 1]) : 30;
if (!Number.isFinite(days) || days <= 0) {
  console.error('--days must be a positive number');
  process.exit(2);
}

const config = loadConfig();
const store = await createStore(config);
const n8n = createN8nClient({ baseUrl: config.n8nBaseUrl, apiKey: config.n8nApiKey, timeoutMs: config.n8nTimeoutMs });
try {
  const r = await runBackfill(store, n8n, { days, includeManual: args.includes('--include-manual'),
    webhookData: args.includes('--webhook-data'),
    webhookMaxBodyBytes: config.webhookMaxBodyBytes, correlationPaths: config.correlationIdPaths, maskFields: config.maskFields, log: (m) => console.log(m) });
  console.log(JSON.stringify({ days, ...r }));
} finally {
  await store.close();
}
