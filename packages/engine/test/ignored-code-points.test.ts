import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ASCII_MAPPINGS, ASCII_MAPPINGS_UNICODE_VERSION } from '../src/ascii-mappings.js';
import { IGNORED_CODE_POINT_RANGES, IGNORED_CODE_POINTS_UNICODE_VERSION } from '../src/ignored-code-points.js';
import { canonicalize, verifyScript } from '../src/sign.js';
import { hostView, portableForm, portableHash, StatementError, statementFor, verifySignedSteps, withoutIgnoredCodePoints } from '../src/sign3.js';

const inTable = (cp: number) => IGNORED_CODE_POINT_RANGES.some(([a, b]) => cp >= a && cp <= b);
const hex = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const X = 'https://erp-test.example.com';
const docAt = (start: string, goto: string) => ({ name: 'orders', version: 1, startUrl: `${start}/login`, steps: [{ intent: 'Open', goto: `${start}/orders` }, { intent: 'Admin', goto }] });
const boundDigest = (d: unknown, start = X) => sha256(`pw-steps/3 portable\n${canonicalize(['u', new URL(start).origin, portableForm(d)])}`);

describe('the ignored code point table', () => {
  it('is generated from Unicode 18.0.0: 4,174 code points in 17 ascending, disjoint ranges, with the digest of the generator output', () => {
    expect(IGNORED_CODE_POINTS_UNICODE_VERSION).toBe('18.0.0');
    for (let i = 0; i < IGNORED_CODE_POINT_RANGES.length; i++) {
      const [a, b] = IGNORED_CODE_POINT_RANGES[i];
      expect(a).toBeLessThanOrEqual(b);
      if (i > 0) expect(a).toBeGreaterThan(IGNORED_CODE_POINT_RANGES[i - 1][1] + 1);
    }
    expect(IGNORED_CODE_POINT_RANGES).toHaveLength(17);
    const size = IGNORED_CODE_POINT_RANGES.reduce((n, [a, b]) => n + b - a + 1, 0);
    expect(size).toBe(4174);
    // The digest of the ranges as scripts/ignored-code-points.mjs writes them: a range moved or swapped fails here.
    expect(sha256(JSON.stringify(IGNORED_CODE_POINT_RANGES))).toBe('6c752644ca3f5a1089ecd5314abcf8ce52f0596fe258caa9459c18e304e7aa77');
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

describe('the ASCII mapping table', () => {
  it('is generated from Unicode 18.0.0: 1,234 code points above U+007F, each with the letters, digits, dots or hyphens UTS 46 maps it to, with the digest of the generator output', () => {
    expect(ASCII_MAPPINGS_UNICODE_VERSION).toBe('18.0.0');
    expect(ASCII_MAPPINGS).toHaveLength(1234);
    for (let i = 0; i < ASCII_MAPPINGS.length; i++) {
      const [cp, to] = ASCII_MAPPINGS[i];
      expect(cp).toBeGreaterThan(0x7f);
      if (i > 0) expect(cp).toBeGreaterThan(ASCII_MAPPINGS[i - 1][0]);
      expect(to, hex(cp)).toMatch(/^[a-z0-9.-]+$/);
      expect(inTable(cp), hex(cp)).toBe(false);
    }
    expect(sha256(JSON.stringify(ASCII_MAPPINGS))).toBe('89e9972688c360901513ea7a7bf1a7f8ebc7572f8efdf79b6b6a16744459da75');
    const mapping = new Map(ASCII_MAPPINGS);
    expect([0xdf, 0x17f, 0x1e9e, 0x209d, 0x3002, 0xa7f1, 0xff45, 0x1d6a6, 0x1df95].map((cp) => mapping.get(cp))).toEqual(['ss', 's', 'ss', 'w', '.', 's', 'e', 'ss', 'ss']);
  });

  it('replaces every code point of the table in the host view by the text it maps to', () => {
    const wrong = ASCII_MAPPINGS.filter(([cp, to]) => hostView(`a${String.fromCodePoint(cp)}b`) !== `a${to}b`).map(([cp]) => hex(cp));
    expect(wrong).toEqual([]);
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

  it.each(CASES)('%s in %s has a fixed host view and binds the document to a fixed portableHash', (name, wrapper, goto) => {
    expect(hostView(goto)).toBe(VIEWS[wrapper]);
    const d = docAt(X, goto);
    expect(portableHash(d)).toBe(HASHES[name][wrapper]);
    expect(portableHash(d)).toBe(boundDigest(d));
    expect(portableHash(docAt('https://erp.example.com', goto))).not.toBe(portableHash(d));
  });

  const PERCENT: Array<[string, string]> = [
    ['U+115F', '%E1%85%9F'],
    ['U+17B4', '%E1%9E%B4'],
    ['U+206A', '%E2%81%AA'],
    ['U+3164', '%E3%85%A4'],
    ['U+FFA0', '%EF%BE%A0'],
    ['U+1D173', '%F0%9D%85%B3'],
  ];
  it.each(PERCENT)('%s percent-encoded inside the start host binds the document', (_name, encoded) => {
    const goto = `//erp-te${encoded}st.example.com/x`;
    expect(hostView(goto)).toBe('//erp-test.example.com/x');
    const d = docAt(X, goto);
    expect(portableHash(d)).toBe(boundDigest(d));
    expect(portableHash(docAt('https://erp.example.com', goto))).not.toBe(portableHash(d));
  });

  it.each([
    ['a left-to-right mark (U+200E)', '\u200e'],
    ['a right-to-left override (U+202E)', '\u202e'],
    ['a tag character (U+E0041)', '\u{e0041}'],
  ])('binds a document whose step spells the start host with %s inside it', (_name, c) => {
    const d = docAt(X, `//erp-te${c}st.example.com/x`);
    expect(portableHash(d)).toBe(boundDigest(d));
  });
});

describe('the start host spelled with a code point that UTS 46 maps to ASCII', () => {
  // New in Unicode 18.0.0 (U+209D to U+209F, U+1D6A6, U+1DF95) or in 17.0 (U+A7F1): runtimes with older data do not
  // map them, and the fixed table decides instead. The fixed values are the bound form's digests.
  const S = 'https://www.zyx-class.example.com';
  const MAPPED: Array<[string, string, string, string]> = [
    ['U+209D', 'w', '//\u209dww.zyx-class.example.com/x', '5f8fb844de594c887d31da5782ce522a760a5e09d25fa3366252e06fee5517c0'],
    ['U+209E', 'y', '//www.z\u209ex-class.example.com/x', 'f0594744885c5f0399eb201d26ef053ef7ae42ccd531a974c62501eac33bfa46'],
    ['U+209F', 'z', '//www.\u209fyx-class.example.com/x', '65a82cdb68f93490e4c6ca1156a4c1fe80fd23d227a30d68dd1a23eb4a392dfa'],
    ['U+A7F1', 's', '//www.zyx-cla\ua7f1s.example.com/x', 'a55206f1f571e48a3d09c7eea392e09e02a5bbd5060c2dfa5c6ac031b88930e2'],
    ['U+1D6A6', 'ss', '//www.zyx-cla\u{1d6a6}.example.com/x', '1324dcde5f499c12e341333c4cde400244cab51e5581764b2027e887d4c30fed'],
    ['U+1DF95', 'ss', '//www.zyx-cla\u{1df95}.example.com/x', 'c42e74299d52f99d3200abce4e4455ed436557355bd22215d3d20a8eb19f38f7'],
  ];
  it.each(MAPPED)('%s, which UTS 46 maps to "%s", binds the document to a fixed portableHash on every runtime', (_name, _to, goto, hash) => {
    expect(hostView(goto)).toBe('//www.zyx-class.example.com/x');
    const d = docAt(S, goto);
    expect(portableHash(d)).toBe(hash);
    expect(portableHash(d)).toBe(boundDigest(d, S));
    expect(portableHash(docAt('https://erp.example.com', goto))).not.toBe(portableHash(d));
  });
});

describe('the start URL is held to the form a URL parser reads as written', () => {
  const REFUSED =
    'Write its start URL plainly, as https://host/…: no space or control character at either end, no tab or line break ' +
    'anywhere, no backslash before its query, no invisible character (such as a soft hyphen or a zero-width space) ' +
    'before its path, and a host of ASCII letters, digits, dots and hyphens or a bracketed IPv6 address. Write a name ' +
    'with other letters in its xn-- form.';
  const DOCUMENT = 'Only a step document with a name, a version and a start of its own can be signed.';
  /** The start URL as a document's own startUrl, and as its first goto in a document without one. */
  const AS: Array<[string, (u: string) => unknown]> = [
    ['its startUrl', (u) => ({ name: 'orders', version: 1, startUrl: u, steps: [{ intent: 'Open', goto: '/orders' }] })],
    ['its first goto', (u) => ({ name: 'orders', version: 1, steps: [{ intent: 'Open', goto: u }, { intent: 'Next', goto: '/orders' }] })],
  ];
  const fields = { kid: 'k', instance: 'i', by: 'a@example.com', at: 1_800_000_000, exp: 1_800_086_400, ai: { repair: false, pictures: false } };
  const thrown = (f: () => unknown): unknown => {
    try {
      f();
    } catch (err) {
      return err;
    }
    return undefined;
  };
  const SIX = ['\u115f', '\u17b4', '\u206a', '\u3164', '\uffa0', '\u{1d173}'];
  /** [row, start URL as written]; `H` stands for the host, replaced by a plain one and, in a second row, by one holding one of the six. */
  const FORMS: Array<[string, string]> = [
    ['an ignored code point in the host', 'https://erp-te\u00adst.example.com/login'],
    ['a leading space', ' https://H/login'],
    ['a trailing newline', 'https://H/login\n'],
    ['a tab inside the scheme', 'ht\ttps://H/login'],
    ['a tab inside the host', 'https://erp-te\tst.example.com/login'],
    ['a newline between // and the host', 'https://\nH/login'],
    ['no slash after the scheme, from which a URL parser would read a host', 'https:H/login'],
    ['one slash after the scheme, from which a URL parser would read a host', 'https:/H/login'],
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
    ['a percent-encoded letter in the host', 'https://%65rp-test.example.com/login'],
    ['percent-encoded dots in the host', 'https://erp-test%2Eexample%2Ecom/login'],
    ['U+3164 percent-encoded in the host', 'https://erp-te%E3%85%A4st.example.com/login'],
    ['U+115F percent-encoded in the host', 'https://erp-te%E1%85%9Fst.example.com/login'],
    ['U+FFA0 percent-encoded in lower case in the host', 'https://erp-te%ef%be%a0st.example.com/login'],
    ['U+1D173 percent-encoded in the host', 'https://erp-te%F0%9D%85%B3st.example.com/login'],
    ['U+A7F1 in the host, which UTS 46 maps to s', 'https://erp-te\ua7f1t.example.com/login'],
    ['a host in Unicode rather than in its xn-- form', 'https://b\u00fccher.example/login'],
    ['full-width letters in the host', 'https://\uff45\uff52\uff50-test.example.com/login'],
    ['ideographic full stops in the host', 'https://erp-test\u3002example\u3002com/login'],
    ['a division slash in the host, which a reader takes for a slash', 'https://erp-test.example.com\u2215evil.com/login'],
    ['a quote in the host', "http://o'brien.example/login"],
    ['an underscore in the host', 'https://erp_test.example.com/login'],
    ['a zone in an IPv6 host', 'https://[fe80::1%25eth0]/login'],
  ];
  const ROWS = FORMS.flatMap(([name, form], i): Array<[string, string]> => {
    const six = SIX[i % 6];
    const plain: [string, string] = [name, form.replace('H', 'erp-test.example.com')];
    if (form.includes('H')) return [plain, [`${name}, and ${hex(six.codePointAt(0) as number)} in the host`, form.replace('H', `erp-te${six}st.example.com`)]];
    if (form.includes('erp-te')) return [plain, [`${name}, and ${hex(six.codePointAt(0) as number)} in the host`, form.replace('erp-te', `erp-te${six}`)]];
    return [plain];
  });
  const REFUSALS = ROWS.flatMap(([name, url]) => AS.map(([as, make]): [string, string, string, (u: string) => unknown] => [name, as, url, make]));

  it.each(REFUSALS)('refuses %s, as %s', (_name, _as, startUrl, make) => {
    const d = make(startUrl);
    const hashError = thrown(() => portableHash(d));
    expect(hashError).toBeInstanceOf(Error);
    expect((hashError as Error).message).toBe(REFUSED);
    const error = thrown(() => statementFor(d, fields));
    expect(error).toBeInstanceOf(StatementError);
    expect((error as StatementError).code).toBe('document');
    expect((error as StatementError).message).toBe(`${DOCUMENT} ${REFUSED}`);
  });

  /** [row, start URL as written, the host it binds]. */
  const ACCEPTED: Array<[string, string, string]> = [
    ['a plain start', 'https://erp-test.example.com/login', 'erp-test.example.com'],
    ['an upper-case host', 'https://ERP-Test.Example.com/login', 'erp-test.example.com'],
    ['userinfo and a port', 'https://user:pw@erp-test.example.com:8443/login', 'erp-test.example.com:8443'],
    ['a percent-encoded at sign in the userinfo', 'https://us%40er@erp-test.example.com/login', 'erp-test.example.com'],
    ['the default port', 'https://erp-test.example.com:443/login', 'erp-test.example.com'],
    ['an IPv4 host and a port', 'http://10.0.0.5:8080/login', '10.0.0.5:8080'],
    ['an IPv6 host and a port', 'http://[::1]:8080/login', '[::1]:8080'],
    ['an IDN host in its xn-- form', 'https://xn--bcher-kva.example/login', 'xn--bcher-kva.example'],
    ['a trailing dot', 'https://erp-test.example.com./login', 'erp-test.example.com.'],
    ['no path', 'https://erp-test.example.com', 'erp-test.example.com'],
    ['a query right after the host', 'https://erp-test.example.com?x=1', 'erp-test.example.com'],
    ['a backslash in the query', 'https://erp-test.example.com/login?next=a\\b', 'erp-test.example.com'],
    ['an ignored code point in the path', 'https://erp-test.example.com/team\u200dpage', 'erp-test.example.com'],
  ];
  const ACCEPTANCES = ACCEPTED.flatMap(([name, url, bound]) =>
    AS.map(([as, make]): [string, string, string, string, (u: string) => unknown] => [name, as, url, bound, make]));
  it.each(ACCEPTANCES)('accepts %s, as %s, and a URL parser reads the host the authority as written names', (_name, _as, startUrl, bound, make) => {
    expect(statementFor(make(startUrl), fields).bind.start).toBe(bound);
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

describe('long step texts', () => {
  // Each `[` piece of a token once looked for its `]` along the rest of the token: seconds for these inputs.
  const LONG: Array<[string, string]> = [
    ['`[\u00e9:` repeated', '[\u00e9:'.repeat(333_334)],
    ['a host name and a letter, then `[:` repeated', `erp-test.example.coma${'[:'.repeat(500_000)}`],
  ];
  it.each(LONG)('checks a goto of 1 MB, %s, in under a second', (_name, goto) => {
    const d = docAt(X, goto);
    const t0 = performance.now();
    const hash = portableHash(d);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(hash).not.toBe(boundDigest(d));
  });
});

describe('the running Node agrees with the tables', () => {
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

  it('its URL parser maps no code point above U+007F to letters, digits, dots or hyphens other than the mapping table says (a newer Node that maps more fails here)', () => {
    // Mappings to other ASCII, such as `(1)`, never give a start host: plainStart allows only these characters in one.
    const mapping = new Map(ASCII_MAPPINGS);
    const wrong: string[] = [];
    for (let cp = 0x80; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      let hostname: string;
      try {
        hostname = new URL(`http://a${String.fromCodePoint(cp)}b.example/`).hostname;
      } catch {
        continue;
      }
      if (hostname.startsWith('xn--') || !/^[a-z0-9.-]+$/.test(hostname) || (hostname === 'ab.example' && inTable(cp))) continue;
      if (hostname !== `a${mapping.get(cp)}b.example`) wrong.push(`${hex(cp)} ${hostname}`);
    }
    expect(wrong).toEqual([]);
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
