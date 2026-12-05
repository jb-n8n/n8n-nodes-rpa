-- RPA Control schema, part 16: the service a database belongs to. Same rules as 0001 (one transaction, never edited).
--
-- RPA Queue and RPA Control are two images of one code base with one schema, and each needs a database of its own: on
-- one database a client key or a console session made at one would be valid at the other, and the two would take
-- turns holding the one leader row. The row of settings with the key service.owner names the service ('queue' or
-- 'control', a JSON string). The migration runner (src/db.mjs) writes it once, under its lock: on a database with no
-- migration applied, in the transaction of 0001, with the role of the image that migrates it first; on a database that
-- already had migrations applied (an install of 0.3.0), in the transaction of this file, as 'control', and only RPA
-- Control may migrate such a database. The runner, the service's start check and queue-key refuse a database of the
-- other service before they do anything else.
--
-- This file keeps the row as it was written: it cannot be changed or deleted, and settings cannot be truncated, as the
-- leader row and the audit outbox are kept (the runtime role cannot drop or alter the trigger, it does not own it).
--
-- What the previous release's code sees: a row of settings it does not read.

CREATE FUNCTION settings_owner_kept() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'the settings cannot be truncated: they hold the service the database belongs to' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.key = 'service.owner' THEN
    RAISE EXCEPTION 'the service a database belongs to cannot be changed or removed' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER settings_owner_kept_update BEFORE UPDATE ON settings FOR EACH ROW EXECUTE FUNCTION settings_owner_kept();
CREATE TRIGGER settings_owner_kept_delete BEFORE DELETE ON settings FOR EACH ROW EXECUTE FUNCTION settings_owner_kept();
CREATE TRIGGER settings_owner_kept_truncate BEFORE TRUNCATE ON settings FOR EACH STATEMENT EXECUTE FUNCTION settings_owner_kept();
