import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { IGNORED_CODE_POINT_RANGES, IGNORED_CODE_POINTS_UNICODE_VERSION } from '../src/ignored-code-points.js';
import { canonicalize, verifyScript } from '../src/sign.js';
import { hostView, portableForm, portableHash, StatementError, statementFor, verifySignedSteps, withoutIgnoredCodePoints } from '../src/sign3.js';

const inTable = (cp: number) => IGNORED_CODE_POINT_RANGES.some(([a, b]) => cp >= a && cp <= b);
const hex = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const X = 'https://erp-test.example.com';
const boundDigest = (d: unknown) => sha256(`pw-steps/3 portable\n${canonicalize(['u', new URL(X).origin, portableForm(d)])}`);

describe('the ignored code point table', () => {
  it('is generated from Unicode 18.0.0: ascending, disjoint ranges holding the default-ignorable code points and those UTS 46 maps to nothing', () => {
    expect(IGNORED_CODE_POINTS_UNICODE_VERSION).toBe('18.0.0');
    for (let i = 0; i < IGNORED_CODE_POINT_RANGES.length; i++) {
      const [a, b] = IGNORED_CODE_POINT_RANGES[i];
      expect(a).toBeLessThanOrEqual(b);
      if (i > 0) expect(a).toBeGreaterThan(IGNORED_CODE_POINT_RANGES[i - 1][1] + 1);
    }
    const size = IGNORED_CODE_POINT_RANGES.reduce((n, [a, b]) => n + b - a + 1, 0);
    expect(size).toBe(4174);
    for (const cp of [0xad, 0x34f, 0x115f, 0x17b4, 0x180b, 0x200b, 0x200d, 0x2060, 0x206a, 0x3164, 0xfe0f, 0xfeff, 0xffa0, 0x1bca0, 0x1d173, 0xe0001, 0xe0100]) {
      expect(inTable(cp), hex(cp)).toBe(true);
    }
  });

  it('removes every code point of the table from a text and keeps the code points next to each range', () => {
    const notRemoved: string[] = [];
    for (const [a, b] of IGNORED_CODE_POINT_RANGES) {
      for (let cp = a; cp <= b; cp++) if (withoutIgnoredCodePoints(`a${String.fromCodePoint(cp)}b`) !== 'ab') notRemoved.push(hex(cp));
    }
    expect(notRemoved).toEqual([]);
    const notKept: string[] = [];
    for (const [a, b] of IGNORED_CODE_POINT_RANGES) {
      for (const cp of [a - 1, b + 1]) {
        if (inTable(cp) || (cp >= 0xd800 && cp <= 0xdfff)) continue;
        const text = `a${String.fromCodePoint(cp)}b`;
        if (withoutIgnoredCodePoints(text) !== text) notKept.push(hex(cp));
      }
    }
    expect(notKept).toEqual([]);
    expect(withoutIgnoredCodePoints('erp-te\u00adst.exa\u{e0041}mple.com')).toBe('erp-test.example.com');
  });
});

describe('the start host behind a code point that Node 22 refuses and Node 26 drops', () => {
  // Each binds the document on every runtime: the fixed values are the bound form's digests.
  const WRAPPERS: Array<[string, (h: string) => string]> = [
    ['//', (h) => `//${h}/x`],
    ['/\\', (h) => `/\\${h}/x`],
    ['\\\\', (h) => `\\\\${h}\\x`],
    ['https:\\\\', (h) => `https:\\\\${h}/x`],
  ];
  const VIEWS: Record<string, string> = {
    '//': '//erp-test.example.com/x',
    '/\\': '/\\erp-test.example.com/x',
    '\\\\': '\\\\erp-test.example.com\\x',
    'https:\\\\': 'https:\\\\erp-test.example.com/x',
  };
  const HASHES: Record<string, Record<string, string>> = {
    'U+115F': {
      '//': 'b6ed9624ae251dc043816e01a2bf91256afe084c861138f55ab558b9468e4ed7',
      '/\\': '282c1cfbe5264bc2425a650bc36c186a37a4c71a3fc08c23f9168130770d3fb6',
      '\\\\': 'e0517270b0d2e5aed22556f5f3e419f06e14fefc0d852348f3e2a4e0501ab9e3',
      'https:\\\\': '9f1445e8d21ca6dbff36ae758c7026c86b33f44cc60be8529f4eb18480d93f0d',
    },
    'U+17B4': {
      '//': '2a1d4d4ef40d6a3f5ea35c61b40f560727312bc030918bdd6d90819dc63ec6cc',
      '/\\': '668b50c4a850d861e5f6c2520ae9f0fa16ca3c9d1ad715292c6bc6c2b680cce4',
      '\\\\': 'f26a8f99ba0b8a82de897350fb1a440399f9b7f7afd2f48d51935ab2758ed042',
      'https:\\\\': '8d16a9f4f03971bdd8805b8f7d2b11032cbed5b02fdbef0e73d2df57e780d4ff',
    },
    'U+206A': {
      '//': '8e33d40ca9d9de7c47cac76f7262afe7898801cf940b7bf539faf52cc059df64',
      '/\\': 'fe99c21e99c18ac5ed8f6d56fbc4f687dcf20d9c1329e0d7510f25d1d9731b59',
      '\\\\': '07725598aad67963ee3e13bc6154eabb74ee8606e4f7e48d11b7beed1189c464',
      'https:\\\\': '4366409865163f7715904495462a1bfad917cf8aae8e6618edf3f10be3abaac3',
    },
    'U+3164': {
      '//': 'f8fac41e87cdf525dabbe49959ab2a12bd6379cea9e08395ec8122e9d2e91723',
      '/\\': 'f8eca5d447eb96a0f276f47e672593f2d4f531854a0373fb45d99444c98df9b8',
      '\\\\': 'f072a5742518fff1163f70c403b0c511c45a6ca02905dfe9c0e00a651e109fba',
      'https:\\\\': 'c0c0bb4b941f9f5b6dfc71406418a7d4ddc898e60991ee8eed6bb8ad75b14dc0',
    },
    'U+FFA0': {
      '//': 'd65114efd38859a8a949ff1b006f47675b1c007b8daf2ad68c4450ad7b5193a7',
      '/\\': '56b6f7e6b6d3c2b4497e07f4df39114ab5e447429877346bb03f831fbeda82c3',
      '\\\\': 'feae262fbc00ac3e26495c1fcab3934dd1792856cf716ff2cafde766e53e799e',
      'https:\\\\': '392049fe8979c09411d6fbe9f33b84e47505cdefca9ad7771a3c708f90471823',
    },
    'U+1D173': {
      '//': 'f8591746f3ad3550184ebcd1770ba42bd69aeefeeeda03ddd086df666923779a',
      '/\\': '859eb62cd54036602221d58c6ec90e187242cf4215b0c5eb11acf52dffd73f11',
      '\\\\': 'fb4b6e0c3e5f5abe538032e1ffd1f6d053aea5c5cf2cf7237793d25cb600bb87',
      'https:\\\\': 'b19a3b145ed61c49af6b1f0110a6c45159fad07a3d9a9d01557a1d3849a1ad45',
    },
  };
  const CASES = [0x115f, 0x17b4, 0x206a, 0x3164, 0xffa0, 0x1d173].flatMap((cp) => WRAPPERS.map(([w, wrap]): [string, string, string] => [hex(cp), w, wrap(`erp-te${String.fromCodePoint(cp)}st.example.com`)]));
  const doc = (start: string, goto: string) => ({ name: 'orders', version: 1, startUrl: `${start}/login`, steps: [{ intent: 'Open', goto: `${start}/orders` }, { intent: 'Admin', goto }] });

  it.each(CASES)('%s in %s has a fixed host view and binds the document to a fixed portableHash', (name, wrapper, goto) => {
    expect(hostView(goto)).toBe(VIEWS[wrapper]);
    const d = doc(X, goto);
    expect(portableHash(d)).toBe(HASHES[name][wrapper]);
    expect(portableHash(d)).toBe(boundDigest(d));
    expect(portableHash(doc('https://erp.example.com', goto))).not.toBe(portableHash(d));
  });

});

describe('the start URL is held to the form a URL parser reads as written', () => {
  const REFUSED =
    'Write its start URL plainly, as https://host/…: no space or control character at either end, no tab or line break ' +
    'anywhere, no backslash before its query, and no invisible character (such as a soft hyphen or a zero-width space) ' +
    'before its path.';
  const at = (startUrl: string) => ({ name: 'orders', version: 1, startUrl, steps: [{ intent: 'Open', goto: '/orders' }] });
  const fields = { kid: 'k', instance: 'i', by: 'a@example.com', at: 1_800_000_000, exp: 1_800_086_400, ai: { repair: false, pictures: false } };
  const SIX = ['\u115f', '\u17b4', '\u206a', '\u3164', '\uffa0', '\u{1d173}'];
  /** [row, start URL as written]; `H` stands for the host, replaced by a plain one and, in a second row, by one holding one of the six. */
  const FORMS: Array<[string, string]> = [
    ['an ignored code point in the host', 'https://erp-te\u00adst.example.com/login'],
    ['a leading space', ' https://H/login'],
    ['a trailing newline', 'https://H/login\n'],
    ['a tab inside the scheme', 'ht\ttps://H/login'],
    ['a tab inside the host', 'https://erp-te\tst.example.com/login'],
    ['a newline between // and the host', 'https://\nH/login'],
    ['backslashes after the scheme, from which a URL parser would read a host', 'https:\\\\H/login'],
    ['a slash and a backslash after the scheme, from which a URL parser would read a host', 'https:/\\H/login'],
    ['a third slash after the scheme, from which a URL parser would read a host', 'https:///H/login'],
    ['a third and a fourth slash after the scheme, from which a URL parser would read a host', 'https:////H/login'],
    ['a backslash after //, from which a URL parser would read a host', 'https://\\H/login'],
    ['a backslash in the path, which a URL parser reads as a slash', 'https://H/log\\in'],
    ['an ignored code point in the userinfo', 'https://us\u00ader@H/login'],
    ['an ignored code point in the port', 'https://H:84\u200b43/login'],
    ['an ignored code point in the host behind a third slash, from which a URL parser would read the host', 'https:///erp-te\u00adst.example.com/login'],
    ['an empty authority', 'https://'],
    ['an empty authority before a query', 'https://?q'],
    ['an empty authority before a fragment', 'https://#f'],
  ];
  const ROWS = FORMS.flatMap(([name, form], i): Array<[string, string]> => {
    const six = SIX[i % 6];
    const plain: [string, string] = [name, form.replace('H', 'erp-test.example.com')];
    if (form.includes('H')) return [plain, [`${name}, and ${hex(six.codePointAt(0) as number)} in the host`, form.replace('H', `erp-te${six}st.example.com`)]];
    if (form.includes('erp-te')) return [plain, [`${name}, and ${hex(six.codePointAt(0) as number)} in the host`, form.replace('erp-te', `erp-te${six}`)]];
    return [plain];
  });

  it.each(ROWS)('refuses %s', (_name, startUrl) => {
    const d = at(startUrl);
    expect(() => portableHash(d)).toThrow(REFUSED);
    let error: unknown;
    try {
      statementFor(d, fields);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(StatementError);
    expect((error as StatementError).code).toBe('document');
    expect((error as StatementError).message.endsWith(REFUSED)).toBe(true);
  });

  /** [row, start URL as written, the host it binds]. */
  const ACCEPTED: Array<[string, string, string]> = [
    ['a plain start', 'https://erp-test.example.com/login', 'erp-test.example.com'],
    ['an upper-case host', 'https://ERP-Test.Example.com/login', 'erp-test.example.com'],
    ['userinfo and a port', 'https://user:pw@erp-test.example.com:8443/login', 'erp-test.example.com:8443'],
    ['the default port', 'https://erp-test.example.com:443/login', 'erp-test.example.com'],
    ['an IPv6 host and a port', 'http://[::1]:8080/login', '[::1]:8080'],
    ['no path', 'https://erp-test.example.com', 'erp-test.example.com'],
    ['a query right after the host', 'https://erp-test.example.com?x=1', 'erp-test.example.com'],
    ['a backslash in the query', 'https://erp-test.example.com/login?next=a\\b', 'erp-test.example.com'],
    ['an ignored code point in the path', 'https://erp-test.example.com/team\u200dpage', 'erp-test.example.com'],
  ];
  it.each(ACCEPTED)('accepts %s, and a URL parser reads the host the authority as written names', (_name, startUrl, bound) => {
    expect(statementFor(at(startUrl), fields).bind.start).toBe(bound);
    // The authority as written, taken apart, is what the parser reads: nothing further right becomes the host.
    const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/\\?#]+)/.exec(startUrl)?.[1] as string;
    const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
    const colon = hostPort.lastIndexOf(':');
    const [host, port] = colon > hostPort.lastIndexOf(']') ? [hostPort.slice(0, colon), hostPort.slice(colon + 1)] : [hostPort, ''];
    const url = new URL(startUrl);
    expect(url.hostname).toBe(host.toLowerCase());
    expect(url.port).toBe(port === (url.protocol === 'https:' ? '443' : '80') ? '' : port);
  });
});

describe('the running Node agrees with the table', () => {
  it('its URL parser drops no code point the table keeps (a newer Node that drops more fails here)', () => {
    // Tab, LF and CR are dropped by the parser too; the host check removes them before anything else.
    const parserDrops = (cp: number) => {
      try {
        return new URL(`http://a${String.fromCodePoint(cp)}b.example/`).hostname === 'ab.example';
      } catch {
        return false;
      }
    };
    const missing: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp === 0x09 || cp === 0x0a || cp === 0x0d || (cp >= 0xd800 && cp <= 0xdfff)) continue;
      if (parserDrops(cp) && !inTable(cp)) missing.push(hex(cp));
    }
    expect(missing).toEqual([]);
  }, 120_000);
});

describe('stored signatures verify unchanged', () => {
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
  const base = [
    { intent: 'Open orders', goto: `${X}/orders?status=open` },
    { intent: 'Save', submit: { button: { role: 'button', name: 'Save' }, path: '/orders/save', host: 'erp-test.example.com' } },
  ];
  const portable = { name: 'orders-export', version: 3, startUrl: `${X}/login`, steps: base };
  const bound = { ...portable, steps: [...base, { intent: 'Admin', goto: '//erp-te\u00adst.example.com/admin' }] };
  // Signed by the engine before the table existed: pw-steps/3 envelopes with the RFC 8032 test key, and pw-steps/2 MACs.
  const STORED: Array<[string, unknown, string, string, string]> = [
    [
      'a portable document', portable, '1b24868630ea0d88079894073d6774098eb6b95343f114947806f9715c8da23e',
      'pw3.rfc8032-test1.eyJhaSI6eyJwaWN0dXJlcyI6ZmFsc2UsInJlcGFpciI6dHJ1ZX0sImF0IjoxODAwMDAwMDAwLCJiaW5kIjp7Imluc3RhbmNlIjoiaW5zdC10ZXN0Iiwic2l0ZUxvZ2luIjoiY3JlZC03Iiwic3RhcnQiOiJlcnAtdGVzdC5leGFtcGxlLmNvbSJ9LCJieSI6ImFwcHJvdmVyQGV4YW1wbGUuY29tIiwiZCI6InB3LXN0ZXBzLzMiLCJleHAiOjE4MzE1MzYwMDAsImhhc2giOiJlOGMwZjdkZWI5MjY1MDM1N2QwZTIzZDQwYWZiNTA0OTdiNWJjZTJhNWQwZjE0MWFiMzdiOWY0N2E1ZjJiNGYyIiwia2lkIjoicmZjODAzMi10ZXN0MSIsIm5hbWUiOiJvcmRlcnMtZXhwb3J0IiwicG9ydGFibGVIYXNoIjoiMWIyNDg2ODYzMGVhMGQ4ODA3OTg5NDA3M2Q2Nzc0MDk4ZWI2Yjk1MzQzZjExNDk0NzgwNmY5NzE1YzhkYTIzZSIsInZlcnNpb24iOjN9.t6vmigwFokbTbIlLaUVsc3Ua0c6hlRBMurBaK5ythGZ4wWoBsTbqLwuP1OhtVdycpB6JZelNDazSnJDKECYcCQ',
      '75f4aea8368fa47df5f6947bb41cf6916203109cfecadd5d2494cd73b8d48281',
    ],
    [
      'a bound document', bound, 'b68154bf7633cb582ec4fcfe05ef43c7034a9bbf315ff050580d04c6e6ca3af8',
      'pw3.rfc8032-test1.eyJhaSI6eyJwaWN0dXJlcyI6ZmFsc2UsInJlcGFpciI6dHJ1ZX0sImF0IjoxODAwMDAwMDAwLCJiaW5kIjp7Imluc3RhbmNlIjoiaW5zdC10ZXN0Iiwic2l0ZUxvZ2luIjoiY3JlZC03Iiwic3RhcnQiOiJlcnAtdGVzdC5leGFtcGxlLmNvbSJ9LCJieSI6ImFwcHJvdmVyQGV4YW1wbGUuY29tIiwiZCI6InB3LXN0ZXBzLzMiLCJleHAiOjE4MzE1MzYwMDAsImhhc2giOiIxNzE4NTZiNDAzYWRkMGEwMzRlNGNkNjgzNmY4ZjY2MzA5MTliNWQ0MjFhOWYzNTk5YjM4ODI1OTZkMWIyYTMxIiwia2lkIjoicmZjODAzMi10ZXN0MSIsIm5hbWUiOiJvcmRlcnMtZXhwb3J0IiwicG9ydGFibGVIYXNoIjoiYjY4MTU0YmY3NjMzY2I1ODJlYzRmY2ZlMDVlZjQzYzcwMzRhOWJiZjMxNWZmMDUwNTgwZDA0YzZlNmNhM2FmOCIsInZlcnNpb24iOjN9.Jwo4H6TZDa-I_YIP4VEOpagCeDpby7oHPphj4DhQPJ4y09uHpo0vg-p7CU8mtz0hHKDLfMR6s4FLaaOstob3Ag',
      '8f292a95babe69f7133619ba243a4ef92049d5dd582b7620be6d5439f06e0703',
    ],
  ];
  it.each(STORED)('%s: its pw-steps/3 envelope and its pw-steps/2 MAC verify, with the same portableHash', (_name, d, hash, envelope, mac) => {
    expect(portableHash(d)).toBe(hash);
    const check = verifySignedSteps(d, envelope, {
      keys: [createPublicKey(key)], trusted: ['06e3fd8fda29bb60ab59557de61edb0aecdb231134be30e75b455f8e1b792fa9'], siteLogin: 'cred-7', instance: 'inst-test', now: new Date(1_800_000_100_000),
    });
    expect(check.ok).toBe(true);
    expect(verifyScript(d, 'k-123', { approvedBy: 'jay@example.com', siteLoginId: 'cred-7', signature: mac })).toBe(true);
  });
});
