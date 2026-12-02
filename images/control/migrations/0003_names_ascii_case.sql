-- RPA Control schema, part 3: machine and queue names are unique without regard to ASCII case (A to Z only), so
-- "Finance-01" and "finance-01" cannot both exist. Same rules as 0001 (one transaction, never edited).
--
-- The comparison is translate(name, 'A..Z', 'a..z'), written out below, and not lower(name): lower() follows the
-- database's collation and, for a non-ASCII letter, its locale ("É" becomes "é" under a UTF-8 locale, "I" becomes
-- a dotless "ı" under a Turkish one, the Kelvin sign U+212A becomes "k"), and a database can be created with any
-- collation. translate() maps single characters, never looks at the collation, and is IMMUTABLE, so the result is
-- the same on every server and an index on it is valid. Every other character, including every non-ASCII one, is
-- compared exactly.
--
-- What this migration covers: machines.name and queues.name, and nothing else. Pool names (machines.pool,
-- tokens.pool, client_keys.pool lists) and the names in client_keys.pools and client_keys.queues are not constrained
-- by the database; later service code compares them without regard to ASCII case and must use src/names.mjs (the
-- JavaScript comparison and the SQL fragment these indexes are built on). An item's queue is the stored spelling of
-- its queue: items.queue is an exact foreign key, so the service looks the queue up by folded name first and uses
-- the name it finds.
--
-- What the previous release's code sees. Both exact constraints stay: machines_name_unique and queues_pkey. A plain
-- INSERT of a name that already exists in the same spelling fails as before. An INSERT of a name that differs from
-- an existing one only in case used to succeed and now fails with unique_violation (23505) on the new index; an
-- INSERT ... ON CONFLICT (name) DO NOTHING (or ON CONFLICT ON CONSTRAINT machines_name_unique) does not arbitrate on
-- that index, so for such a name it raises 23505 instead of doing nothing. Reads, updates and the foreign key from
-- items.queue to queues.name are unchanged. queues_pkey stays for good (the foreign key needs an exact unique
-- constraint); machines_name_unique can go in a later release, once no code relies on ON CONFLICT (name) or names
-- that constraint. Names are stored and read back as first written.
--
-- A database that already holds two names differing only in case cannot be given the rule without choosing one of
-- them, and renaming a machine or a queue changes who can reach it (client keys hold names), so the migration does
-- not choose: it stops, changes nothing, and raises SQLSTATE RPA01 (a class of its own) with a message that names
-- the clashing names; the runner reports it as MigrationError code name_clash. Names are chosen by whoever enrolls a
-- machine, so the message replaces control characters with '?', shows at most two names per group (and how many
-- more there are), and at most 20 groups, in the order of the folded name (and how many more groups there are).
-- Rename or delete one of each pair (queues: move the items of one to the other and delete the empty queue), then
-- start again.
--
-- It takes a SHARE lock on both tables for its few milliseconds of work: writes to machines (heartbeats included)
-- and queues wait, reads, item inserts and claims do not. The runner's lock_timeout bounds the wait.

LOCK TABLE machines, queues IN SHARE MODE;

DO $$
DECLARE
  t record;
  total bigint;
  shown text;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('machines', 'machine', 'Rename or delete one of each pair, then start again.'),
    ('queues', 'queue', 'Move the items of one of each pair to the other and delete the empty queue, then start again.')
  ) AS v (tbl, label, advice)
  LOOP
    EXECUTE format($sql$
      WITH r AS (
        SELECT name,
               translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') AS k,
               row_number() OVER (PARTITION BY translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
                                  ORDER BY name COLLATE "C") AS rn,
               count(*) OVER (PARTITION BY translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')) AS n
        FROM %I
      ),
      g AS (
        SELECT k, max(n) AS n,
               string_agg('''' || replace(regexp_replace(name, '[\u0001-\u001f\u007f-\u009f\u2028\u2029]', '?', 'g'), '''', '''''') || '''',
                          ' and ' ORDER BY rn) FILTER (WHERE rn <= 2) AS names
        FROM r WHERE n > 1 GROUP BY k
      )
      SELECT (SELECT count(*) FROM g),
             (SELECT string_agg(names || CASE WHEN n > 2 THEN ' (+' || (n - 2) || ' more)' ELSE '' END, '; ' ORDER BY k COLLATE "C")
              FROM (SELECT * FROM g ORDER BY k COLLATE "C" LIMIT 20) first_groups)
    $sql$, t.tbl) INTO total, shown;
    IF total > 0 THEN
      RAISE EXCEPTION '%', format('%s names that differ only in ASCII case: %s%s. %s', t.label, shown,
        CASE WHEN total > 20 THEN format('; and %s more groups', total - 20) ELSE '' END, t.advice)
        USING ERRCODE = 'RPA01';
    END IF;
  END LOOP;
END
$$;

CREATE UNIQUE INDEX machines_name_ascii_ci_key ON machines ((translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')));
CREATE UNIQUE INDEX queues_name_ascii_ci_key ON queues ((translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')));
