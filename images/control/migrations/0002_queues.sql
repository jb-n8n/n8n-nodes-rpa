-- RPA Control schema, part 2: work queues and their items. Same rules as 0001 (one transaction, never edited).
--
-- Claiming an item (the service's query) is
--   SELECT id FROM items
--    WHERE queue = $1 AND status = 'new' AND defer_until <= now()
--    ORDER BY priority DESC, id
--    LIMIT 1 FOR UPDATE SKIP LOCKED
-- and items_claim_idx serves it: the highest priority first, the oldest first within a priority. A higher priority
-- number is claimed sooner.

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
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  queue        text NOT NULL REFERENCES queues (name) ON UPDATE CASCADE ON DELETE RESTRICT,
  reference    text,
  payload      jsonb NOT NULL DEFAULT '{}',
  priority     integer NOT NULL DEFAULT 0,
  status       text NOT NULL DEFAULT 'new',
  attempts     integer NOT NULL DEFAULT 0,
  defer_until  timestamptz NOT NULL DEFAULT now(),
  deadline     timestamptz,
  lock_token   uuid,
  locked_until timestamptz,
  result       jsonb,
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT items_status_valid CHECK (status IN ('new', 'in_progress', 'done', 'failed', 'review', 'abandoned')),
  CONSTRAINT items_reference_valid CHECK (reference IS NULL OR char_length(reference) BETWEEN 1 AND 256),
  CONSTRAINT items_attempts_nonnegative CHECK (attempts >= 0),
  -- A claimed item always has the token and the time its lock runs out.
  CONSTRAINT items_claimed_has_lock CHECK (status <> 'in_progress' OR (lock_token IS NOT NULL AND locked_until IS NOT NULL))
);
CREATE UNIQUE INDEX items_queue_reference_key ON items (queue, reference) WHERE reference IS NOT NULL;
CREATE INDEX items_claim_idx ON items (queue, priority DESC, id) WHERE status = 'new';
-- Return items whose lock ran out to new, and abandon items past their deadline.
CREATE INDEX items_lock_expiry_idx ON items (locked_until) WHERE status = 'in_progress';
CREATE INDEX items_deadline_idx ON items (deadline) WHERE deadline IS NOT NULL AND status IN ('new', 'in_progress');
-- The console lists items by status; retention deletes done items by age.
CREATE INDEX items_queue_status_idx ON items (queue, status, id);
CREATE INDEX items_retention_idx ON items (queue, updated_at) WHERE status = 'done';
