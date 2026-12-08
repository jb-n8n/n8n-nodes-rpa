-- RPA Control schema, part 20: what the audit outbox's guard covers, said on the function itself. Same rules as 0001
-- (one transaction, never edited).
--
-- 0005 wrote the guard (audit_outbox_guard and its three triggers). This file changes no rule: it puts the exact scope
-- of the guard on the function as its comment, where \df+ and the catalog show it, and it is the statement that holds
-- where 0005's own comment says less. For a role that cannot alter or drop the triggers (the runtime role of the Helm
-- chart and the ECS module), the guard refuses:
--   changing an event's content, number, source, instance or creation time;
--   deleting an event that is not marked delivered, or is marked abandoned;
--   deleting a delivered event less than a day after it was written or marked delivered;
--   a delivery or abandoned mark set to anything but the time of its transaction, set a second time, cleared, or set
--   on a row that has the other mark;
--   TRUNCATE.
-- It does not check that an event marked delivered reached the receiver: the mark is the delivering code's word, and
-- the runtime role can set it on any event that has neither mark. Such an event is then deleted with the delivered
-- ones once the retention allows, and the receiver never got it: within that event's instance the receiver sees a gap
-- in seq, which is why a receiver should alert on one. It does not hold against the table's owner or a superuser, who
-- can turn the triggers off, nor where the service runs as the owner (the compose stack). It does not record a change
-- that was made in the database without its event. The receiver's copy is the record of truth.
--
-- What the previous release's code sees: a comment on a function it does not read.

COMMENT ON FUNCTION audit_outbox_guard() IS
  'Keeps the audit outbox''s events as written. Refuses, for a role that cannot alter its triggers: a change of an event''s content, number, source, instance or creation time; the deletion of an event not marked delivered or marked abandoned, or of a delivered event less than a day old; a delivery or abandoned mark set to anything but its transaction''s time, set twice, cleared, or beside the other mark; TRUNCATE. It does not check that an event marked delivered reached the receiver (the runtime role can set that mark on an event without either mark, which a receiver sees as a gap in seq), and it does not hold against the table''s owner or a superuser.';
