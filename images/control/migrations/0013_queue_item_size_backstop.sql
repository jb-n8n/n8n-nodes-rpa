-- RPA Control schema, part 13: the size checks of a work queue item's payload and result, as a backstop only. Same
-- rules as 0001 (one transaction, never edited).
--
-- The limit of a payload and of a result is 262,144 bytes of UTF-8 as compact JSON text, as JSON.stringify writes it
-- (the protocol's maxPayloadBytes and maxResultBytes). RPA Control checks that before the insert (protocol/messages.mjs:
-- parseQueueAdd, parseQueueComplete), and so does the RPA node before it sends. 0002 checked the database's text form
-- (payload::text) against the same number, but that text is longer than the compact form, so an item within the limit
-- could be refused. Here the check is kept, with a bound that no payload or result within the limit can reach.
--
-- The largest text form of a value whose compact form is C bytes:
--   - Strings, names, true, false, null, braces and brackets are written the same in both (PostgreSQL escapes the
--     same characters as JSON.stringify, with escapes of the same length). Each ':' and ',' gains one space: 2 bytes
--     for 1.
--   - A number is written by JSON.stringify in its shortest form (at most 17 digits, an exponent from e-7 down or from
--     e+21 up), and by PostgreSQL in full. The longest in full is a number with digits down to the 324th decimal
--     place, as 5e-324: "0." and 324 digits, 326 bytes, and 327 with a minus sign; the largest, 1e+308, is 309. The
--     shortest compact form of such a number is 6 bytes (5e-324), 7 with a minus sign.
--   - A payload or result is an object, so every number comes right after a '[', ':' or ',' of its own. Counted
--     together, that byte and the number are at least 7 bytes compact (8 with a minus sign) and at most 2 + 326 = 328
--     bytes as text (329): at most 328 / 7 < 47 times as long. Every other byte is at most 2 times as long.
-- So the text form is at most 47 * C bytes, and for C = 262,144 at most 47 * 262,144 = 12,320,768 bytes. The worst case
-- is {"":[5e-324,5e-324,...]} with 37,448 numbers: 262,142 bytes compact, 12,282,950 bytes as text.
--
-- octet_length of the text form, not pg_column_size (which measures the stored, possibly compressed size). The names
-- stay: RPA Control answers a refusal by one of them as 413 too_large at the field.

ALTER TABLE items
  DROP CONSTRAINT items_payload_size,
  ADD CONSTRAINT items_payload_size CHECK (octet_length(payload::text) <= 12320768),
  DROP CONSTRAINT items_result_size,
  ADD CONSTRAINT items_result_size CHECK (result IS NULL OR octet_length(result::text) <= 12320768);
