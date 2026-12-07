// RPA Control's log: one JSON object per line on stdout.
//
// What never goes into a line: a request header (Authorization above all), a query string, the run metadata
// (X-RPA-Run, decoded or not), an enrollment token, a key, a queue payload, an error's detail or stack. Callers pass
// fields they chose; every string is still passed through redact(), which removes the secrets this service makes (by
// their rpa_xx_ prefix), bearer values and the password of a URL, so a mistake in a caller does not reach the log.
// An Error is logged as its code and message only: a Postgres error's detail holds the row's values.

/** Secrets this service makes or reads: 32 random bytes as base64url behind a type prefix (enrollment token, client key,
 * admin key, session cookie, channel secret, metrics token, health token). */
const SECRET = /rpa_(?:et|ck|ak|cs|ch|mt|ht)_[A-Za-z0-9_-]+/g;
const BEARER = /\b(Bearer)\s+[^\s"',;]+/gi;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]*@/gi;
const MAX_STRING = 2048;
const MAX_DEPTH = 4;

/** The text with every secret this service knows the shape of replaced by [redacted]. */
export function redact(text) {
  return String(text).replace(SECRET, '[redacted]').replace(BEARER, '$1 [redacted]').replace(URL_PASSWORD, '$1[redacted]@');
}

function clean(value, depth) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redact(value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}...` : value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error) {
    const out = {};
    if (typeof value.code === 'string' || typeof value.code === 'number') out.code = clean(String(value.code), depth + 1);
    out.message = clean(value.message, depth + 1);
    return out;
  }
  if (depth >= MAX_DEPTH) return '[nested]';
  if (Array.isArray(value)) return value.slice(0, 32).map((v) => clean(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[redact(k)] = clean(v, depth + 1);
    return out;
  }
  return undefined;
}

/**
 * @param {{ write?: (line: string) => void, now?: () => Date }} [options] write: where lines go (default stdout)
 * @returns {{ info(msg: string, fields?: object): void, warn(msg: string, fields?: object): void,
 *   error(msg: string, fields?: object): void, flush(done: () => void): void }} flush: done once the lines written
 *   so far have left the process (before an exit)
 */
export function createLogger({ write, now = () => new Date() } = {}) {
  const out = write ?? ((line) => process.stdout.write(`${line}\n`));
  const flush = write ? (done) => setImmediate(done) : (done) => process.stdout.write('', () => done());
  const emit = (level, msg, fields = {}) => {
    const entry = { time: now().toISOString(), level, msg: redact(msg) };
    for (const [k, v] of Object.entries(fields)) {
      if (k === 'time' || k === 'level' || k === 'msg') continue;
      const c = clean(v, 0);
      if (c !== undefined) entry[redact(k)] = c;
    }
    out(JSON.stringify(entry));
  };
  return {
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
    flush,
  };
}
