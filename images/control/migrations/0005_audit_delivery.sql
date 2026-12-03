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
-- The guard of 0001 kept an event's content and an undelivered row, but the delivery marks could be rewritten: the
-- runtime role could mark an event delivered long ago and delete it at once, delete an abandoned event, or clear or
-- move a mark. From here:
--   delivered_at and abandoned_at are set once, from NULL, to the time of the transaction (now()), and never changed
--   or cleared after; a row with one of them never gets the other;
--   a row is deleted only when delivered (not abandoned) and both it and its delivery are at least a day old, the
--   least RPA_CONTROL_AUDIT_RETENTION_DAYS allows, so a stray DELETE cannot take a fresh row; an abandoned row is kept
--   for good;
--   an UPDATE may change only those marks and the retry bookkeeping (attempts, next_attempt_at, last_error,
--   failing_since);
--   TRUNCATE is refused.
-- This stops mistakes and a compromised service process (the runtime role cannot alter or disable a trigger) from
-- dropping events quietly. The table's owner or a superuser can still turn the guard off: the SIEM's copy is the
-- record of truth.
--
-- What the previous release's code sees: a new table it does not use, a new nullable column it does not write, an index,
-- and the stricter guard (that code writes no delivery mark and deletes no audit event).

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
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'the audit outbox cannot be truncated' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.delivered_at IS NULL OR OLD.abandoned_at IS NOT NULL THEN
      RAISE EXCEPTION 'an undelivered audit event cannot be deleted' USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.delivered_at > now() - interval '1 day' OR OLD.created_at > now() - interval '1 day' THEN
      RAISE EXCEPTION 'a delivered audit event is kept for at least a day' USING ERRCODE = 'restrict_violation';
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
  IF NEW.delivered_at IS DISTINCT FROM OLD.delivered_at THEN
    IF OLD.delivered_at IS NOT NULL THEN
      RAISE EXCEPTION 'the delivery mark of an audit event cannot be changed' USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.abandoned_at IS NOT NULL THEN
      RAISE EXCEPTION 'an abandoned audit event cannot be marked delivered' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.delivered_at <> now() THEN
      RAISE EXCEPTION 'an audit delivery mark is the time of its transaction' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF NEW.abandoned_at IS DISTINCT FROM OLD.abandoned_at THEN
    IF OLD.abandoned_at IS NOT NULL THEN
      RAISE EXCEPTION 'the abandoned mark of an audit event cannot be changed' USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.delivered_at IS NOT NULL THEN
      RAISE EXCEPTION 'a delivered audit event cannot be marked abandoned' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.abandoned_at <> now() THEN
      RAISE EXCEPTION 'an audit abandoned mark is the time of its transaction' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER audit_outbox_guard_truncate BEFORE TRUNCATE ON audit_outbox FOR EACH STATEMENT EXECUTE FUNCTION audit_outbox_guard();
