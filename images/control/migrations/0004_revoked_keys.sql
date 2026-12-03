-- RPA Control schema, part 4: the public keys of revoked machines. Same rules as 0001 (one transaction, never edited).
--
-- A revoked key is never accepted again, also after an admin has released the revoked machine's name and the name
-- has gone to a new machine (which replaces the machines row). Revoking a machine adds its key here; enrollment
-- refuses any key listed here, and any key of a machines row that is revoked. Rows are never deleted by the service.
-- The previous release's code does not read or write this table.

CREATE TABLE revoked_keys (
  public_key  text PRIMARY KEY,
  revoked_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT revoked_keys_public_key_valid CHECK (char_length(public_key) BETWEEN 1 AND 1024)
);
