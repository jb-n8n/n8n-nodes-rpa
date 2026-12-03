#!/usr/bin/env node
// An HTTPS audit receiver for the kind end-to-end test (deploy/test/kind-e2e.sh): it takes RPA Control's audit
// deliveries and checks each one as docs/reference/audit-events.md says a receiver does. X-RPA-Signature must be
// sha256= and the HMAC-SHA256 of the body's bytes as received, keyed with the text of the key file (its UTF-8 bytes,
// without spaces or line feeds at either end), compared in constant time; with an Authorization file, the Authorization
// header must be its text, compared in constant time too (a collector that wants a token); the body must be JSON lines
// of format 1 from rpa-control. A delivery that passes is answered 200 and logged one line per event:
//   verified <event> <instance> <seq>
// Anything else is answered 401 (a bad signature or Authorization) or 400 (a body that is not the format) and logged as
// one line
//   refused <reason>
// It never logs the key, the Authorization value, a header or a body. Node 22, no dependencies.
//
// Settings (environment): RPA_E2E_RECEIVER_PORT (default 8443), RPA_E2E_RECEIVER_CERT_FILE and
// RPA_E2E_RECEIVER_KEY_FILE (its certificate and key in PEM), RPA_E2E_HMAC_KEY_FILE (the same key RPA Control signs with),
// RPA_E2E_AUTHORIZATION_FILE (optional: the Authorization value RPA Control must send).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';

const env = process.env;
const say = (line) => process.stdout.write(`${line}\n`);
const read = (setting) => {
  try {
    return readFileSync(env[setting] ?? '', 'utf8');
  } catch (err) {
    process.stderr.write(`${setting}: the file could not be read (${err.code ?? 'error'})\n`);
    return process.exit(1);
  }
};
const key = read('RPA_E2E_HMAC_KEY_FILE').trim();
const authorization = env.RPA_E2E_AUTHORIZATION_FILE ? read('RPA_E2E_AUTHORIZATION_FILE').trim() : undefined;
const port = Number(env.RPA_E2E_RECEIVER_PORT ?? '8443');
const MAX_BODY = 2 * 1024 * 1024;

/** The receiver's check, as audit-events.md writes it. */
function verify(body, header) {
  const expected = Buffer.from(`sha256=${createHmac('sha256', key).update(body).digest('hex')}`);
  const given = Buffer.from(String(header ?? ''));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The Authorization header is the expected value, when there is one. */
function authorized(header) {
  if (authorization === undefined) return true;
  const expected = Buffer.from(authorization);
  const given = Buffer.from(String(header ?? ''));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The events of a body of JSON lines, or a reason it is not one. */
function events(body) {
  const text = body.toString('utf8');
  if (!text.endsWith('\n')) return 'the body does not end with a line feed';
  const out = [];
  for (const line of text.slice(0, -1).split('\n')) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return 'a line is not JSON';
    }
    if (e?.v !== 1 || e.source !== 'rpa-control' || typeof e.event !== 'string' || typeof e.instance !== 'string' || !Number.isInteger(e.seq)) {
      return 'a line is not an audit event of format 1 from rpa-control';
    }
    out.push(e);
  }
  return out;
}

const server = createServer({ cert: read('RPA_E2E_RECEIVER_CERT_FILE'), key: read('RPA_E2E_RECEIVER_KEY_FILE'), minVersion: 'TLSv1.2' }, (req, res) => {
  const answer = (status, reason) => {
    if (reason) say(`refused ${reason}`);
    res.writeHead(status, { 'Content-Type': 'text/plain' }).end();
  };
  if (req.method !== 'POST') return answer(405, `method ${req.method}`);
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size <= MAX_BODY) chunks.push(c);
  });
  req.on('error', () => {});
  req.on('end', () => {
    if (size > MAX_BODY) return answer(413, 'a body over 2 MiB');
    if (!/^application\/x-ndjson\b/.test(req.headers['content-type'] ?? '')) return answer(400, 'the content type is not application/x-ndjson');
    if (!authorized(req.headers.authorization)) return answer(401, 'the Authorization header is missing or does not match');
    const body = Buffer.concat(chunks);
    if (!verify(body, req.headers['x-rpa-signature'])) return answer(401, 'the signature does not match the body');
    const got = events(body);
    if (typeof got === 'string') return answer(400, got);
    for (const e of got) say(`verified ${e.event} ${e.instance} ${e.seq}`);
    return answer(200);
  });
});
server.listen(port, () => say(`listening on ${port}`));
const stop = () => server.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
