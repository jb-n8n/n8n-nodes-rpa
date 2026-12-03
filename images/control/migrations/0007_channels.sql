-- RPA Control schema, part 7: the records of resumable data channels. Same rules as 0001 (one transaction, never
-- edited).
--
-- A row is RPA Control's own record of a data channel it opened as resumable: the channel id, the machine it was
-- opened on and the client key that opened it. A resume (GET /v1/connect?resume=<channel>) is routed by this row, only
-- for the same client key, never by what a machine's heartbeat or a worker claims; a heartbeat that names a channel is
-- compared with it. The row is written when the channel opens and deleted when it ends, so the replica that leads
-- after a failover routes a resume by it. lease_until is how long the row is kept: the service moves it forward while
-- the channel is joined and deletes the rows past it (src/channel-records.mjs).
--
-- The row never holds the channel secret: RPA Control makes it, hands it to the machine and the worker once, and keeps
-- it nowhere. There is no column for it.
--
-- A row goes with its machine and its client key (ON DELETE CASCADE): a deleted machine or key has no channel to
-- resume. channels_lease_until_idx serves the sweep of rows past their lease, channels_machine_id_idx the read of a
-- machine's rows at its sign-in and the cascade.
--
-- What the previous release's code sees: a new table it does not use.

CREATE TABLE channels (
  id             text PRIMARY KEY,
  machine_id     uuid NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
  client_key_id  uuid NOT NULL REFERENCES client_keys (id) ON DELETE CASCADE,
  opened_at      timestamptz NOT NULL DEFAULT now(),
  lease_until    timestamptz NOT NULL,
  CONSTRAINT channels_id_valid CHECK (id ~ '^[0-9a-f]{32}$'),
  CONSTRAINT channels_lease_after_open CHECK (lease_until > opened_at)
);
CREATE INDEX channels_machine_id_idx ON channels (machine_id);
CREATE INDEX channels_lease_until_idx ON channels (lease_until);
