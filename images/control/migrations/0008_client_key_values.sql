-- RPA Control schema, part 8: a second value for a client key, so n8n can be moved to a new value with no downtime.
-- Same rules as 0001 (one transaction, never edited).
--
-- A client key has one value or two. Its first value stays where it always was (hash, expires_at), now with an id
-- (value_id) and the time it was made (value_created_at). A rotation adds the second (next_value_id, next_hash,
-- next_created_at, next_expires_at), and both are accepted until one ends (src/client-keys.mjs):
--   - revoking the first moves the second into its place in one statement, so a key always has a first value and the
--     second slot is free again;
--   - revoking the second clears its columns;
--   - a value past its own expiry is refused like an unknown one.
-- The service changes these columns only with the key's row locked (SELECT ... FOR UPDATE, in the leader's checked
-- transaction), and a rotation is refused while the second slot is taken, so two rotations at once leave the key with
-- two values, never three, and never replace a value someone already holds. A value ends for good: its hash is gone
-- from the row when it is revoked. Value ids are random and name a value in the admin API, the command line and the
-- audit events; they are not secrets. next_hash holds the SHA-256 of the second value, under the same CHECK as hash.
--
-- What the previous release's code sees: hash and expires_at hold the key's first value as before, and it accepts that
-- value only. A value made by a rotation is refused by it (it fails closed), and a revoked value is gone from the row.

ALTER TABLE client_keys
  ADD COLUMN value_id uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN value_created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN next_value_id uuid,
  ADD COLUMN next_hash text,
  ADD COLUMN next_created_at timestamptz,
  ADD COLUMN next_expires_at timestamptz;

UPDATE client_keys SET value_created_at = created_at;

ALTER TABLE client_keys
  ADD CONSTRAINT client_keys_next_hash_sha256 CHECK (next_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT client_keys_next_hash_unique UNIQUE (next_hash),
  -- The second value is whole or absent: its id, hash and time together, and an expiry only with them.
  ADD CONSTRAINT client_keys_next_whole CHECK (
    (next_hash IS NULL) = (next_value_id IS NULL)
    AND (next_hash IS NULL) = (next_created_at IS NULL)
    AND (next_hash IS NOT NULL OR next_expires_at IS NULL)
  ),
  ADD CONSTRAINT client_keys_values_differ CHECK (next_hash IS DISTINCT FROM hash AND next_value_id IS DISTINCT FROM value_id),
  ADD CONSTRAINT client_keys_next_expiry_after_creation CHECK (next_expires_at IS NULL OR next_expires_at > next_created_at);
