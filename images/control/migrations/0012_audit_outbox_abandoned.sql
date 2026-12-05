-- RPA Control schema, part 12: counting the abandoned audit events without reading the rest of the outbox. Same rules
-- as 0001 (one transaction, never edited).
--
-- An abandoned event (abandoned_at set: not delivered within its days of retries) is kept for good, and so is every
-- event while no audit address is set, so the outbox can grow for as long as RPA Control runs. The metrics scrape
-- (src/metrics.mjs) and `control audit` (src/audit.mjs) read it often or by hand, so each of their reads goes through a
-- partial index that holds only the rows it counts: the events waiting for delivery through those of 0001, 0005 and
-- 0010 (delivered_at IS NULL AND abandoned_at IS NULL), the abandoned ones through audit_outbox_abandoned_idx here. No
-- read of theirs walks the delivered events.
--
-- What the previous release's code sees: an index it does not use.

CREATE INDEX audit_outbox_abandoned_idx ON audit_outbox (abandoned_at) WHERE abandoned_at IS NOT NULL;
