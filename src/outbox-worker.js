import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const defaultTopic = 'quorum.poll-events';

export async function publishNext({ pool, producer, topic = defaultTopic }) {
  const client = await pool.connect();
  let discardConnection = false;
  try {
    await client.query('BEGIN');
    // Other workers wait on the oldest event so they cannot overtake it.
    const { rows: [row] } = await client.query(`
      SELECT event_id, event_type, poll_id, occurred_at
      FROM poll_outbox
      WHERE published_at IS NULL
      ORDER BY sequence
      LIMIT 1
      FOR UPDATE
    `);
    if (!row) {
      await client.query('COMMIT');
      return false;
    }

    const event = {
      eventId: row.event_id,
      type: row.event_type,
      pollId: row.poll_id,
      occurredAt: row.occurred_at.toISOString(),
    };
    await producer.send({
      acks: -1,
      timeout: 5000,
      sendTimeout: 12000,
      messages: [{ topic, key: event.pollId, value: JSON.stringify(event) }],
    });
    await client.query('UPDATE poll_outbox SET published_at = now() WHERE event_id = $1', [event.eventId]);
    await client.query('COMMIT');
    return true;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discardConnection = true;
    }
    throw error;
  } finally {
    client.release(discardConnection);
  }
}

async function runOutbox(pool, producer, topic, signal) {
  let failures = 0;
  while (!signal.aborted) {
    let pause = 0;
    try {
      if (!(await publishNext({ pool, producer, topic }))) pause = 500;
      failures = 0;
    } catch (error) {
      failures = Math.min(failures + 1, 5);
      pause = 500 * 2 ** failures;
      console.warn(`Outbox publish failed (${error.code ?? error.name}). Retrying in ${pause / 1000}s.`);
    }
    if (pause && !signal.aborted) {
      await delay(pause, undefined, { signal }).catch(error => {
        if (error.name !== 'AbortError') throw error;
      });
    }
  }
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  const brokers = (process.env.KAFKA_BROKERS ?? '').split(',').map(broker => broker.trim()).filter(Boolean);
  const topic = process.env.KAFKA_TOPIC || defaultTopic;
  if (!connectionString) throw new Error('DATABASE_URL must point to the PostgreSQL primary.');
  if (!brokers.length) throw new Error('KAFKA_BROKERS must list at least one Kafka broker.');
  if (!/^[\w.-]{1,249}$/.test(topic) || topic === '.' || topic === '..') throw new Error('Invalid KAFKA_TOPIC.');

  const [{ default: pg }, { Producer, stringSerializers }] = await Promise.all([
    import('pg'), import('@platformatic/kafka'),
  ]);
  const pool = new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    idle_in_transaction_session_timeout: 60000,
  });
  pool.on('error', error => console.warn(`Idle outbox database connection closed (${error.code ?? error.name}).`));
  const producer = new Producer({
    clientId: 'quorum-outbox',
    bootstrapBrokers: brokers,
    serializers: stringSerializers,
    connectTimeout: 5000,
    requestTimeout: 5000,
    retries: 1,
    autocreateTopics: false,
    orderedSends: true,
  });
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());

  try {
    await runOutbox(pool, producer, topic, stop.signal);
  } finally {
    const cleanup = await Promise.allSettled([producer.close(), pool.end()]);
    for (const result of cleanup) {
      if (result.status === 'rejected') {
        console.error('Could not close an outbox connection cleanly.');
        process.exitCode = 1;
      }
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main().catch(error => {
    console.error(`Could not start the outbox worker. ${error.message}`);
    process.exitCode = 1;
  });
}
