import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createStore } from './db/index.js';
import { createN8nClient } from './n8n.js';

async function main() {
  const config = loadConfig();
  const store = await createStore(config);
  const n8n = createN8nClient({ baseUrl: config.n8nBaseUrl, apiKey: config.n8nApiKey, timeoutMs: config.n8nTimeoutMs });
  const app = await buildApp({ config, store, n8n });

  app.log.info(
    { db: config.databaseUrl ? 'postgres' : `sqlite:${config.sqlitePath}`, n8n: config.n8nBaseUrl ?? null, n8nConfigured: n8n.configured },
    'starting n8n telemetry sidecar'
  );
  if (store.signatureMigration?.changed) {
    app.log.info(store.signatureMigration, 'recalculated stored error signatures for the new grouping rules');
  }
  if (store.correlationMigration?.filled || store.correlationMigration?.pathsChanged) {
    app.log.info(store.correlationMigration, 'filled in correlation ids from stored webhook requests');
  }
  if (!config.ingestToken) {
    app.log.warn('INGEST_TOKEN is not set: /ingest/* accepts unauthenticated requests');
  }

  let pruneTimer: NodeJS.Timeout | undefined;
  if (config.retentionDays > 0) {
    const prune = async () => {
      try {
        const now = Date.now();
        const removed = await store.prune(now - config.retentionDays * 86_400_000, now - config.dailyTotalsRetentionDays * 86_400_000);
        if (removed) {
          app.log.info({ removed }, 'pruned old telemetry');
        }
      } catch (err) {
        app.log.error({ err }, 'prune failed');
      }
    };
    void prune();
    pruneTimer = setInterval(prune, 3_600_000);
    pruneTimer.unref();
  }

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    clearInterval(pruneTimer);
    await app.close();
    await store.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
