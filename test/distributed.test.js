import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { openStore } from '../src/store.js';

test('distributed reads authorize on the primary before serving cached closed tallies', async (t) => {
  const adminKey = 'quorum-distributed-integration-key';
  const sqlite = openStore(':memory:');
  const calls = [];
  let primaryReady = true;
  let cached;
  const database = {
    ...sqlite,
    async health() {
      if (!primaryReady) throw new Error('Test primary unavailable.');
    },
    async voterPoll(id, tokenHash, { includeResults = true } = {}) {
      calls.push(['authorize', id]);
      const poll = sqlite.voterPoll(id, tokenHash);
      return { ...poll, results: includeResults ? poll.results : null };
    },
    async readClosedResults(id, closedAt) {
      calls.push(['database tally', id, closedAt]);
      const poll = sqlite.adminPoll(id);
      assert.equal(poll.closedAt, closedAt);
      return poll.results;
    },
  };
  const resultCache = {
    async get(id, closedAt) {
      calls.push(['cache get', id, closedAt]);
      if (cached?.id === id && cached.closedAt === closedAt) return cached.results;
    },
    async set(id, closedAt, results) {
      calls.push(['cache set', id, closedAt]);
      cached = { id, closedAt, results };
    },
    close() {},
  };
  const server = createApp({ adminKey, database, resultCache });
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    await closed;
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function request(path, { status = 200, token, body } = {}) {
    const headers = new Headers();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await fetch(new URL(path, origin), {
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    const payload = await response.json();
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload;
  }

  assert.deepEqual(await request('/api/health'), { status: 'ok' });
  const { poll } = await request('/api/admin/polls', {
    status: 201,
    token: adminKey,
    body: { title: 'Where should we meet?', options: ['Library', 'Park'] },
  });
  const adminPath = `/api/admin/polls/${poll.id}`;
  const voterPath = `/api/polls/${poll.id}`;
  const { invites: [{ token }] } = await request(`${adminPath}/invites`, {
    status: 201, token: adminKey, body: { count: 1 },
  });
  const { poll: open } = await request(voterPath, { token });
  assert.equal(open.results, null);
  assert.deepEqual(calls.splice(0), [['authorize', poll.id]]);

  await request(`${voterPath}/votes`, { status: 201, token, body: { optionId: poll.options[0].id } });
  const { poll: closed } = await request(`${adminPath}/close`, { token: adminKey, body: {} });
  assert.equal(closed.results.totalVotes, 1);
  assert.deepEqual((await request(voterPath, { token })).poll.results, closed.results);
  assert.deepEqual(calls.splice(0), [
    ['authorize', poll.id],
    ['cache get', poll.id, closed.closedAt],
    ['database tally', poll.id, closed.closedAt],
    ['cache set', poll.id, closed.closedAt],
  ]);

  assert.deepEqual((await request(voterPath, { token })).poll.results, closed.results);
  assert.deepEqual(calls.splice(0), [
    ['authorize', poll.id],
    ['cache get', poll.id, closed.closedAt],
  ]);

  const wrongToken = randomBytes(32).toString('base64url');
  const { error: accessError } = await request(voterPath, { status: 401, token: wrongToken });
  assert.equal(accessError.code, 'INVALID_INVITE');
  assert.deepEqual(calls.splice(0), [['authorize', poll.id]]);

  primaryReady = false;
  const { error: healthError } = await request('/api/health', { status: 503 });
  assert.equal(healthError.code, 'DATABASE_UNAVAILABLE');
});
