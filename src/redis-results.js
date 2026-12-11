import { createClient } from 'redis';

const cacheTtlSeconds = 300;
const cacheBudgetMs = 200;

function cacheKey(pollId, closedAt) {
  return `quorum:results:v1:${pollId}:${closedAt}`;
}

export function openResultCache(url) {
  const client = createClient({
    url,
    disableOfflineQueue: true,
    commandsQueueMaxLength: 128,
    socket: { connectTimeout: 1000 },
  });
  let outageLogged = false;
  client.on('error', () => {
    if (!outageLogged) console.warn('Redis is unavailable. Reading final results from the database.');
    outageLogged = true;
  });
  client.on('ready', () => { outageLogged = false; });
  void client.connect().catch(() => {});

  async function execute(command) {
    if (!client.isReady) return null;
    let timeout;
    try {
      const deadline = new Promise(resolve => {
        timeout = setTimeout(resolve, cacheBudgetMs, null);
        timeout.unref();
      });
      return await Promise.race([command(), deadline]);
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    async get(pollId, closedAt) {
      const value = await execute(() => client.get(cacheKey(pollId, closedAt)));
      if (value === null) return null;
      try {
        const result = JSON.parse(value);
        return Number.isSafeInteger(result?.totalVotes) && Array.isArray(result.options) ? result : null;
      } catch {
        return null;
      }
    },
    async set(pollId, closedAt, results) {
      await execute(() => client.set(cacheKey(pollId, closedAt), JSON.stringify(results), { EX: cacheTtlSeconds }));
    },
    close() {
      if (client.isOpen) client.destroy();
    },
  };
}
