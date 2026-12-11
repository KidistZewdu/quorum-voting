import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishNext } from '../src/outbox-worker.js';

const row = {
  event_id: '4ab0e3b4-a8ed-44ff-9b19-782717e1390a',
  event_type: 'poll.opened',
  poll_id: '08d48572-9139-4452-92c2-57768221cfbf',
  occurred_at: new Date('2026-12-11T12:30:00.000Z'),
};

function fixture(rows = [row], { failFirstPublish = false } = {}) {
  const operations = [];
  const sends = [];
  const pool = {
    async connect() {
      return {
        async query(sql, params) {
          const operation = sql.trim().split(/\s+/)[0];
          operations.push(operation);
          if (operation === 'SELECT') return { rows };
          if (operation === 'UPDATE') assert.deepEqual(params, [row.event_id]);
          return { rows: [] };
        },
        release() {
          operations.push('RELEASE');
        },
      };
    },
  };
  const producer = {
    async send(message) {
      operations.push('PUBLISH');
      sends.push(message);
      if (failFirstPublish && sends.length === 1) throw new Error('Kafka unavailable');
    },
  };
  return { pool, producer, operations, sends };
}

test('outbox marks an event published after Kafka acknowledges it', async () => {
  const { pool, producer, operations, sends } = fixture();
  assert.equal(await publishNext({ pool, producer }), true);
  assert.deepEqual(operations, ['BEGIN', 'SELECT', 'PUBLISH', 'UPDATE', 'COMMIT', 'RELEASE']);
  assert.equal(sends[0].messages[0].topic, 'quorum.poll-events');
  assert.equal(sends[0].acks, -1);
  assert.equal(sends[0].messages[0].key, row.poll_id);
  assert.deepEqual(JSON.parse(sends[0].messages[0].value), {
    eventId: row.event_id,
    pollId: row.poll_id,
    type: row.event_type,
    occurredAt: row.occurred_at.toISOString(),
  });
});

test('outbox rolls back a Kafka failure and reuses the event ID on retry', async () => {
  const { pool, producer, operations, sends } = fixture([row], { failFirstPublish: true });
  await assert.rejects(publishNext({ pool, producer }), /Kafka unavailable/);
  assert.deepEqual(operations, ['BEGIN', 'SELECT', 'PUBLISH', 'ROLLBACK', 'RELEASE']);
  assert.equal(await publishNext({ pool, producer }), true);
  assert.deepEqual(sends[0], sends[1]);
});

test('an empty outbox commits the read without publishing', async () => {
  const { pool, producer, operations, sends } = fixture([]);
  assert.equal(await publishNext({ pool, producer }), false);
  assert.deepEqual(operations, ['BEGIN', 'SELECT', 'COMMIT', 'RELEASE']);
  assert.deepEqual(sends, []);
});
