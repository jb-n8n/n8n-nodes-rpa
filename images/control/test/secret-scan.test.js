// The fixtures hold only synthetic secrets: values of low entropy that are still valid, so the repository's secret
// scanner (gitleaks, which runs over every branch) stays silent. A secret-shaped value in a fixture that is not in
// synthetic-secrets.json fails this test. node:test, no dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { redact } from '../src/log.mjs';

const FIXTURES = new URL('../protocol/fixtures/', import.meta.url);
const { values } = JSON.parse(readFileSync(new URL('./synthetic-secrets.json', import.meta.url), 'utf8'));
const allowed = new Set(values);

/** A prefix of the protocol's secrets in any case and with "_" or "-", and what follows it. */
const SECRET_SHAPED = /rpa[_-][a-z]{2}[_-][A-Za-z0-9+/_=-]*/gi;
/** Fields whose value is a secret, prefixed or not. */
const SECRET_FIELDS = new Set(['secret', 'token', 'clientKey']);

/** Every secret-shaped value in a parsed JSON document, with where it is. */
function secretsIn(value, path = '$', key = undefined, out = []) {
  if (typeof value === 'string') {
    for (const m of value.matchAll(SECRET_SHAPED)) out.push({ path, value: m[0] });
    if (SECRET_FIELDS.has(key)) out.push({ path, value });
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => secretsIn(v, `${path}[${i}]`, undefined, out));
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) secretsIn(v, `${path}.${k}`, k, out);
  }
  return out;
}

/** Shannon entropy in bits per character, as secret scanners measure it. */
function entropy(s) {
  const counts = new Map();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
}

// The folders too (resume/: the resumable data channel's cases).
const files = readdirSync(FIXTURES, { recursive: true }).filter((f) => f.endsWith('.json')).sort();

test('the scan reaches the fixtures in folders', () => {
  assert.ok(files.includes('resume/frames.json'));
});

for (const file of files) {
  test(`${file} holds only the synthetic secrets of synthetic-secrets.json`, () => {
    const found = secretsIn(JSON.parse(readFileSync(new URL(file, FIXTURES), 'utf8')));
    const unknown = found.filter((f) => !allowed.has(f.value)).map((f) => f.path);
    assert.deepEqual(unknown, [], `secret-shaped values that are not synthetic: ${unknown.join(', ')}`);
  });
}

test('the synthetic secrets are of low entropy', () => {
  for (const v of values) assert.ok(entropy(v) < 3, `${v.slice(0, 10)}... has an entropy of ${entropy(v).toFixed(2)}`);
});

test('the scan finds a secret-shaped value that is not on the list', () => {
  const real = `rpa_ck_${'0FTlzj_XIjd2wgH'}`;
  assert.deepEqual(secretsIn({ a: [`Bearer ${real}`] }).map((f) => f.value), [real]);
  assert.deepEqual(secretsIn({ secret: 'xyz' }).map((f) => f.value), ['xyz']);
  assert.equal(allowed.has(real), false);
});

// The repository's secret scan and the log know the same secrets: every prefix the services make or read.
test("gitleaks' rpa-control-secret rule and the log's redaction name every secret prefix", () => {
  const PREFIXES = ['et', 'ck', 'ak', 'cs', 'ch', 'mt', 'ht'];
  const toml = readFileSync(new URL('../../../.gitleaks.toml', import.meta.url), 'utf8');
  const rule = toml.slice(toml.indexOf('id = "rpa-control-secret"'));
  const regex = /^regex = '''(.+)'''$/m.exec(rule)?.[1];
  assert.ok(regex, 'the rule has a regex');
  assert.deepEqual(/rpa_\(\?:([a-z|]+)\)_/.exec(regex)?.[1].split('|').sort(), [...PREFIXES].sort());
  const keywords = /^keywords = \[(.+)\]$/m.exec(rule)?.[1].split(',').map((k) => k.trim().replace(/"/g, ''));
  assert.deepEqual(keywords?.sort(), PREFIXES.map((p) => `rpa_${p}_`).sort());
  const scan = new RegExp(regex);
  for (const p of PREFIXES) {
    const made = `rpa_${p}_${randomBytes(32).toString('base64url')}`;
    assert.ok(scan.test(made), `the rule matches rpa_${p}_`);
    assert.equal(redact(`x ${made} y`), 'x [redacted] y', `the log redacts rpa_${p}_`);
  }
});

// gitleaks' generic-api-key rule reads a field named like a token with a value of high entropy as a key: a work queue
// lock token in the fixtures is synthetic and of low entropy, as the secrets are.
test('every lockToken in the fixtures is of low entropy', () => {
  const tokens = [];
  const walk = (v, key) => {
    if (key === 'lockToken' && typeof v === 'string') tokens.push(v);
    else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, Array.isArray(v) ? key : k);
  };
  for (const file of files) walk(JSON.parse(readFileSync(new URL(file, FIXTURES), 'utf8')));
  assert.ok(tokens.length > 0);
  for (const t of tokens) assert.ok(entropy(t) < 3, `a lockToken has an entropy of ${entropy(t).toFixed(2)}`);
});
