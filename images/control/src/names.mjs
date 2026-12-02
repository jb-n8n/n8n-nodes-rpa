// Names of machines, pools and queues are compared without regard to ASCII case: A to Z only, never Unicode case
// folding and never the database's collation. This is the one place the service gets that comparison from, in
// JavaScript and as the SQL fragment the unique indexes of migrations/0003_names_ascii_case.sql are built on.

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';

/** The comparison key of a name: A to Z become a to z, every other character stays as it is. */
export function foldName(name) {
  return String(name).replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** True when two names are the same without regard to ASCII case. */
export function sameName(a, b) {
  return foldName(a) === foldName(b);
}

/**
 * SQL for the comparison key of a column, for example `WHERE ${foldSql('name')} = $1` with `foldName(name)` as the
 * parameter. The text must stay identical to the index expression in the migration, or the index is not used (a
 * test checks it). `column` is a trusted identifier, never user input.
 */
export function foldSql(column) {
  if (!/^[a-z_][a-z0-9_]*$/.test(column)) throw new TypeError(`invalid column name "${column}"`);
  return `translate(${column}, '${UPPER}', '${LOWER}')`;
}
