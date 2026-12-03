-- RPA Control schema, part 9: one public key belongs to one live machine name. Same rules as 0001 (one transaction,
-- never edited).
--
-- A machine's key is its identity: revoking a name lists its key in revoked_keys, and that key must then be refused
-- everywhere. While one key could be enrolled under two names, revoking one name left the other connecting with the
-- same key. From here on at most one row with status pending or active holds a key; a revoked or released row may
-- share it (a revoked key is refused by enrollment and by the machine leg in any case, and a released name holds
-- nothing). Enrollment answers a second name, or a move to a key another name holds, with name_taken.
--
-- What the previous release's code sees: an INSERT or UPDATE that would give a second live row the same key fails with
-- unique_violation (23505) on the new index, which its enrollment already answers as name_taken. Nothing else changes.
--
-- A database that already holds one key under two or more live names cannot be given the rule without choosing which
-- name keeps the machine, and that changes which name runs can reach, so the migration does not choose: it stops,
-- changes nothing, deletes nothing, and raises SQLSTATE RPA02 with a message that names the names (as 0003 does: '?'
-- for control characters, at most two names per key and 20 keys, in name order); the runner reports it as
-- MigrationError code key_clash and RPA Control does not start. Revoke or release all but one name of each group with
-- the previous release (`control revoke` also refuses the key for every other name, so revoke when the key may have
-- been copied, release when the names are one machine enrolled twice), then start again.
--
-- It takes a SHARE lock on machines for its few milliseconds of work: writes to machines (heartbeats included) wait,
-- reads do not. The runner's lock_timeout bounds the wait.

LOCK TABLE machines IN SHARE MODE;

DO $$
DECLARE
  total bigint;
  shown text;
BEGIN
  WITH r AS (
    SELECT name, public_key,
           row_number() OVER (PARTITION BY public_key ORDER BY name COLLATE "C") AS rn,
           count(*) OVER (PARTITION BY public_key) AS n
    FROM machines WHERE status IN ('pending', 'active')
  ),
  g AS (
    SELECT public_key, max(n) AS n, min(name COLLATE "C") AS first,
           string_agg('''' || replace(regexp_replace(name, '[\u0001-\u001f\u007f-\u009f  ]', '?', 'g'), '''', '''''') || '''',
                      ' and ' ORDER BY rn) FILTER (WHERE rn <= 2) AS names
    FROM r WHERE n > 1 GROUP BY public_key
  )
  SELECT (SELECT count(*) FROM g),
         (SELECT string_agg(names || CASE WHEN n > 2 THEN ' (+' || (n - 2) || ' more)' ELSE '' END, '; ' ORDER BY first)
          FROM (SELECT * FROM g ORDER BY first LIMIT 20) first_groups)
  INTO total, shown;
  IF total > 0 THEN
    RAISE EXCEPTION '%', format('machine names that hold the same public key: %s%s. Revoke or release all but one name of each group, then start again.',
      shown, CASE WHEN total > 20 THEN format('; and %s more groups', total - 20) ELSE '' END)
      USING ERRCODE = 'RPA02';
  END IF;
END
$$;

CREATE UNIQUE INDEX machines_public_key_live_key ON machines (public_key) WHERE status IN ('pending', 'active');
