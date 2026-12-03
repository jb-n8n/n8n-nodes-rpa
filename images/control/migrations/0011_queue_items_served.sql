-- RPA Control schema, part 11: work queue items as the queue routes keep them (src/queues.mjs). Same rules as 0001 (one
-- transaction, never edited).
--
-- A lock that runs out puts an item in review, never back to new, so the status abandoned and the item's deadline,
-- which nothing ever wrote, are gone, with the deadline's index.
--
-- An item keeps the lock token of its last claim after it is completed, with the outcome the claimer reported
-- (outcome: done, business or system), until it is claimed again or deleted: a repeat of that complete is answered
-- from them and applied once. An item in review with a token and no outcome is one whose lock ran out.
--
-- claimed_by (the client key's id) and watcher name who holds an item in progress: a claim counts that key's and
-- watcher's items in progress through items_watcher_idx, under a transaction-level advisory lock on the pair, so two
-- claims of one watcher at once never hand out more than its limit together.
--
-- A queue's lock (visibility_s) is the most one claim or extend is granted: 3,600 seconds unless set otherwise, 30 to
-- 3,600 (the protocol's lock range; every value the previous default could have written, 600, is in it). What a claim
-- asks is the worker's choice within that.

DROP INDEX items_deadline_idx;
ALTER TABLE items DROP COLUMN deadline;

ALTER TABLE items
  DROP CONSTRAINT items_status_valid,
  ADD CONSTRAINT items_status_valid CHECK (status IN ('new', 'deferred', 'in_progress', 'done', 'failed', 'review')),
  DROP CONSTRAINT items_failure_kind_status,
  ADD CONSTRAINT items_failure_kind_status CHECK (failure_kind IS NULL OR status IN ('failed', 'review'));

DROP INDEX items_retention_idx;
CREATE INDEX items_retention_idx ON items (queue, updated_at) WHERE status IN ('done', 'failed');

ALTER TABLE items
  ADD COLUMN outcome text,
  ADD COLUMN claimed_by uuid,
  ADD COLUMN watcher text,
  ADD CONSTRAINT items_outcome_valid CHECK (outcome IN ('done', 'business', 'system')),
  ADD CONSTRAINT items_watcher_valid CHECK (watcher IS NULL OR char_length(watcher) BETWEEN 1 AND 128),
  -- An item in progress always names its claimer, so the limit counts it.
  ADD CONSTRAINT items_claimed_has_claimer CHECK (status <> 'in_progress' OR (claimed_by IS NOT NULL AND watcher IS NOT NULL));
CREATE INDEX items_watcher_idx ON items (claimed_by, watcher) WHERE status = 'in_progress';

ALTER TABLE queues
  ALTER COLUMN visibility_s SET DEFAULT 3600,
  DROP CONSTRAINT queues_visibility_positive,
  ADD CONSTRAINT queues_visibility_range CHECK (visibility_s BETWEEN 30 AND 3600);
