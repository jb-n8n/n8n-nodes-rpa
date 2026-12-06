-- RPA Control schema, part 18: every work queue feeds something. Same rules as 0001 (one transaction, never edited).
--
-- Work queues are RPA Queue's, and every queue RPA Queue makes names what it feeds when it is made (0017, src/targets.mjs).
-- RPA Control has no work queues, and a database of an earlier release, whose queues fed nothing, is refused before
-- any migration runs (src/db.mjs). So no queue is without a target, and queues.target is required from here on.
--
-- What the previous release's code sees: a column it already filled on every insert.

ALTER TABLE queues ALTER COLUMN target SET NOT NULL;
