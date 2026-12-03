-- RPA Control schema, part 5: what the delivery of the audit outbox needs. Same rules as 0001 (one transaction, never
-- edited).
--
-- audit_sequences numbers the events RPA Control writes itself, per source and source instance (a random UUID per
-- process start), from 0 without a gap. The service takes the next number with an upsert on its row inside the
-- transaction that writes the event, as the last statement of that transaction: the row lock holds the next writer of
-- the same instance until this one commits or rolls back, so a rolled-back change gives its number back and the numbers
-- that reach the outbox are contiguous, in commit order. Events posted by others (the audit intake) carry their own
-- numbers and do not use this table.
--
-- failing_since is when delivery started failing while the event waited (its own batch, or the batch ahead of it, which
-- holds it back); a successful delivery clears it on the events still waiting. The 7 days after which an event is given
-- up count from it, so events stored while no endpoint was configured, or behind a long backlog that is moving, are
-- not given up.
--
-- audit_outbox_undelivered_seq_idx lets delivery take the oldest undelivered events by seq without walking delivered
-- ones.
--
-- The guard of 0001 let any finished row be deleted. From here only a delivered row can be: an event given up after 7
-- days (abandoned_at) is kept for good, so nothing that never reached the receiver leaves the database.
--
-- What the previous release's code sees: a new table it does not use, a new nullable column it does not write, an index,
-- and a guard that refuses deleting an abandoned event (that code deletes no audit event).

CREATE TABLE audit_sequences (
  source           text NOT NULL,
  source_instance  uuid NOT NULL,
  next_seq         bigint NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, source_instance),
  CONSTRAINT audit_sequences_source_valid CHECK (char_length(source) BETWEEN 1 AND 256),
  CONSTRAINT audit_sequences_next_seq_positive CHECK (next_seq >= 1)
);

ALTER TABLE audit_outbox ADD COLUMN failing_since timestamptz;

CREATE INDEX audit_outbox_undelivered_seq_idx ON audit_outbox (seq) WHERE delivered_at IS NULL AND abandoned_at IS NULL;

CREATE OR REPLACE FUNCTION audit_outbox_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.delivered_at IS NULL THEN
      RAISE EXCEPTION 'an undelivered audit event cannot be deleted' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.seq IS DISTINCT FROM OLD.seq
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.source_instance IS DISTINCT FROM OLD.source_instance
     OR NEW.source_seq IS DISTINCT FROM OLD.source_seq
     OR NEW.event IS DISTINCT FROM OLD.event
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'an audit event cannot be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
