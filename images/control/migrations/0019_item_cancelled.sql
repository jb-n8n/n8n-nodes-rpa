-- RPA Control schema, part 19: a work queue item cancelled while it waited, and the read of the oldest item that can be
-- handed out. Same rules as 0001 (one transaction, never edited).
--
-- An admin cancels an item that waits, new or deferred (control item cancel, POST /v1/admin/items/<id>/cancel;
-- src/queues.mjs). It becomes failed with the failure kind cancelled and is never handed out. An item a claimer holds
-- cannot be cancelled. The failure kind is the third a failed item can have, after business and system.
--
-- items_ready_idx: each queue's items that can be handed out now (new), by ready_at, since when each can be handed out
-- (0017). The metric rpa_queue_oldest_ready_seconds reads the first of each queue through it (src/metrics.mjs), one
-- row per queue however many items wait. It changes no order: a claim takes items by priority and id
-- (items_claim_idx), and ready_at decides between the queues of one thing fed, as before.
--
-- The check reads the table once, and the index is built once, under the migration's lock.
--
-- What the previous release's code sees: an index it never names, and a failed item with the failure kind cancelled,
-- which it shows as any failed item.

ALTER TABLE items
  DROP CONSTRAINT items_failure_kind_valid,
  ADD CONSTRAINT items_failure_kind_valid CHECK (failure_kind IN ('business', 'system', 'cancelled'));
CREATE INDEX items_ready_idx ON items (queue, ready_at) WHERE status = 'new';
