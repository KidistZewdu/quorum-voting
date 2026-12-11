import { createApp } from './app.js';

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);
const { ADMIN_KEY, DB_PATH, DATABASE_URL, PG_REPLICA_URL, REDIS_URL } = process.env;

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Set PORT to an integer between 1 and 65535.');
  process.exit(1);
}

let database;
let resultCache;
try {
  if (DATABASE_URL) {
    const { openPostgresStore } = await import('./postgres-store.js');
    database = await openPostgresStore({ connectionString: DATABASE_URL, replicaConnectionString: PG_REPLICA_URL });
    if (REDIS_URL) {
      const { openResultCache } = await import('./redis-results.js');
      resultCache = openResultCache(REDIS_URL);
    }
  } else if (PG_REPLICA_URL || REDIS_URL) {
    throw new Error('Set DATABASE_URL to use the PostgreSQL replica or Redis results cache.');
  }

  const app = createApp({ dbPath: DB_PATH, adminKey: ADMIN_KEY, database, resultCache });
  app.once('error', (error) => {
    console.error(`Could not start Quorum. ${error.message}`);
    process.exitCode = 1;
    app.close();
  });
  app.listen(port, host, () => {
    const address = host.includes(':') ? `[${host}]` : host;
    console.log(`Quorum is listening at http://${address}:${port}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close());
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
  resultCache?.close();
  await database?.close();
}
