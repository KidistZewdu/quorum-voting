import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Consumer, MessagesStreamModes, stringDeserializers } from '@platformatic/kafka';
import { Pool } from 'pg';
import { createClient } from 'redis';

const { ADMIN_KEY, DATABASE_URL, PG_REPLICA_URL, REDIS_URL, KAFKA_BROKERS, KAFKA_TOPIC = 'quorum.poll-events' } = process.env;
if (![ADMIN_KEY, DATABASE_URL, PG_REPLICA_URL, REDIS_URL, KAFKA_BROKERS].every(Boolean)) {
  throw new Error('Run this check inside app-a with the distributed Compose environment.');
}
const proxy = 'http://nginx:8080';
const instances = ['http://app-a:3000', 'http://app-b:3000'];
const primary = new Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 3000, query_timeout: 5000 });
const replica = new Pool({ connectionString: PG_REPLICA_URL, connectionTimeoutMillis: 3000, query_timeout: 5000 });
const redis = createClient({ url: REDIS_URL, socket: { connectTimeout: 3000, reconnectStrategy: false } });
redis.on('error', () => {});

async function request(path, { origin = proxy, key, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(new URL(path, origin), {
    headers,
    method: body === undefined ? 'GET' : 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  return { status: response.status, body: await response.json() };
}

function expectStatus(response, status) {
  assert.equal(response.status, status, `Expected HTTP ${status}, got ${response.status} (${response.body.error?.code ?? 'no error code'})`);
  return response.body;
}

async function waitFor(check, message) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(250);
  }
  throw new Error(message);
}

async function kafkaEvents(pollId) {
  const consumer = new Consumer({
    clientId: 'quorum-smoke',
    groupId: `quorum-smoke-${randomUUID()}`,
    bootstrapBrokers: KAFKA_BROKERS.split(',').map(broker => broker.trim()),
    deserializers: stringDeserializers,
  });
  const collect = async () => {
    const events = new Map();
    const stream = await consumer.consume({ topics: [KAFKA_TOPIC], mode: MessagesStreamModes.EARLIEST, autocommit: false });
    for await (const message of stream) {
      const event = JSON.parse(message.value);
      if (event.pollId !== pollId) continue;
      assert.equal(message.key, pollId);
      assert.deepEqual(Object.keys(event).sort(), ['eventId', 'occurredAt', 'pollId', 'type']);
      events.set(event.eventId, event.type);
      if (events.size === 2) return [...events.values()];
    }
    throw new Error('Kafka stream ended before delivering both lifecycle events.');
  };
  const deadline = new AbortController();
  try {
    return await Promise.race([
      collect(),
      delay(30_000, undefined, { signal: deadline.signal }).then(() => { throw new Error('Timed out waiting for Kafka lifecycle events.'); }),
    ]);
  } finally {
    deadline.abort();
    await consumer.close(true);
  }
}

try {
  for (const origin of [proxy, ...instances]) {
    assert.deepEqual(expectStatus(await request('/api/health', { origin }), 200), { status: 'ok' });
  }
  assert.equal((await primary.query('SELECT pg_is_in_recovery() AS recovery')).rows[0].recovery, false);
  assert.equal((await replica.query('SELECT pg_is_in_recovery() AS recovery')).rows[0].recovery, true);
  await redis.connect();
  assert.equal(await redis.ping(), 'PONG');

  const { poll } = expectStatus(await request('/api/admin/polls', {
    key: ADMIN_KEY,
    body: { title: 'Distributed architecture check', options: ['First', 'Second'] },
  }), 201);
  const adminPath = `/api/admin/polls/${poll.id}`;
  const voterPath = `/api/polls/${poll.id}`;
  const { invites } = expectStatus(await request(`${adminPath}/invites`, { key: ADMIN_KEY, body: { count: 3 } }), 201);
  const [first, second, unused] = invites.map(invite => invite.token);
  assert.equal(expectStatus(await request(voterPath, { key: first }), 200).poll.results, null);

  const duplicate = await Promise.all(instances.map(origin => request(`${voterPath}/votes`, {
    origin, key: first, body: { optionId: poll.options[0].id },
  })));
  assert.deepEqual(duplicate.map(response => response.status).sort(), [201, 409]);
  assert.equal(duplicate.find(response => response.status === 409).body.error.code, 'ALREADY_VOTED');
  expectStatus(await request(`${voterPath}/votes`, { key: second, body: { optionId: poll.options[1].id } }), 201);

  const { poll: closed } = expectStatus(await request(`${adminPath}/close`, { key: ADMIN_KEY, body: {} }), 200);
  assert.equal(closed.results.totalVotes, 2);
  assert.deepEqual(closed.results.options.map(option => option.votes), [1, 1]);
  const rejected = expectStatus(await request(`${voterPath}/votes`, { key: unused, body: { optionId: poll.options[1].id } }), 409);
  assert.equal(rejected.error.code, 'POLL_CLOSED');

  await waitFor(async () => {
    const row = (await replica.query('SELECT closed_at FROM polls WHERE id = $1', [poll.id])).rows[0];
    return row?.closed_at?.toISOString() === closed.closedAt;
  }, 'The standby did not replay the poll close.');

  const cacheKey = `quorum:results:v1:${poll.id}:${closed.closedAt}`;
  assert.equal(await redis.exists(cacheKey), 0);
  const firstRead = expectStatus(await request(voterPath, { key: first }), 200);
  assert.deepEqual(firstRead.poll.results, closed.results);
  assert.deepEqual(JSON.parse(await redis.get(cacheKey)), closed.results);
  assert.ok(await redis.ttl(cacheKey) > 0);
  assert.deepEqual(expectStatus(await request(voterPath, { key: second }), 200).poll.results, closed.results);
  expectStatus(await request(voterPath, { key: 'A'.repeat(43) }), 401);

  assert.deepEqual(await kafkaEvents(poll.id), ['poll.opened', 'poll.closed']);
  console.log('Distributed check passed through NGINX and both app instances. The replica replayed closure, Redis cached the tally, and Kafka delivered both lifecycle events.');
} finally {
  if (redis.isOpen) redis.destroy();
  await Promise.all([primary.end(), replica.end()]);
}
