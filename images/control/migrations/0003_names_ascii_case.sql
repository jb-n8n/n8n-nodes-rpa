-- RPA Control schema, part 3: machine and queue names are unique without regard to ASCII case (A to Z only), so
-- "Finance-01" and "finance-01" cannot both exist. Same rules as 0001 (one transaction, never edited).
--
-- The comparison is translate(name, 'A..Z', 'a..z'), written out below, and not lower(name): lower() follows the
-- database's collation and, for a non-ASCII letter, its locale ("É" becomes "é" under a UTF-8 locale, "I" becomes
-- a dotless "ı" under a Turkish one, the Kelvin sign U+212A becomes "k"), and a database can be created with any
-- collation. translate() maps single characters, never looks at the collation, and is IMMUTABLE, so the result is
-- the same on every server and an index on it is valid. Every other character, including every non-ASCII one, is
-- compared exactly. The service compares pool names (a column on machines, tokens and client_keys, and the names
-- held in client_keys.pools and client_keys.queues) the same way; src/names.mjs has the matching JavaScript and the
-- SQL fragment, so a query that must use these indexes is written with it.
--
-- Add first, remove one release later: the exact UNIQUE (name) on machines and the primary key on queues stay. The
-- previous release's statements (ON CONFLICT (name), a foreign key from items.queue to queues.name) keep working;
-- the only difference it sees is that a name differing only in case is now refused with unique_violation (23505),
-- which it already handles for a repeated name. Names are stored and read back as first written.
--
-- A database that already holds two names differing only in case cannot be given the rule without choosing one of
-- them, and renaming a machine or a queue changes who can reach it (client keys hold names), so the migration does
-- not choose: it stops, changes nothing, and names the clashing names in its error. Rename or remove one of each
-- pair (machines: revoke and delete, or rename; queues: names never change, so move its items and delete the
-- empty one), then start again.

-- Block writes while the check and the index builds happen, so a duplicate cannot arrive in between.
LOCK TABLE machines, queues IN SHARE MODE;

DO $$
DECLARE
  clashes text;
BEGIN
  SELECT string_agg(names, '; ' ORDER BY names COLLATE "C") INTO clashes FROM (
    SELECT string_agg(quote_literal(name), ' and ' ORDER BY name COLLATE "C") AS names
    FROM machines
    GROUP BY translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
    HAVING count(*) > 1
    LIMIT 20
  ) d;
  IF clashes IS NOT NULL THEN
    RAISE EXCEPTION 'machine names that differ only in ASCII case: %. Rename or delete one of each pair, then start again.', clashes
      USING ERRCODE = 'unique_violation';
  END IF;

  SELECT string_agg(names, '; ' ORDER BY names COLLATE "C") INTO clashes FROM (
    SELECT string_agg(quote_literal(name), ' and ' ORDER BY name COLLATE "C") AS names
    FROM queues
    GROUP BY translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
    HAVING count(*) > 1
    LIMIT 20
  ) d;
  IF clashes IS NOT NULL THEN
    RAISE EXCEPTION 'queue names that differ only in ASCII case: %. Move the items of one of each pair to the other and delete the empty queue, then start again.', clashes
      USING ERRCODE = 'unique_violation';
  END IF;
END
$$;

CREATE UNIQUE INDEX machines_name_ascii_ci_key ON machines ((translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')));
CREATE UNIQUE INDEX queues_name_ascii_ci_key ON queues ((translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')));
