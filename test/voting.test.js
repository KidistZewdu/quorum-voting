import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createApp } from '../src/app.js';

const ADMIN_KEY = 'quorum-integration-admin-key';
const POLL = {
  title: 'Where should we meet?',
  description: 'Choose a place for the next team meetup.',
  options: ['Library', 'Park', 'Community center'],
};

async function createFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'quorum-test-'));
  const servers = new Set();

  async function stop() {
    await Promise.all([...servers].map(async (server) => {
      const closed = once(server, 'close');
      server.close();
      await closed;
      servers.delete(server);
    }));
  }

  t.after(async () => {
    await stop();
    await rm(directory, { recursive: true, force: true });
  });

  async function start() {
    const server = createApp({ dbPath: join(directory, 'test.sqlite'), adminKey: ADMIN_KEY });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    servers.add(server);
    const origin = `http://127.0.0.1:${server.address().port}`;

    return async (path, { key, body, rawBody, contentType = 'application/json' } = {}) => {
      const headers = new Headers();
      if (key !== undefined) headers.set('Authorization', `Bearer ${key}`);
      const payload = body === undefined ? rawBody : JSON.stringify(body);
      if (payload !== undefined) headers.set('Content-Type', contentType);

      const response = await fetch(new URL(path, origin), {
        method: payload === undefined ? 'GET' : 'POST',
        headers,
        body: payload,
        signal: AbortSignal.timeout(5_000),
      });

      assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return { status: response.status, body: await response.json() };
    };
  }

  return { start, stop };
}

function expectStatus(response, status) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
}

function expectError(response, status, code) {
  const { error } = expectStatus(response, status);
  assert.equal(typeof error.code, 'string');
  assert.equal(typeof error.message, 'string');
  assert.ok(error.message.trim().length > 0);
  if (code) assert.equal(error.code, code);
}

function admin(request, path, body) {
  return request(`/api/admin/polls${path}`, { key: ADMIN_KEY, body });
}

async function createPoll(request, details = POLL) {
  const { poll } = expectStatus(await admin(request, '', details), 201);
  return poll;
}

async function issueInvites(request, pollId, count) {
  const { invites } = expectStatus(await admin(request, `/${pollId}/invites`, { count }), 201);
  assert.equal(invites.length, count);
  assert.equal(new Set(invites.map(({ token }) => token)).size, count);
  for (const { token } of invites) {
    assert.equal(typeof token, 'string');
    assert.ok(token.length > 0);
  }
  return invites.map(({ token }) => token);
}

test('admin credentials and poll invites grant only their intended access', async (t) => {
  const fixture = await createFixture(t);
  const request = await fixture.start();

  assert.deepEqual(expectStatus(await request('/api/health'), 200), { status: 'ok' });
  expectError(await request('/api/admin/polls'), 401);
  expectError(await request('/api/admin/polls', { key: 'incorrect-quorum-admin-key', body: POLL }), 401);
  assert.deepEqual(expectStatus(await admin(request, ''), 200), { polls: [] });

  const firstPoll = await createPoll(request);
  const secondPoll = await createPoll(request, { ...POLL, title: 'Backup venue' });
  const [invite] = await issueInvites(request, firstPoll.id, 1);
  const firstPath = `/api/polls/${firstPoll.id}`;
  const secondPath = `/api/polls/${secondPoll.id}`;

  expectError(await request(firstPath), 401);
  expectError(await request(firstPath, { key: ADMIN_KEY }), 401);
  expectError(await request(secondPath, { key: invite }), 401);
  expectError(await request('/api/admin/polls', { key: invite }), 401);
  expectError(await request(`/api/admin/polls/${firstPoll.id}/close`, { key: invite, body: {} }), 401);
  expectError(await request(`${secondPath}/votes`, { key: invite, body: { optionId: secondPoll.options[0].id } }), 401);

  const { poll } = expectStatus(await request(firstPath, { key: invite }), 200);
  assert.equal(poll.id, firstPoll.id);
  assert.equal(poll.voteStatus, 'available');
  assert.equal(poll.results, null);
  assert.equal(poll.issuedInvites, undefined);
  assert.equal(poll.usedInvites, undefined);
  assert.deepEqual(poll.options, firstPoll.options.map(({ id, label }) => ({ id, label })));
});

test('invalid input leaves the polls, invites and ballots unchanged', async (t) => {
  const fixture = await createFixture(t);
  const request = await fixture.start();
  const key = ADMIN_KEY;

  expectError(await admin(request, '', { ...POLL, title: '  ' }), 400);
  expectError(await admin(request, '', { ...POLL, options: ['One choice'] }), 400);
  expectError(await admin(request, '', { ...POLL, options: ['Library', 42] }), 400);
  expectError(await admin(request, '', { ...POLL, description: 'Line\0break' }), 400, 'INVALID_POLL');
  expectError(await admin(request, '', { ...POLL, options: ['Café', ' cafe\u0301 '] }), 400, 'INVALID_POLL');
  expectError(await request('/api/admin/polls', { key, rawBody: 'text', contentType: 'text/plain' }), 415, 'JSON_REQUIRED');
  expectError(await request('/api/admin/polls', { key, rawBody: '{' }), 400, 'INVALID_JSON');
  expectError(await request('/api/admin/polls', { key, rawBody: ' '.repeat(17 * 1024) }), 413, 'BODY_TOO_LARGE');
  assert.deepEqual(expectStatus(await admin(request, ''), 200), { polls: [] });

  const poll = await createPoll(request);
  const differentPoll = await createPoll(request, { ...POLL, title: 'Separate poll' });
  expectError(await admin(request, `/${poll.id}/invites`, { count: 0 }), 400);
  expectError(await admin(request, `/${poll.id}/invites`, { count: 1.5 }), 400);
  expectError(await admin(request, `/${poll.id}/invites`, { count: 101 }), 400);
  const { poll: beforeIssue } = expectStatus(await admin(request, `/${poll.id}`), 200);
  assert.equal(beforeIssue.issuedInvites, 0);

  const [invite] = await issueInvites(request, poll.id, 1);
  const path = `/api/polls/${poll.id}`;
  expectError(await request(`${path}/votes`, { key: invite, body: {} }), 400);
  expectError(await request(`${path}/votes`, { key: invite, body: { optionId: differentPoll.options[0].id } }), 400);
  const { poll: voterPoll } = expectStatus(await request(path, { key: invite }), 200);
  const { poll: adminPoll } = expectStatus(await admin(request, `/${poll.id}`), 200);
  assert.equal(voterPoll.voteStatus, 'available');
  assert.equal(adminPoll.issuedInvites, 1);
  assert.equal(adminPoll.usedInvites, 0);
  assert.equal(adminPoll.results.totalVotes, 0);
});

test('concurrent submissions count once, and closing and restarting preserve final results', async (t) => {
  const fixture = await createFixture(t);
  const request = await fixture.start();
  const poll = await createPoll(request);
  assert.equal(poll.status, 'open');
  assert.equal(poll.closedAt, null);
  assert.ok(Number.isFinite(Date.parse(poll.createdAt)));
  assert.deepEqual(poll.options.map(({ label }) => label), POLL.options);
  const [library, park, center] = poll.options;

  const [firstInvite, secondInvite, unusedInvite] = await issueInvites(request, poll.id, 3);
  const path = `/api/polls/${poll.id}`;
  const responses = await Promise.all(Array.from({ length: 10 }, () =>
    request(`${path}/votes`, { key: firstInvite, body: { optionId: library.id } })
  ));

  const accepted = responses.filter(({ status }) => status === 201);
  assert.equal(accepted.length, 1);
  assert.deepEqual(accepted[0].body, { accepted: true });
  for (const response of responses.filter(({ status }) => status !== 201)) {
    expectError(response, 409, 'ALREADY_VOTED');
  }

  expectError(await request(`${path}/votes`, { key: firstInvite, body: { optionId: park.id } }), 409, 'ALREADY_VOTED');
  expectStatus(await request(`${path}/votes`, { key: secondInvite, body: { optionId: park.id } }), 201);
  const { poll: voterView } = expectStatus(await request(path, { key: firstInvite }), 200);
  assert.equal(voterView.voteStatus, 'used');
  assert.equal(voterView.results, null);

  const expectedResults = {
    totalVotes: 2,
    options: [{ ...library, votes: 1 }, { ...park, votes: 1 }, { ...center, votes: 0 }],
  };
  const { poll: adminView } = expectStatus(await admin(request, `/${poll.id}`), 200);
  assert.equal(adminView.issuedInvites, 3);
  assert.equal(adminView.usedInvites, 2);
  assert.deepEqual(adminView.results, expectedResults);

  const { poll: closedPoll } = expectStatus(await admin(request, `/${poll.id}/close`, {}), 200);
  assert.equal(closedPoll.status, 'closed');
  assert.ok(Number.isFinite(Date.parse(closedPoll.closedAt)));
  assert.deepEqual(expectStatus(await admin(request, `/${poll.id}/close`, {}), 200).poll, closedPoll);
  expectError(await admin(request, `/${poll.id}/invites`, { count: 1 }), 409, 'POLL_CLOSED');
  expectError(await request(`${path}/votes`, { key: unusedInvite, body: { optionId: center.id } }), 409, 'POLL_CLOSED');
  const { poll: closedVoterView } = expectStatus(await request(path, { key: unusedInvite }), 200);
  assert.deepEqual(closedVoterView.results, expectedResults);

  await fixture.stop();
  const restarted = await fixture.start();
  assert.deepEqual(expectStatus(await admin(restarted, ''), 200).polls, [closedPoll]);
  const { poll: persistedVoterView } = expectStatus(await restarted(path, { key: firstInvite }), 200);
  assert.equal(persistedVoterView.voteStatus, 'used');
  assert.deepEqual(persistedVoterView.results, expectedResults);
  expectError(await restarted(`${path}/votes`, { key: unusedInvite, body: { optionId: center.id } }), 409, 'POLL_CLOSED');
});

test('closing a poll and submitting a ballot through separate app instances agree on the final count', async (t) => {
  const fixture = await createFixture(t);
  const organizer = await fixture.start();
  const voter = await fixture.start();
  const poll = await createPoll(organizer);
  const [invite] = await issueInvites(organizer, poll.id, 1);
  const path = `/api/polls/${poll.id}`;

  const [submission, closing] = await Promise.all([
    voter(`${path}/votes`, { key: invite, body: { optionId: poll.options[0].id } }),
    admin(organizer, `/${poll.id}/close`, {}),
  ]);

  const accepted = submission.status === 201;
  if (accepted) {
    assert.deepEqual(submission.body, { accepted: true });
  } else {
    expectError(submission, 409, 'POLL_CLOSED');
  }

  const { poll: closedPoll } = expectStatus(closing, 200);
  assert.equal(closedPoll.status, 'closed');
  assert.equal(closedPoll.results.totalVotes, Number(accepted));
  assert.equal(closedPoll.usedInvites, Number(accepted));
  const { poll: voterView } = expectStatus(await voter(path, { key: invite }), 200);
  assert.equal(voterView.voteStatus, accepted ? 'used' : 'available');
  assert.deepEqual(voterView.results, closedPoll.results);
});

test('the startup command explains an occupied port and exits', async (t) => {
  const occupied = createServer().listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  await once(occupied, 'listening');

  const serverPath = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      ADMIN_KEY,
      DB_PATH: ':memory:',
      HOST: '127.0.0.1',
      PORT: String(occupied.address().port),
    },
    signal: AbortSignal.timeout(5_000),
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let errorOutput = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { errorOutput += chunk; });
  const [exitCode] = await once(child, 'close');
  assert.equal(exitCode, 1);
  assert.match(errorOutput, /Could not start Quorum\. .*EADDRINUSE/);
});
