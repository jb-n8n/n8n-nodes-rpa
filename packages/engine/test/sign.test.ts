import { describe, expect, it } from 'vitest';
import { canonicalize, MAC_DOMAIN, scriptHash, startHostOf } from '../src/sign.js';
import type { Script } from '../src/types.js';
import { FIRST_STEP_GOTO } from '../src/messages.js';
import { testSignature, verifiesWithTestKey } from './helpers.js';

const script: Script = {
  name: 'demo-sandbox',
  version: 2,
  startUrl: 'http://127.0.0.1:8080/acme/login',
  steps: [{ intent: 'Open Service', click: { role: 'link', name: 'Service' } }],
};
const WHO = 'jay@example.com';

describe('canonicalize', () => {
  it('is independent of key order and drops undefined', () => {
    expect(canonicalize({ b: 1, a: [1, { d: 2, c: 3 }], u: undefined })).toBe('{"a":[1,{"c":3,"d":2}],"b":1}');
    expect(canonicalize({ a: 1, b: 2 })).toBe(canonicalize({ b: 2, a: 1 }));
  });
  it('rejects non-finite numbers', () => {
    expect(() => canonicalize({ n: Number.NaN })).toThrow(/non-finite/);
  });
});

describe('the start host', () => {
  it('startHostOf reads the host of the parsed start URL, or nothing', () => {
    expect(startHostOf(script)).toBe('127.0.0.1:8080');
    expect(startHostOf({ ...script, startUrl: 'https://Example.COM:443/x' })).toBe('example.com');
    expect(startHostOf({})).toBe('');
    expect(startHostOf(null)).toBe('');
  });
  it('of steps without startUrl is the host of the first absolute goto, normalised, and it is bound', () => {
    const doc = { name: 'prices', version: 1, steps: [{ intent: 'Open', goto: 'https://Example.com/pricing' }] };
    expect(startHostOf(doc)).toBe('example.com');
    const signature = testSignature(doc, { approvedBy: WHO });
    expect(verifiesWithTestKey(doc, signature, { approvedBy: WHO })).toBe(true);
    expect(startHostOf([{ intent: 'Open', goto: '/relative' }])).toBe('');
  });
});

describe('signing needs a start host', () => {
  it('refuses steps whose start host cannot be told from the document', () => {
    const relative = { name: 'prices', version: 1, steps: [{ intent: 'Open', goto: '/pricing' }] };
    expect(() => testSignature(relative, { approvedBy: WHO })).toThrow(FIRST_STEP_GOTO);
    expect(() => testSignature({ ...relative, startUrl: 'https://example.com/' }, { approvedBy: WHO })).not.toThrow();
  });
});

describe('the name of the 0.2 signing domain', () => {
  it('stays, for the migratedFrom of key-pair statements that 0.3 re-signed from one', () => {
    expect(MAC_DOMAIN).toBe('pw-steps/2');
  });
});

describe('the hash of a document that 0.1.0 approved', () => {
  /**
   * A bot as 0.1.0 approved it, with the hash 0.1.0 computed for it (packages/engine/src/sign.ts at v0.1.0, run once to
   * make the value). Every approval signs this hash, so a change to canonicalize or scriptHash fails here.
   */
  const DOC_010 = { startUrl: 'https://erp.example.com/list', name: 'feed', version: 3, steps: [{ intent: 'Open the list', goto: 'https://erp.example.com/list' }, { intent: 'Click Export', click: { role: 'button', name: 'Export' } }] };
  const HASH_010 = '9c5225ac1dfa6db7b4ec0f0fc5cc43b28eb2f4598ff0411e3be4f0d3347f382a';

  it('is unchanged', () => {
    expect(scriptHash(DOC_010)).toBe(HASH_010);
    expect(scriptHash(structuredClone(DOC_010))).toBe(HASH_010);
  });
});
