import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function hashToken(token) {
  return createHash('sha256').update(token).digest();
}

export function openStore(dbPath) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { timeout: 5000 });

  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS polls (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        created_at TEXT NOT NULL,
        closed_at TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS options (
        poll_id TEXT NOT NULL REFERENCES polls(id),
        id TEXT NOT NULL,
        label TEXT NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY (poll_id, id),
        UNIQUE (poll_id, position)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS invites (
        poll_id TEXT NOT NULL REFERENCES polls(id),
        token_hash BLOB NOT NULL,
        used INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1)),
        PRIMARY KEY (poll_id, token_hash)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS ballots (
        poll_id TEXT NOT NULL,
        option_id TEXT NOT NULL,
        FOREIGN KEY (poll_id, option_id) REFERENCES options(poll_id, id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS ballots_poll_option ON ballots(poll_id, option_id);
    `);
    return bindStore(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

function bindStore(db) {
  const getPoll = db.prepare('SELECT * FROM polls WHERE id = ?');
  const listPolls = db.prepare('SELECT * FROM polls ORDER BY created_at DESC, rowid DESC');
  const insertPoll = db.prepare('INSERT INTO polls (id, title, description, created_at) VALUES (?, ?, ?, ?)');
  const closePoll = db.prepare('UPDATE polls SET closed_at = ? WHERE id = ? AND closed_at IS NULL');
  const insertOption = db.prepare('INSERT INTO options (poll_id, id, label, position) VALUES (?, ?, ?, ?)');
  const getOption = db.prepare('SELECT 1 FROM options WHERE poll_id = ? AND id = ?');
  const listOptions = db.prepare('SELECT id, label FROM options WHERE poll_id = ? ORDER BY position');
  const insertInvite = db.prepare('INSERT INTO invites (poll_id, token_hash) VALUES (?, ?)');
  const getInvite = db.prepare('SELECT used FROM invites WHERE poll_id = ? AND token_hash = ?');
  const useInvite = db.prepare('UPDATE invites SET used = 1 WHERE poll_id = ? AND token_hash = ?');
  const insertBallot = db.prepare('INSERT INTO ballots (poll_id, option_id) VALUES (?, ?)');
  const countInvites = db.prepare(`
    SELECT COUNT(*) AS issuedInvites, COUNT(CASE WHEN used = 1 THEN 1 END) AS usedInvites
    FROM invites WHERE poll_id = ?
  `);
  const countBallots = db.prepare(`
    SELECT options.id, options.label, COUNT(ballots.option_id) AS votes
    FROM options
    LEFT JOIN ballots ON ballots.poll_id = options.poll_id AND ballots.option_id = options.id
    WHERE options.poll_id = ?
    GROUP BY options.poll_id, options.id
    ORDER BY options.position
  `);

  function transaction(mode, work) {
    db.exec(mode);
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  function requirePoll(id) {
    const poll = getPoll.get(id);
    if (!poll) throw new ApiError(404, 'POLL_NOT_FOUND', 'This poll could not be found.');
    return poll;
  }

  function requireOpenPoll(id) {
    if (requirePoll(id).closed_at) {
      throw new ApiError(409, 'POLL_CLOSED', 'This poll is closed.');
    }
  }

  function requireInvite(id, tokenHash) {
    const invite = tokenHash && getInvite.get(id, tokenHash);
    if (!invite) throw new ApiError(401, 'INVALID_INVITE', 'A valid invite link is required for this poll.');
    return invite;
  }

  function pollView(row, { admin = false, invite } = {}) {
    const poll = {
      id: row.id,
      title: row.title,
      description: row.description,
      createdAt: row.created_at,
      closedAt: row.closed_at,
      status: row.closed_at ? 'closed' : 'open',
      options: listOptions.all(row.id),
      results: null,
    };

    if (admin || row.closed_at) {
      const options = countBallots.all(row.id);
      poll.results = { totalVotes: options.reduce((total, option) => total + option.votes, 0), options };
    }
    if (admin) Object.assign(poll, countInvites.get(row.id));
    if (invite) poll.voteStatus = invite.used ? 'used' : 'available';
    return poll;
  }

  return {
    close() {
      db.close();
    },
    listPolls() {
      return transaction('BEGIN', () => listPolls.all().map(row => pollView(row, { admin: true })));
    },
    adminPoll(id) {
      return transaction('BEGIN', () => pollView(requirePoll(id), { admin: true }));
    },
    voterPoll(id, tokenHash) {
      return transaction('BEGIN', () => {
        const invite = requireInvite(id, tokenHash);
        return pollView(requirePoll(id), { invite });
      });
    },
    createPoll({ title, description, options }) {
      return transaction('BEGIN IMMEDIATE', () => {
        const id = randomUUID();
        insertPoll.run(id, title, description, new Date().toISOString());
        options.forEach((label, position) => insertOption.run(id, randomUUID(), label, position));
        return pollView(requirePoll(id), { admin: true });
      });
    },
    issueInvites(id, count) {
      return transaction('BEGIN IMMEDIATE', () => {
        requireOpenPoll(id);
        return Array.from({ length: count }, () => {
          const token = randomBytes(32).toString('base64url');
          insertInvite.run(id, hashToken(token));
          return { token };
        });
      });
    },
    closePoll(id) {
      return transaction('BEGIN IMMEDIATE', () => {
        requirePoll(id);
        closePoll.run(new Date().toISOString(), id);
        return pollView(requirePoll(id), { admin: true });
      });
    },
    castVote(id, optionId, tokenHash) {
      transaction('BEGIN IMMEDIATE', () => {
        const invite = requireInvite(id, tokenHash);
        requireOpenPoll(id);
        if (invite.used) throw new ApiError(409, 'ALREADY_VOTED', 'This invite has already been used to vote.');
        if (!getOption.get(id, optionId)) throw new ApiError(400, 'INVALID_OPTION', 'Choose an option from this poll.');

        // Store the selection without an invite reference. Commit both changes together.
        useInvite.run(id, tokenHash);
        insertBallot.run(id, optionId);
      });
    },
  };
}
