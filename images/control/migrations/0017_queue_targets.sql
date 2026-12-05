-- RPA Control schema, part 17: what a work queue feeds, and the limit on runs at once. Same rules as 0001 (one
-- transaction, never edited).
--
-- In RPA Queue every queue feeds one thing: the browser service (browser) or one Windows pool (pool:<name>, the pool's
-- name as RPA Control knows it). It is named when the queue is made and never changes. queue_targets holds each thing
-- fed once: its name, its kind, the pool's name for a pool, the limit on runs at once a person set (run_limit, 1 to
-- 10,000, QUEUE_TARGETS.maxRunsAtOnce), and when and by whom the limit was set. A claim hands out an item of a queue
-- that feeds it only while the items in progress across all the queues that feed it are fewer than the limit
-- (src/queues.mjs). Its name is compared without ASCII case, as a pool's (0003): pool:Finance and pool:finance are one.
--
-- queues.target names what a queue feeds, exactly as stored (the service looks a name up without ASCII case first). It
-- is NULL for a queue that feeds nothing: the queues RPA Control made on 0.3.0, which keep working as before. A thing
-- fed cannot be deleted or renamed while a queue feeds it.
--
-- items.ready_at: since when an item can be handed out, which decides between the queues of one thing fed (the queue
-- whose next item has been ready longest gets a free place): when it was added, the time it was deferred to, or when it
-- became new again (attempts left after a system failure, a person's "run it again"). A column added with a default
-- that is not volatile writes no row: the items there get the time of this migration.
--
-- What the previous release's code sees: a table it never reads; a column of queues it never names, which its inserts
-- leave NULL (a queue it makes feeds nothing); a column of items its inserts fill with the time of the insert and its
-- other writes leave as it is.

CREATE TABLE queue_targets (
  name        text PRIMARY KEY,
  kind        text NOT NULL,
  pool        text,
  run_limit   integer NOT NULL,
  set_at      timestamptz NOT NULL DEFAULT now(),
  set_by      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT queue_targets_kind_valid CHECK (kind IN ('browser', 'pool')),
  CONSTRAINT queue_targets_name_valid CHECK (
    (kind = 'browser' AND pool IS NULL AND name = 'browser') OR (kind = 'pool' AND pool IS NOT NULL AND name = 'pool:' || pool)
  ),
  CONSTRAINT queue_targets_pool_valid CHECK (pool IS NULL OR char_length(pool) BETWEEN 1 AND 63),
  CONSTRAINT queue_targets_limit_range CHECK (run_limit BETWEEN 1 AND 10000),
  CONSTRAINT queue_targets_set_by_valid CHECK (char_length(set_by) BETWEEN 1 AND 256)
);
CREATE UNIQUE INDEX queue_targets_name_ascii_ci_key ON queue_targets ((translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')));

ALTER TABLE queues ADD COLUMN target text REFERENCES queue_targets (name) ON UPDATE RESTRICT ON DELETE RESTRICT;
-- The queues of one thing fed: read under its lock by every claim of them.
CREATE INDEX queues_target_idx ON queues (target) WHERE target IS NOT NULL;

ALTER TABLE items ADD COLUMN ready_at timestamptz NOT NULL DEFAULT now();
