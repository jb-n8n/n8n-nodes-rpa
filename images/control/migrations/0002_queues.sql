-- RPA Control schema, part 2: work queues and their items. Same rules as 0001 (one transaction, never edited).
--
-- Statuses: new (can be claimed now), deferred (not before defer_until; a sweeper moves it to new when the time
-- comes), in_progress, done, failed, review, abandoned.
--
-- A new item never has a time: the sweeper clears defer_until when it moves an item to new
--   UPDATE items SET status = 'new', defer_until = NULL WHERE status = 'deferred' AND defer_until <= now()
-- (items_deferred_idx serves it), so an item with a time in the future can never be claimed early.
--
-- Claiming an item (the service's query) is
--   SELECT id FROM items WHERE queue = $1 AND status = 'new' ORDER BY priority DESC, id LIMIT 1 FOR UPDATE SKIP LOCKED
-- It has NO time filter on purpose: items with a time in the future are deferred, so they are not in items_claim_idx
-- and cost the claim nothing however many there are. items_claim_idx serves the query: the highest priority first,
-- the oldest first within a priority. A higher priority number is claimed sooner.

CREATE TABLE queues (
  name            text PRIMARY KEY,
  max_attempts    integer NOT NULL DEFAULT 3,
  visibility_s    integer NOT NULL DEFAULT 600,
  retention_days  integer NOT NULL DEFAULT 30,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT queues_name_valid CHECK (char_length(name) BETWEEN 1 AND 128),
  CONSTRAINT queues_max_attempts_positive CHECK (max_attempts >= 1),
  CONSTRAINT queues_visibility_positive CHECK (visibility_s >= 1),
  CONSTRAINT queues_retention_positive CHECK (retention_days >= 1)
);

CREATE TABLE items (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Queue names never change and a name is never reused for another queue: client_keys.queues holds names with no
  -- foreign key, so a rename or a reused name would move access. Hence RESTRICT on update and on delete.
  queue         text NOT NULL REFERENCES queues (name) ON UPDATE RESTRICT ON DELETE RESTRICT,
  reference     text,
  payload       jsonb NOT NULL DEFAULT '{}',
  priority      integer NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'new',
  attempts      integer NOT NULL DEFAULT 0,
  defer_until   timestamptz,
  deadline      timestamptz,
  lock_token    uuid,
  locked_until  timestamptz,
  result        jsonb,
  error         text,
  failure_kind  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT items_status_valid CHECK (status IN ('new', 'deferred', 'in_progress', 'done', 'failed', 'review', 'abandoned')),
  CONSTRAINT items_reference_valid CHECK (reference IS NULL OR char_length(reference) BETWEEN 1 AND 256),
  CONSTRAINT items_attempts_nonnegative CHECK (attempts >= 0),
  CONSTRAINT items_deferred_has_time CHECK (status <> 'deferred' OR defer_until IS NOT NULL),
  CONSTRAINT items_new_has_no_time CHECK (status <> 'new' OR defer_until IS NULL),
  -- A claimed item always has the token and the time its lock runs out.
  CONSTRAINT items_claimed_has_lock CHECK (status <> 'in_progress' OR (lock_token IS NOT NULL AND locked_until IS NOT NULL)),
  CONSTRAINT items_failure_kind_valid CHECK (failure_kind IN ('business', 'system')),
  CONSTRAINT items_failure_kind_status CHECK (failure_kind IS NULL OR status IN ('failed', 'review', 'abandoned')),
  -- octet_length of the text form, not pg_column_size (which measures the stored, possibly compressed size).
  CONSTRAINT items_payload_size CHECK (octet_length(payload::text) <= 262144),
  CONSTRAINT items_result_size CHECK (result IS NULL OR octet_length(result::text) <= 262144),
  CONSTRAINT items_error_size CHECK (error IS NULL OR char_length(error) <= 8192)
);
-- Items are updated on every claim and finish: leave room on the page, and vacuum early.
ALTER TABLE items SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
CREATE UNIQUE INDEX items_queue_reference_key ON items (queue, reference) WHERE reference IS NOT NULL;
CREATE INDEX items_claim_idx ON items (queue, priority DESC, id) WHERE status = 'new';
-- The sweeper moves deferred items whose time has come to new.
CREATE INDEX items_deferred_idx ON items (defer_until) WHERE status = 'deferred';
-- Return items whose lock ran out to new, and abandon items past their deadline.
CREATE INDEX items_lock_expiry_idx ON items (locked_until) WHERE status = 'in_progress';
CREATE INDEX items_deadline_idx ON items (deadline) WHERE deadline IS NOT NULL AND status IN ('new', 'deferred', 'in_progress');
-- The console lists items by status; retention deletes finished items by age.
CREATE INDEX items_queue_status_idx ON items (queue, status, id);
CREATE INDEX items_retention_idx ON items (queue, updated_at) WHERE status IN ('done', 'failed', 'abandoned');
