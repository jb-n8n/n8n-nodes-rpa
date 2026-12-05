-- RPA Control schema, part 14: how often a work queue item was deferred. Same rules as 0001 (one transaction, never
-- edited).
--
-- A defer gives an item back with its attempt (src/queues.mjs), so an item whose run is refused for lack of capacity
-- again and again never uses up its attempts. deferrals counts its defers: each defer raises it by one, and nothing
-- else changes it (a claim, a complete, a resolve and the sweeper keep it). A claim hands it out with the item, so the
-- worker that defers decides how many defers are enough; RPA Control sets no limit of its own.
--
-- A column added with a constant default writes no row. The check reads the table once, under the migration's lock.
--
-- What the previous release's code sees: a column it never names, which its inserts leave at 0 and its defer leaves as
-- it is.

ALTER TABLE items
  ADD COLUMN deferrals integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT items_deferrals_nonnegative CHECK (deferrals >= 0);
