CREATE TABLE IF NOT EXISTS polls (
  id UUID PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  closed_at TIMESTAMPTZ(3)
);

CREATE TABLE IF NOT EXISTS options (
  poll_id UUID NOT NULL REFERENCES polls(id),
  id UUID NOT NULL,
  label TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (poll_id, id),
  UNIQUE (poll_id, position)
);

CREATE TABLE IF NOT EXISTS invites (
  poll_id UUID NOT NULL REFERENCES polls(id),
  token_hash BYTEA NOT NULL CHECK (octet_length(token_hash) = 32),
  used BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (poll_id, token_hash)
);

CREATE TABLE IF NOT EXISTS ballots (
  poll_id UUID NOT NULL,
  option_id UUID NOT NULL,
  FOREIGN KEY (poll_id, option_id) REFERENCES options(poll_id, id)
);

CREATE INDEX IF NOT EXISTS ballots_poll_option ON ballots(poll_id, option_id);

CREATE TABLE IF NOT EXISTS poll_outbox (
  sequence BIGSERIAL PRIMARY KEY,
  event_id UUID UNIQUE NOT NULL,
  poll_id UUID NOT NULL REFERENCES polls(id),
  event_type TEXT NOT NULL CHECK (event_type IN ('poll.opened', 'poll.closed')),
  occurred_at TIMESTAMPTZ(3) NOT NULL,
  published_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS poll_outbox_unpublished ON poll_outbox(sequence) WHERE published_at IS NULL;
