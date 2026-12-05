-- RPA Control schema, part 14: how often a work queue item was deferred, and review after too many deferrals. Same
-- rules as 0001 (one transaction, never edited).
--
-- A defer gives an item back with its attempt (src/queues.mjs), so an item whose run is refused for lack of capacity
-- again and again never uses up its attempts. deferrals counts its defers: each defer raises it by one. A claim, a
-- complete, an extend and the sweeper keep it; a resolve to new (a person's "run it again") sets it back to 0, so the
-- item gets the whole number of deferrals again. A claim hands it out with the item.
--
-- A defer may name maxDeferrals. When the item was deferred that often already, RPA Control does not defer it: it puts
-- it in review with the outcome deferred, which the review list and the console read as the reason deferred (its
-- workflow gave up waiting, and nothing ran on its last try), and gives the attempt back. RPA Control sets no limit of
-- its own: the caller names it.
--
-- A column added with a constant default writes no row. The checks read the table once, under the migration's lock.
--
-- What the previous release's code sees: a column it never names, which its inserts leave at 0, its defer leaves as it
-- is and its resolve does not set back. An item in review with the outcome deferred, which only this release writes,
-- it reads as lock_expired (its reason for any outcome but system), and a complete of it is lock_lost (the outcome is
-- not the one sent), as for any item completed before.

ALTER TABLE items
  ADD COLUMN deferrals integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT items_deferrals_nonnegative CHECK (deferrals >= 0),
  DROP CONSTRAINT items_outcome_valid,
  ADD CONSTRAINT items_outcome_valid CHECK (outcome IN ('done', 'business', 'system', 'deferred'));
