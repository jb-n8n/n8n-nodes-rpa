-- RPA Control schema, part 10: audit keys, the client keys that post audit events (POST /v1/audit). Same rules as 0001
-- (one transaction, never edited).
--
-- A client key is either for pools and queues or for audit events, never both: an audit key (audit = true) reaches no
-- pool and no queue, so the scope checks of the worker leg, the machine list and the queues refuse it as they refuse
-- any pool or queue a key does not name, and the service refuses it there by name as well. A key for pools or queues
-- is refused on /v1/audit. Which kind a key is never changes after it is made.
--
-- audit_outbox_undelivered_source_idx serves the delivery lanes (one per source, audit.mjs: the sources with events
-- waiting, and each one's oldest events by seq) and counts the events of one sender that wait for delivery: the
-- service refuses an audit key's post (429) while too many of its events wait, so one key cannot fill the database
-- while the receiver is down. Events posted with an audit key are stored under the source rpa-node:<key id>, so the source, instance and seq
-- an event is stored once by are the key's own: another key cannot take its numbers first.
--
-- What the previous release's code sees: a column it does not read (a key made with it is an audit key, which that
-- code takes as a key that reaches nothing, and it has no /v1/audit) and an index.

ALTER TABLE client_keys ADD COLUMN audit boolean NOT NULL DEFAULT false;

ALTER TABLE client_keys
  ADD CONSTRAINT client_keys_audit_alone CHECK (NOT audit OR (cardinality(pools) = 0 AND cardinality(queues) = 0));

CREATE FUNCTION client_keys_audit_kept() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.audit IS DISTINCT FROM OLD.audit THEN
    RAISE EXCEPTION 'whether a client key is an audit key cannot be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER client_keys_audit_kept BEFORE UPDATE ON client_keys FOR EACH ROW EXECUTE FUNCTION client_keys_audit_kept();

CREATE INDEX audit_outbox_undelivered_source_idx ON audit_outbox (source, seq) WHERE delivered_at IS NULL AND abandoned_at IS NULL;
