import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { ApiError, hashToken } from './store.js';

const { Pool } = pg;
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const writeTransaction = 'BEGIN ISOLATION LEVEL READ COMMITTED';

const tallyOption = `
  SELECT COUNT(*) FROM ballots
  WHERE ballots.poll_id = options.poll_id AND ballots.option_id = options.id
`;

const adminPollsQuery = `
  SELECT polls.*,
    (SELECT jsonb_agg(jsonb_build_object('id', options.id, 'label', options.label, 'votes', (${tallyOption}))
      ORDER BY options.position) FROM options WHERE options.poll_id = polls.id) AS tally,
    (SELECT jsonb_build_object('issuedInvites', COUNT(*), 'usedInvites', COUNT(*) FILTER (WHERE used))
      FROM invites WHERE invites.poll_id = polls.id) AS invite_counts
  FROM polls WHERE ($1::uuid IS NULL OR polls.id = $1)
  ORDER BY polls.created_at DESC, polls.id DESC
`;

async function transaction(pool, begin, work) {
  const client = await pool.connect();
  let rollbackError;
  try {
    await client.query(begin);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (cause) {
      rollbackError = cause;
    }
    throw error;
  } finally {
    client.release(rollbackError);
  }
}

function createPool(connectionString, role, timeout) {
  const pool = new Pool({
    connectionString,
    application_name: `quorum-${role}`,
    connectionTimeoutMillis: timeout,
    statement_timeout: timeout,
    query_timeout: timeout + 500,
  });
  pool.on('error', () => console.warn(`Quorum lost an idle connection to PostgreSQL (${role}).`));
  return pool;
}

export async function openPostgresStore({ connectionString, replicaConnectionString }) {
  const schema = await readFile(new URL('./postgres-schema.sql', import.meta.url), 'utf8');
  const primary = createPool(connectionString, 'primary', 5000);
  const replica = replicaConnectionString ? createPool(replicaConnectionString, 'replica', 1000) : null;

  async function close() {
    await Promise.all([primary.end(), replica?.end()]);
  }

  try {
    await transaction(primary, writeTransaction, async client => {
      // Serialize concurrent app starts against the same PostgreSQL database.
      await client.query('SELECT pg_advisory_xact_lock(1569078428)');
      await client.query(schema);
    });
    return bindStore(primary, replica, close);
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

function pollNotFound() {
  return new ApiError(404, 'POLL_NOT_FOUND', 'This poll could not be found.');
}

async function getPoll(client, id, lock = '') {
  const sql = 'SELECT * FROM polls WHERE id = $1' + (lock ? ` FOR ${lock}` : '');
  const { rows: [poll] } = await client.query(sql, [id]);
  return poll;
}

async function requireInvite(client, id, tokenHash, { lock = false } = {}) {
  const sql = 'SELECT used FROM invites WHERE poll_id = $1 AND token_hash = $2' + (lock ? ' FOR UPDATE' : '');
  const { rows: [invite] } = await client.query(sql, [id, tokenHash]);
  if (!invite) throw new ApiError(401, 'INVALID_INVITE', 'A valid invite link is required for this poll.');
  return invite;
}

function requireOpenPoll(poll) {
  if (!poll) throw pollNotFound();
  if (poll.closed_at) throw new ApiError(409, 'POLL_CLOSED', 'This poll is closed.');
}

function pollView(poll, options) {
  return {
    id: poll.id,
    title: poll.title,
    description: poll.description,
    createdAt: poll.created_at.toISOString(),
    closedAt: poll.closed_at?.toISOString() ?? null,
    status: poll.closed_at ? 'closed' : 'open',
    options,
    results: null,
  };
}

function tallyView(options) {
  return { totalVotes: options.reduce((total, option) => total + option.votes, 0), options };
}

function adminView(poll) {
  const tally = poll.tally ?? [];
  return {
    ...pollView(poll, tally.map(({ id, label }) => ({ id, label }))),
    ...poll.invite_counts,
    results: tallyView(tally),
  };
}

async function readAdminPoll(client, id) {
  const { rows: [poll] } = await client.query(adminPollsQuery, [id]);
  if (!poll) throw pollNotFound();
  return adminView(poll);
}

async function closedTally(client, id, closedAt) {
  // The closure check and totals share a snapshot, including on a streaming standby.
  const { rows } = await client.query(`
    SELECT options.id, options.label, (${tallyOption}) AS votes
    FROM polls JOIN options ON options.poll_id = polls.id
    WHERE polls.id = $1 AND polls.closed_at = $2::timestamptz
    ORDER BY options.position
  `, [id, closedAt]);
  if (!rows.length) return null;
  return tallyView(rows.map(({ id: optionId, label, votes }) => ({ id: optionId, label, votes: Number(votes) })));
}

async function enqueueEvent(client, pollId, eventType, occurredAt) {
  await client.query(`
    INSERT INTO poll_outbox (event_id, poll_id, event_type, occurred_at)
    VALUES ($1, $2, $3, $4)
  `, [randomUUID(), pollId, eventType, occurredAt]);
}

function bindStore(primary, replica, close) {
  return {
    close,
    async health() {
      const { rows: [status] } = await primary.query(`
        SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off' AS writable
      `);
      if (!status.writable) throw new Error('PostgreSQL primary is read-only.');
    },
    async listPolls() {
      const { rows } = await primary.query(adminPollsQuery, [null]);
      return rows.map(adminView);
    },
    adminPoll(id) {
      return readAdminPoll(primary, id);
    },
    voterPoll(id, tokenHash, { includeResults = true } = {}) {
      return transaction(primary, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', async client => {
        const invite = await requireInvite(client, id, tokenHash);
        const poll = await getPoll(client, id);
        const { rows: options } = await client.query('SELECT id, label FROM options WHERE poll_id = $1 ORDER BY position', [id]);
        return {
          ...pollView(poll, options),
          results: includeResults && poll.closed_at ? await closedTally(client, id, poll.closed_at) : null,
          voteStatus: invite.used ? 'used' : 'available',
        };
      });
    },
    async readClosedResults(id, closedAt) {
      if (replica) {
        try {
          const results = await closedTally(replica, id, closedAt);
          if (results) return results;
        } catch {
          // A disconnected standby can be bypassed while its primary is healthy.
        }
      }
      const results = await closedTally(primary, id, closedAt);
      if (results) return results;
      throw new ApiError(503, 'RESULTS_UNAVAILABLE', 'Results are temporarily unavailable. Please try again.');
    },
    createPoll({ title, description, options }) {
      return transaction(primary, writeTransaction, async client => {
        const id = randomUUID();
        const { rows: [{ created_at }] } = await client.query(`
          INSERT INTO polls (id, title, description) VALUES ($1, $2, $3) RETURNING created_at
        `, [id, title, description]);
        await client.query(`
          INSERT INTO options (poll_id, id, label, position)
          SELECT $1, choice.id, choice.label, choice.position - 1
          FROM unnest($2::uuid[], $3::text[]) WITH ORDINALITY AS choice(id, label, position)
        `, [id, options.map(() => randomUUID()), options]);
        await enqueueEvent(client, id, 'poll.opened', created_at);
        return readAdminPoll(client, id);
      });
    },
    issueInvites(id, count) {
      return transaction(primary, writeTransaction, async client => {
        requireOpenPoll(await getPoll(client, id, 'SHARE'));
        const invites = Array.from({ length: count }, () => ({ token: randomBytes(32).toString('base64url') }));
        const hashes = invites.map(({ token }) => hashToken(token).toString('hex'));
        await client.query(`
          INSERT INTO invites (poll_id, token_hash)
          SELECT $1, decode(token_hash, 'hex') FROM unnest($2::text[]) AS data(token_hash)
        `, [id, hashes]);
        return invites;
      });
    },
    closePoll(id) {
      return transaction(primary, writeTransaction, async client => {
        const poll = await getPoll(client, id, 'UPDATE');
        if (!poll) throw pollNotFound();
        if (!poll.closed_at) {
          const { rows: [{ closed_at }] } = await client.query(
            'UPDATE polls SET closed_at = clock_timestamp() WHERE id = $1 RETURNING closed_at', [id],
          );
          await enqueueEvent(client, id, 'poll.closed', closed_at);
        }
        return readAdminPoll(client, id);
      });
    },
    castVote(id, optionId, tokenHash) {
      return transaction(primary, writeTransaction, async client => {
        // Different invites can vote in parallel while closure waits on the poll row.
        const poll = await getPoll(client, id, 'SHARE');
        const invite = await requireInvite(client, id, tokenHash, { lock: true });
        requireOpenPoll(poll);
        if (invite.used) throw new ApiError(409, 'ALREADY_VOTED', 'This invite has already been used to vote.');

        const validOptionId = typeof optionId === 'string' && optionId.length === 36 && uuid.test(optionId);
        const option = validOptionId && await client.query('SELECT 1 FROM options WHERE poll_id = $1 AND id = $2', [id, optionId]);
        if (!option || !option.rowCount) throw new ApiError(400, 'INVALID_OPTION', 'Choose an option from this poll.');

        await client.query('UPDATE invites SET used = TRUE WHERE poll_id = $1 AND token_hash = $2', [id, tokenHash]);
        await client.query('INSERT INTO ballots (poll_id, option_id) VALUES ($1, $2)', [id, optionId]);
      });
    },
  };
}
