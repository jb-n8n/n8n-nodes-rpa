// Names of machines, pools and queues are compared without regard to ASCII case: A to Z only, never Unicode case
// folding and never the database's collation. This is the one place the service gets that comparison from, in
// JavaScript and as the SQL fragment the unique indexes of migrations/0003_names_ascii_case.sql are built on.

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';

/** The comparison key of a name: A to Z become a to z, every other character stays as it is. Throws a TypeError
 * unless the name is a well-formed string. */
export function foldName(name) {
  // Only a well-formed string is a name: String(['Finance']) or String(null) would make a non-name equal to one, and
  // a lone surrogate is stored as U+FFFD, so two different ones would be the same name in the database.
  if (typeof name !== 'string' || !name.isWellFormed()) throw new TypeError('a name is a well-formed string');
  return name.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** True when two names are the same without regard to ASCII case. */
export function sameName(a, b) {
  return foldName(a) === foldName(b);
}

/**
 * A LIKE pattern for the names that start with `prefix`, without regard to ASCII case: use it as
 * `${foldSql('name')} LIKE $1 ESCAPE '\'` (the pattern's own % and _ are escaped, so they match only themselves).
 */
export function prefixPattern(prefix) {
  return `${foldName(prefix).replace(/[\\%_]/g, '\\$&')}%`;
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
