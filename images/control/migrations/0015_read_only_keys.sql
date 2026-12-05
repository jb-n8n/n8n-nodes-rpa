-- RPA Control schema, part 15: read-only keys, the client keys that read the machines and the capacity of their pools
-- (GET /v1/machines, GET /v1/pools) and do nothing else. Same rules as 0001 (one transaction, never edited).
--
-- A read-only key holds its pools in read_pools, not in pools: a key is read-only when read_pools names a pool. Such a
-- key names no pool in pools, no queue and is not an audit key, so the scope checks of the worker leg, the queues and
-- the review list find nothing it reaches, as for any pool or queue a key does not name; the service refuses it there
-- by name as well. Only the two routes that read hand it its read_pools (src/secrets.mjs lookupClientKey). Which kind a
-- key is, and the pools a read-only key reads, never change after it is made.
--
-- A column added with a constant default writes no row. The check reads the table once, under the migration's lock.
--
-- What the previous release's code sees: a column it does not read. A read-only key is to that code a key that names
-- no pool and no queue, so it reaches nothing there: a rollback by one release takes a read-only key's reads away and
-- gives it nothing more.

ALTER TABLE client_keys
  ADD COLUMN read_pools text[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT client_keys_read_pools_no_null CHECK (array_position(read_pools, NULL) IS NULL),
  ADD CONSTRAINT client_keys_read_only_alone CHECK (
    cardinality(read_pools) = 0 OR (cardinality(pools) = 0 AND cardinality(queues) = 0 AND NOT audit)
  );

CREATE FUNCTION client_keys_read_pools_kept() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.read_pools IS DISTINCT FROM OLD.read_pools THEN
    RAISE EXCEPTION 'whether a client key is read-only, and the pools it reads, cannot be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER client_keys_read_pools_kept BEFORE UPDATE ON client_keys FOR EACH ROW EXECUTE FUNCTION client_keys_read_pools_kept();
