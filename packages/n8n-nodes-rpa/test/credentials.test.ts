import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createRequire } from 'node:module';
import { connect as netConnect, createServer, type AddressInfo, type Socket } from 'node:net';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { USE_CASE_WORDS } from 'n8n-rpa-engine';
import { NodeHelpers, type ICredentialType, type INodeParameters, type INodeProperties } from 'n8n-workflow';
import * as engine from 'n8n-rpa-engine';
import { selfSignedCert } from '../../engine/test/fake-runner-cert.js';
import { bound } from '../../engine/test/timing.js';
import { PlaywrightBrowserApi } from '../credentials/PlaywrightBrowserApi.credentials.js';
import { PlaywrightRedisApi } from '../credentials/PlaywrightRedisApi.credentials.js';
import { PlaywrightScriptSigningApi } from '../credentials/PlaywrightScriptSigningApi.credentials.js';
import { PlaywrightSiteLoginApi } from '../credentials/PlaywrightSiteLoginApi.credentials.js';
import { RpaControlApi } from '../credentials/RpaControlApi.credentials.js';
import { RpaDesktopRunnerApi } from '../credentials/RpaDesktopRunnerApi.credentials.js';
import { RpaQueueApi } from '../credentials/RpaQueueApi.credentials.js';
import { RpaSecretVariablesApi } from '../credentials/RpaSecretVariablesApi.credentials.js';
import { RpaStepVerifyApi } from '../credentials/RpaStepVerifyApi.credentials.js';
import { browserConfig, CREDENTIALS, desktopRunnerConfig, siteLoginConfig } from '../nodes/Playwright/config.js';
import { browserTestResult, CREDENTIAL_TEST_WAIT_MS, rpaControlTestResult, rpaQueueTestResult, scriptSigningResult, secretVariablesTestResult, siteLoginTestResult } from '../nodes/Playwright/credential-tests.js';
import { readInstancePolicy } from '../nodes/Playwright/policy.js';
import { fakeQueueControl, ok, type QueueHandler, type QueueReply } from './queue-control-fake.js';
import {
  keyExchangeSentence, loadControlProtocol, MAX_ANSWER_BYTES, RPA_CONTROL_CA_PRIVATE_KEY, RPA_CONTROL_CA_REFUSED, RPA_CONTROL_CREDENTIAL,
  RPA_CONTROL_KEY_ADDRESS_REFUSED, RPA_CONTROL_KEY_MISSING, RPA_CONTROL_KEY_UNBOUND, RPA_CONTROL_URL_MISSING, RPA_CONTROL_URL_REFUSED, rpaControlConfig,
  RPA_CONTROL_LEADER_WAIT_MS, rpaControlKeyElsewhere, rpaControlReplicasChanging, RPA_QUEUE, RPA_QUEUE_CREDENTIAL,
} from '../nodes/Playwright/control.js';
import { STEP_VERIFY_CREDENTIAL, stepSigningConfig } from '../nodes/Playwright/step-credentials.js';

// The Local Browser test needs playwright-core to find no Chromium. vi.hoisted runs before the imports above, so
// playwright-core reads this path when it loads. Vitest runs each test file in its own process (pool: 'forks'), so
// other files still find the installed browser.
vi.hoisted(() => {
  process.env.PLAYWRIGHT_BROWSERS_PATH = '/nonexistent-playwright-browsers';
});

const SECRET_FIELDS = ['password', 'sentinelPassword', 'totpSecret', 'token', 'secretKey', 'connectionLine', 'clientKey', 'privateKey', 'legacySecretKey'];

const V2 = [
  new PlaywrightBrowserApi(), new PlaywrightSiteLoginApi(), new PlaywrightScriptSigningApi(), new PlaywrightRedisApi(), new RpaDesktopRunnerApi(), new RpaSecretVariablesApi(),
  new RpaControlApi(), new RpaQueueApi(),
];
/** Every credential type the package registers. */
const ALL = [...V2, new RpaStepVerifyApi()];
type OptionLike = { name?: string; value?: unknown; description?: string };
/** Every text a user reads in the credential dialog (never `name` or `type`, which are identifiers). */
function texts(c: ICredentialType): string[] {
  const out = [c.displayName];
  const add = (p: INodeProperties) => {
    out.push(p.displayName, p.description ?? '', p.placeholder ?? '', p.hint ?? '');
    for (const o of (p.options ?? []) as (OptionLike & { displayName?: string; values?: INodeProperties[] })[]) {
      out.push(o.name ?? '', o.description ?? '', o.displayName ?? '');
      for (const v of o.values ?? []) add(v);
    }
  };
  for (const p of c.properties) add(p);
  return out.filter(Boolean);
}
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('RPA Redis credential', () => {
  const props = new PlaywrightRedisApi().properties;
  const byName = Object.fromEntries(props.map((p) => [p.name, p]));
  it('mirrors the fields the Redis guard store reads, with the TLS verification switch only under SSL', () => {
    expect(props.map((p) => [p.name, p.default])).toEqual([
      ['connectionType', 'server'], ['host', 'localhost'], ['port', 6379], ['sentinels', ''], ['masterName', ''], ['allowedMasterHosts', ''],
      ['database', 0], ['user', ''], ['password', ''], ['sentinelUser', ''], ['sentinelPassword', ''], ['allowWritesWithoutReplica', false],
      ['ssl', false], ['disableTlsVerification', false], ['disableSentinelTlsVerification', false],
    ]);
    expect(byName.disableTlsVerification.displayOptions).toEqual({ show: { ssl: [true] } });
    for (const p of props) expect(p.description, p.name).toBeTruthy();
  });
  it('Connection Type: Single Server (the default, so a credential saved before Sentinel stays one server) or Redis Sentinel', () => {
    expect(byName.connectionType).toMatchObject({ displayName: 'Connection Type', type: 'options', default: 'server' });
    expect(((byName.connectionType.options ?? []) as OptionLike[]).map((o) => [o.value, o.name])).toEqual([['server', 'Single Server'], ['sentinel', 'Redis Sentinel']]);
    // n8n fills a field a stored credential lacks with its default before the node reads it.
    const saved = { host: 'redis.internal', port: 6380, database: 2, user: 'rpa', password: 'redis-password-for-tests', ssl: false };
    const filled = NodeHelpers.getNodeParameters(props, saved as INodeParameters, true, false, null, null);
    expect(filled).toMatchObject({ ...saved, connectionType: 'server' });
  });
  it('Host and Port only for a single server; Sentinels, Master Name and the sentinel user and password only for Sentinel', () => {
    for (const name of ['host', 'port']) expect(byName[name].displayOptions, name).toEqual({ show: { connectionType: ['server'] } });
    for (const name of ['sentinels', 'masterName', 'allowedMasterHosts', 'sentinelUser', 'sentinelPassword', 'allowWritesWithoutReplica']) {
      expect(byName[name].displayOptions, name).toEqual({ show: { connectionType: ['sentinel'] } });
    }
    // Each TLS switch covers its own servers: the sentinels' one shows only with SSL and Sentinel.
    expect(byName.disableSentinelTlsVerification.displayOptions).toEqual({ show: { ssl: [true], connectionType: ['sentinel'] } });
    expect(byName.disableTlsVerification.description).toContain('it does not cover the sentinels');
    for (const name of ['database', 'user', 'password', 'ssl']) expect(byName[name].displayOptions, name).toBeUndefined();
    expect(byName.sentinels).toMatchObject({ displayName: 'Sentinels', type: 'string', placeholder: 'sentinel-1:26379, sentinel-2:26379, sentinel-3:26379' });
    expect(byName.masterName).toMatchObject({ displayName: 'Master Name', type: 'string', placeholder: 'mymaster' });
    expect(byName.sentinelPassword).toMatchObject({ displayName: 'Sentinel Password', typeOptions: { password: true } });
    expect(byName.allowedMasterHosts).toMatchObject({ displayName: 'Allowed Master Hosts', type: 'string', default: '' });
    expect(byName.allowedMasterHosts.description).toContain('The Redis password goes to whatever server the sentinels name');
  });
  it('Allow Writes Without a Replica is off by default and says what it gives up', () => {
    expect(byName.allowWritesWithoutReplica).toMatchObject({ displayName: 'Allow Writes Without a Replica', type: 'boolean', default: false });
    expect(byName.allowWritesWithoutReplica.description).toContain('can lose an open login breaker, a sign-in count or a run lock');
    expect(byName.allowWritesWithoutReplica.description).toContain("two runs can then hold one account's lock");
  });
});

describe('credential types', () => {
  it('have the CREDENTIALS names, and package.json registers each compiled file', () => {
    expect(V2.map((c) => c.name)).toEqual([
      CREDENTIALS.browser, CREDENTIALS.siteLogin, CREDENTIALS.signing, CREDENTIALS.redis, CREDENTIALS.desktopRunner, CREDENTIALS.secretVariables, RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL,
    ]);
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { n8n: { credentials: string[] } };
    for (const c of V2) expect(pkg.n8n.credentials).toContain(`dist/credentials/${c.constructor.name}.credentials.js`);
  });
  it('every credential display name starts with "RPA " (n8n lists credential types globally)', () => {
    expect(ALL.map((c) => c.displayName)).toEqual([
      'RPA Browser', 'RPA Site Login', 'RPA Step Signing', 'RPA Redis', 'RPA Desktop Runner', 'RPA Secret Variables', 'RPA Control', 'RPA Queue', 'RPA Step Verification',
    ]);
    for (const c of ALL) expect(c.displayName.startsWith('RPA ')).toBe(true);
  });
  it('names Playwright only where an operator needs it: the Browser Server protocol and the local install command', () => {
    const named = ALL.flatMap((c) => texts(c).filter((t) => /playwright/i.test(t)));
    expect(named).toEqual([
      'A browser server container, or a hosted browser endpoint that speaks the Playwright protocol, such as Browserless',
      "Install Chromium next to n8n: npx playwright install chromium. Development only: the browser runs with n8n's network access and files.",
    ]);
  });
  it('mask exactly the secret fields', () => {
    for (const c of ALL) {
      for (const p of c.properties) expect({ field: p.name, password: p.typeOptions?.password === true }).toEqual({ field: p.name, password: SECRET_FIELDS.includes(p.name) });
    }
  });
  it('the Connection Line is a password-type field that takes no expression, in both credentials', () => {
    for (const c of [new RpaDesktopRunnerApi(), new PlaywrightBrowserApi()]) {
      expect(c.properties.find((p) => p.name === 'connectionLine'), c.name).toMatchObject({
        displayName: 'Connection Line', type: 'string', default: '', noDataExpression: true, typeOptions: { password: true },
      });
    }
  });
  it('declare a themed icon (the same file for light and dark) that exists, and a documentation URL', () => {
    for (const c of ALL) {
      expect(c.icon).toEqual({ light: 'file:rpa.svg', dark: 'file:rpa.svg' }); // one icon: it reads on both themes
      expect(existsSync(new URL('../credentials/rpa.svg', import.meta.url))).toBe(true);
      expect(() => new URL(String(c.documentationUrl))).not.toThrow();
    }
  });
  it('no text in the credential dialogs uses a use-case word', () => {
    for (const c of ALL) for (const t of texts(c)) expect({ credential: c.name, text: t, match: USE_CASE_WORDS.test(t) }).toMatchObject({ match: false });
  });
  it('RPA Browser: fields, defaults and a start command per mode', () => {
    const props = new PlaywrightBrowserApi().properties;
    const byName = Object.fromEntries(props.map((p) => [p.name, p]));
    expect(props.filter((p) => p.type !== 'notice').map((p) => p.name)).toEqual(['mode', 'connectionLine', 'wsUrl', 'token', 'fingerprint', 'privateNetwork', 'headless', 'slowMo']);
    expect(byName.connectionLine).toMatchObject({ placeholder: 'rpa-browser://<address>:3000/#token=…&fingerprint=…', displayOptions: { show: { mode: ['playwright'] } } });
    expect(byName.connectionLine.description).toBe(
      'The one line the Windows installer prints for the browser. It holds the address, the token and the certificate fingerprint: keep it as secret as the token. When it is filled, Endpoint URL, Token and Certificate Fingerprint are not used.',
    );
    expect(byName.mode.default).toBe('playwright');
    expect(((byName.mode.options ?? []) as OptionLike[]).map((o) => [o.value, o.name])).toEqual([
      ['playwright', 'Browser Server'], ['cdp', 'Chrome DevTools Protocol (CDP)'], ['local', 'Local Browser (Development Only)'],
    ]);
    expect(byName.wsUrl).toMatchObject({ displayName: 'Endpoint URL', default: 'ws://browser:3000/' });
    expect(byName.token).toMatchObject({ displayName: 'Token', hint: 'Never put the token in the URL' });
    expect(byName.privateNetwork).toMatchObject({ displayName: 'Private Network Endpoint', type: 'boolean', default: false });
    expect(byName.slowMo).toMatchObject({ displayName: 'Slow Motion (ms)', type: 'number', default: 0, typeOptions: { minValue: 0, maxValue: 2000 } });
    expect(byName.slowMo.displayOptions).toBeUndefined(); // every mode
    const notice = (mode: string) =>
      props.filter((p) => p.type === 'notice' && p.displayOptions?.show?.mode?.includes(mode)).map((p) => p.displayName).join(' ');
    expect(notice('playwright')).toContain('docker compose up -d browser');
    expect(notice('playwright')).toContain('README: Where the browser runs');
    expect(notice('playwright')).toContain('BROWSER_TOKEN');
    expect(notice('playwright')).toContain('which the installer prints when it finishes and, on that machine as an administrator, & "C:\\Program Files\\RPA Runner\\rpa.cmd" connection -ShowTokens prints again');
    expect(notice('playwright')).toContain('paste the browser\'s Connection Line');
    expect(notice('playwright')).toContain('Private Network Endpoint stays off');
    expect(notice('local')).toContain('npx playwright install chromium');
    expect(notice('cdp').length).toBeGreaterThan(20);
  });
  it('RPA Browser: the fields that decide where the browser runs and what gets the token take no expression', () => {
    const props = new PlaywrightBrowserApi().properties;
    const fixed = ['mode', 'connectionLine', 'wsUrl', 'token', 'fingerprint', 'privateNetwork'];
    for (const name of fixed) expect(props.find((p) => p.name === name)?.noDataExpression, name).toBe(true);
    // Saved earlier, or through the API, with an expression: n8n keeps the "=" on save and drops it on a run (as
    // CredentialsHelper.applyDefaultsAndOverwrites calls getNodeParameters), so the text is never evaluated. The run stops
    // on a configuration error that names the field: item data never chooses where the token goes.
    const base = { mode: 'cdp', wsUrl: 'wss://cdp.example.com/', token: 't'.repeat(40) };
    for (const [field, value, label] of [
      ['wsUrl', '=wss://{{ $json.host }}/', 'Endpoint URL'],
      ['wsUrl', '={{ $json.endpoint }}', 'Endpoint URL'],
      ['token', '={{ $json.token }}', 'Token'],
      ['mode', '={{ $json.mode }}', 'Mode'],
      ['privateNetwork', '={{ $json.private }}', 'Private Network Endpoint'],
    ] as const) {
      const saved = NodeHelpers.getNodeParameters(props, { ...base, [field]: value }, false, false, null, null) ?? {};
      expect(saved[field], field).toBe(value);
      const read = NodeHelpers.getNodeParameters(props, saved, true, false, null, null) ?? {};
      expect(read[field], field).toBe(value.slice(1));
      expect(() => browserConfig(read as never), `${field} ${value}`).toThrow(`${label} in the RPA Browser credential must be typed in, not set with an expression.`);
    }
    // Typed values read as before.
    const typed = NodeHelpers.getNodeParameters(props, NodeHelpers.getNodeParameters(props, { ...base, privateNetwork: true }, false, false, null, null) ?? {}, true, false, null, null) ?? {};
    expect(browserConfig(typed as never)).toMatchObject({ mode: 'cdp', wsUrl: 'wss://cdp.example.com/', token: 't'.repeat(40), privateNetwork: true });
  });
  it('RPA Browser: Certificate Fingerprint (SHA-256) comes after Token and shows in Browser Server mode only', () => {
    const props = new PlaywrightBrowserApi().properties;
    const at = props.findIndex((p) => p.name === 'fingerprint');
    expect(props[at - 1]?.name).toBe('token');
    expect(props[at]).toEqual({
      displayName: 'Certificate Fingerprint (SHA-256)',
      name: 'fingerprint',
      type: 'string',
      default: '',
      noDataExpression: true,
      description:
        "Only for a browser server with its own certificate, such as the one the Windows installer sets up: paste the fingerprint it shows. Leave empty when n8n already trusts the server's certificate.",
      displayOptions: { show: { mode: ['playwright'] } },
    });
  });
  it('RPA Desktop Runner: says where its Connection Line and its three values come from', () => {
    const props = new RpaDesktopRunnerApi().properties;
    expect(props[0].displayName).toBe(
      'Paste the Connection Line the installer printed on the Windows machine. To print it again there, as an administrator: & "C:\\Program Files\\RPA Runner\\rpa.cmd" connection -ShowTokens',
    );
    expect(props.find((p) => p.name === 'fingerprint')?.description).toContain('as rpa connection prints it');
    // The installer and its closing lines name the rpa command; the credentials name it too, not the script behind it.
    expect(JSON.stringify(props)).not.toContain('Show-RpaConnection');
    const line = props.find((p) => p.name === 'connectionLine');
    expect(line).toMatchObject({ placeholder: 'rpa-runner://<address>:8765/rpa/v1#token=…&fingerprint=…' });
    expect(line?.description).toBe(
      'The one line the Windows installer prints for the runner. It holds the address, the token and the certificate fingerprint: keep it as secret as the token. When it is filled, the three fields below are not used.',
    );
  });
  it('RPA Desktop Runner: a saved credential keeps working through what n8n does to it on save and on read', () => {
    const props = new RpaDesktopRunnerApi().properties;
    // n8n drops the values of fields displayOptions hide: the dialog saves getNodeParameters(…, false, false) and a run
    // reads getNodeParameters(…, true, false). No field of this credential may be hidden, or old credentials would empty.
    for (const p of props) expect(p.displayOptions, p.name).toBeUndefined();
    const separate: INodeProperties = { displayName: 'Switch', name: 'separate', type: 'boolean', default: false };
    const switched = [...props, separate].map((p): INodeProperties => (p.name === 'url' ? { ...p, displayOptions: { show: { separate: [true] } } } : p));
    expect(NodeHelpers.getNodeParameters(switched, { url: 'wss://x' }, true, false, null, null)?.url).toBeUndefined(); // the drop itself
    const saved = (data: INodeParameters) => NodeHelpers.getNodeParameters(props, data, false, false, null, null) ?? {};
    const read = (data: INodeParameters) => desktopRunnerConfig(NodeHelpers.getNodeParameters(props, saved(data), true, false, null, null) ?? {});
    const fields = { url: 'wss://runner.example.net:8765/rpa/v1', token: 'saved-token', fingerprint: 'ab'.repeat(32) };
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/connection-lines.json', import.meta.url), 'utf8')) as { samples: { kind: string; line: string; url: string; token: string; fingerprint: string }[] };
    const runners = fixture.samples.filter((s) => s.kind === 'runner');
    expect(runners.length).toBeGreaterThan(0);
    // As saved before the Connection Line existed: the three fields only.
    expect(read(fields)).toEqual(fields);
    for (const s of runners) {
      expect(read({ connectionLine: s.line })).toEqual({ url: s.url, token: s.token, fingerprint: s.fingerprint });
      // Both filled: the Connection Line wins, as it always has.
      expect(read({ ...fields, connectionLine: s.line })).toEqual({ url: s.url, token: s.token, fingerprint: s.fingerprint });
    }
  });
  it('RPA Secret Variables: name and value pairs, the value a password-type field, and what the node does with them', () => {
    const c = new RpaSecretVariablesApi();
    expect({ name: c.name, displayName: c.displayName }).toEqual({ name: 'rpaSecretVariablesApi', displayName: 'RPA Secret Variables' });
    const [about, variables, typedInto, requirePolicy, ...rest] = c.properties;
    expect(rest).toEqual([]);
    expect(requirePolicy.name).toBe('requireInstancePolicy');
    expect(about.type).toBe('notice');
    for (const text of ['{{var.name}}', 'Run Steps', 'masks', 'Only signed steps type one', 'at least 4 characters', 'Options → Variables']) expect(about.displayName, text).toContain(text);
    expect(variables).toMatchObject({ displayName: 'Variables', name: 'variables', type: 'fixedCollection', typeOptions: { multipleValues: true }, default: {} });
    const [pair] = (variables.options ?? []) as { name: string; values: INodeProperties[] }[];
    expect(pair.name).toBe('values');
    expect(pair.values.map((v) => [v.name, v.type, v.typeOptions?.password === true])).toEqual([['name', 'string', false], ['value', 'string', true]]);
    // Optional, typed in (never an expression), one app or host per line; the description says what an empty field allows.
    expect(typedInto).toMatchObject({ displayName: 'May Be Typed Into', name: 'mayBeTypedInto', type: 'string', default: '', noDataExpression: true, typeOptions: { rows: 3 } });
    expect(typedInto.required).toBeUndefined();
    expect(typedInto.placeholder).toBe('ErpDemo.exe\nerp.example.com');
    expect(typedInto.description).toBe(
      "Where these values may be typed, one per line: an app's program file name for desktop steps (ErpDemo.exe), or a site's exact host for browser steps (erp.example.com). A desktop run of an app not listed is refused before the app starts, and a browser step is refused before it types a value on a site not listed. Empty means the values may be typed into any app or site the signed steps use.",
    );
  });
  it('RPA Site Login: the login page, the secrets, the six allowlist fields and the switch for approved requests, in order', () => {
    const props = new PlaywrightSiteLoginApi().properties.filter((p) => p.type !== 'notice');
    expect(props.map((p) => [p.name, p.displayName])).toEqual([
      ['loginUrl', 'Login Page URL'], ['username', 'Username'], ['password', 'Password'], ['totpSecret', 'TOTP Secret'],
      ['navHosts', 'Sites the Browser May Open'], ['subresourceHosts', 'Sites It May Load Files From'],
      ['frameHosts', 'Sites Allowed in Embedded Frames'], ['login', 'Pages Where the Password May Be Typed'], ['allowedSubmits', 'Forms It May Submit'],
      ['approversMayAllowRequests', 'Approvers May Allow Requests'], ['readPosts', 'Requests That Only Read'],
      ['requireInstancePolicy', 'Require Instance Policy'],
    ]);
    const approvers = props.find((p) => p.name === 'approversMayAllowRequests');
    // Off by default: n8n stores no value left at its default and fills the default in on every run, so a Site Login
    // saved before the field existed reads as one left untouched (R1, revised): both keep the strict rule.
    expect(approvers).toMatchObject({ type: 'boolean', default: false, noDataExpression: true });
    const base = { loginUrl: 'https://example.com/login', username: 'u', password: 'p' };
    const props2 = new PlaywrightSiteLoginApi().properties;
    for (const [given, want] of [[undefined, true], [false, true], [true, undefined]] as const) {
      const data = given === undefined ? base : { ...base, approversMayAllowRequests: given };
      // As n8n saves it (defaults dropped) and reads it on a run (defaults filled in).
      const saved = NodeHelpers.getNodeParameters(props2, data, false, false, null, null) ?? {};
      const read = NodeHelpers.getNodeParameters(props2, saved, true, false, null, null) ?? {};
      expect(siteLoginConfig(read as never).policy.signedRequestsNeedForms, String(given)).toBe(want);
    }
    expect(props.find((p) => p.name === 'navHosts')?.description).toContain("Empty means the login page's site only");
    // Frame-host to frame-host requests pass in every run but AI repair's session and proof (noWritePolicy): the field says so.
    expect(props.find((p) => p.name === 'frameHosts')?.description).toBe(
      'Hosts embedded frames (for example a CAPTCHA widget) may load, one per line. Never opened as pages. Frames on these sites may send requests to one another, writes included, at any time in a run except during AI repair and its proof: list only the sites a frame needs, such as a CAPTCHA or a sign-in widget.',
    );
    expect(props.find((p) => p.name === 'login')?.description).toBe(
      "Every address of the sign-in, as host/path, one per line: each page the address bar shows (user name, password, code) and each address a sign-in form posts to, which the address bar does not show (the run's error names it). Empty means the login page.",
    );
    const reads = props.find((p) => p.name === 'readPosts');
    expect(reads?.placeholder).toBe('POST example.com/sap/opu/odata/sap/ZLINEITEMS_SRV/$batch');
    for (const text of ['letters, digits and _ . ( ) = ~ -', '%3D', 'ZSRV;v=0002', 'without any check of what they send', 'On SAP the same endpoints also save data',
      'an SAP user that can only display', 'not *', 'Forms It May Submit']) expect(reads?.description, text).toContain(text);
    expect(reads?.description).not.toMatch(/any text|Playwright/);
  });
  it('Require Instance Policy: on RPA Site Login and RPA Secret Variables, a literal switch, off by default and for every credential saved before it', () => {
    const texts = {
      playwrightSiteLoginApi:
        'Whether the RPA node may use this sign-in only on an n8n process that runs under a valid instance policy (RPA_POLICY_FILE or RPA_POLICY). On, a run on a process without one stops with policy_invalid before its user name, password or TOTP Secret is used. Off (the default, and every credential saved before this field): used as before.',
      rpaSecretVariablesApi:
        'Whether the RPA node may use these values only on an n8n process that runs under a valid instance policy (RPA_POLICY_FILE or RPA_POLICY). On, a run on a process without one stops with policy_invalid before any of them is used. Off (the default, and every credential saved before this field): used as before.',
    };
    for (const c of [new PlaywrightSiteLoginApi(), new RpaSecretVariablesApi()]) {
      const props = c.properties;
      const field = props.find((p) => p.name === 'requireInstancePolicy');
      expect(field, c.name).toEqual({
        displayName: 'Require Instance Policy', name: 'requireInstancePolicy', noDataExpression: true, type: 'boolean', default: false, description: texts[c.name as keyof typeof texts],
      });
      // The last field, so the form keeps its order for everything saved before.
      expect(props[props.length - 1]).toBe(field);
      // As n8n saves it (defaults dropped) and reads it on a run (defaults filled in): absent reads as off.
      for (const [given, want] of [[undefined, false], [false, false], [true, true]] as const) {
        const data = given === undefined ? {} : { requireInstancePolicy: given };
        const saved = NodeHelpers.getNodeParameters(props, data, false, false, null, null) ?? {};
        const read = NodeHelpers.getNodeParameters(props, saved, true, false, null, null) ?? {};
        expect(read.requireInstancePolicy, `${c.name} ${String(given)}`).toBe(want);
      }
    }
  });
  it('RPA Site Login: the fields that decide where steps may go and what they may post take no expression', () => {
    const props = new PlaywrightSiteLoginApi().properties;
    const fixed = ['loginUrl', 'navHosts', 'subresourceHosts', 'frameHosts', 'login', 'allowedSubmits', 'approversMayAllowRequests', 'readPosts', 'requireInstancePolicy'];
    for (const name of fixed) expect(props.find((p) => p.name === name)?.noDataExpression, name).toBe(true);
    // The account's values may come from items (one Site Login, many accounts).
    for (const name of ['username', 'password', 'totpSecret']) expect(props.find((p) => p.name === name)?.noDataExpression, name).toBeUndefined();
    // A credential saved before, with an expression in one of these fields: n8n keeps the "=" on save, and on a run
    // (getNodeParameters with defaults, as CredentialsHelper.applyDefaultsAndOverwrites calls it) drops the "=" of a
    // noDataExpression field before expressions are resolved. The text is never evaluated: the run stops on a
    // configuration error that names the field, and nothing is allowed.
    const base = { loginUrl: 'https://example.com/login', username: 'u', password: 'p' };
    for (const [field, label] of [['allowedSubmits', 'Form'], ['readPosts', 'Read-only request']]) {
      const saved = NodeHelpers.getNodeParameters(props, { ...base, [field]: '={{ $json.forms }}' }, false, false, null, null) ?? {};
      expect(saved[field]).toBe('={{ $json.forms }}');
      const read = NodeHelpers.getNodeParameters(props, saved, true, false, null, null) ?? {};
      expect(read[field]).toBe('{{ $json.forms }}');
      expect(() => siteLoginConfig(read as never), field).toThrow(new RegExp(`^${label} `));
    }
  });
  it('RPA Step Signing: Signing Key with a hint that needs no terminal', () => {
    const key = new PlaywrightScriptSigningApi().properties.find((p) => p.name === 'secretKey');
    expect(key).toMatchObject({
      displayName: 'Signing Key', hint: 'Let your password manager generate a password of 32 or more characters, and paste it here', typeOptions: { password: true }, required: true,
    });
    // n8n has no way to generate a credential value (n8n-workflow ICredentialType and INodePropertyTypeOptions): no terminal command either.
    expect(JSON.stringify(new PlaywrightScriptSigningApi().properties)).not.toMatch(/openssl|terminal/);
  });
  it('RPA Step Signing: Key Type first, Ed25519 or HMAC (0.2), and one notice for the type chosen', () => {
    const props = new PlaywrightScriptSigningApi().properties;
    expect(props.map((p) => [p.name, p.type, p.displayOptions?.show?.keyType])).toEqual([
      ['keyType', 'options', undefined], ['ed25519Notice', 'notice', ['ed25519']], ['notice', 'notice', ['hmac']],
      ['keyId', 'string', ['ed25519']], ['privateKey', 'string', ['ed25519']], ['secretKey', 'string', ['hmac']],
    ]);
    const keyType = props[0];
    expect(keyType).toMatchObject({ displayName: 'Key Type', default: 'hmac', noDataExpression: true });
    expect(keyType.description).toBe('Choose Ed25519 for a new key. HMAC (0.2) keeps the shared key of an existing credential working.');
    expect((keyType.options as OptionLike[]).map((o) => [o.value, o.name, o.description])).toEqual([
      ['ed25519', 'Ed25519', 'A key pair: this credential signs with the private key, and Run Steps checks with the public key in RPA Step Verification, which cannot sign'],
      ['hmac', 'HMAC (0.2)', 'One shared key that both signs and checks, as credentials made before key pairs use'],
    ]);
    expect(props[1].displayName).toBe(
      'Sign Steps signs approved steps with this private key. Runs check them with its public key in the RPA Step Verification credential, so the workflows that run bots never hold this one.',
    );
    expect(props[2].displayName).toBe(
      'Sign Steps signs Repaired steps with this key, and Run Steps refuses steps whose signature does not match it. Use 32 or more random characters, for example a password your password manager generates.',
    );
    expect(props[3]).toMatchObject({
      displayName: 'Key ID', default: '', required: true, noDataExpression: true, placeholder: 'approvals-2026',
      description: 'A name for this key pair, signed into every approval: 1 to 64 letters, digits, - or _. Give its public key the same Key ID in RPA Step Verification.',
    });
    expect(props[4]).toMatchObject({
      displayName: 'Private Key', default: '', required: true, typeOptions: { password: true }, placeholder: '-----BEGIN PRIVATE KEY-----…',
      description: 'The Ed25519 private key in PKCS#8 PEM form: the whole block, from its BEGIN PRIVATE KEY line to its END PRIVATE KEY line. Share it with no one: the workflows that run bots get RPA Step Verification instead.',
    });
    // External Secrets fill a secret field with an expression: the private key takes one, as the Signing Key does.
    expect(props[4].noDataExpression).toBeUndefined();
    expect(props[5].noDataExpression).toBeUndefined();
  });
  it('RPA Step Signing: a credential saved before Key Type reads as HMAC (0.2) with its Signing Key, through what n8n does on save and on read', () => {
    const props = new PlaywrightScriptSigningApi().properties;
    const saved = (data: INodeParameters) => NodeHelpers.getNodeParameters(props, data, false, false, null, null) ?? {};
    const read = (data: INodeParameters) => NodeHelpers.getNodeParameters(props, saved(data), true, false, null, null) ?? {};
    const old = { secretKey: 'hmac-signing-key-0123456789abcdef' };
    expect(read(old)).toMatchObject({ keyType: 'hmac', secretKey: old.secretKey });
    expect(stepSigningConfig(read(old), engine)).toEqual({ keyType: 'hmac', secretKey: old.secretKey });
    expect(scriptSigningResult(read(old), engine)).toEqual({ status: 'OK', message: 'Signing key accepted' });
    // An Ed25519 credential stores its type and keeps its key; the hidden Signing Key is dropped.
    const ed = { keyType: 'ed25519', keyId: 'approvals-2026', privateKey: 'p', secretKey: old.secretKey };
    expect(saved(ed)).toEqual({ keyType: 'ed25519', keyId: 'approvals-2026', privateKey: 'p' });
    expect(read(ed)).toMatchObject({ keyType: 'ed25519', keyId: 'approvals-2026', privateKey: 'p' });
    expect(read(ed).secretKey).toBeUndefined();
  });
  it('RPA Step Verification: public keys with a Key ID and a use, Revoked Versions and a Legacy HMAC Key, in order', () => {
    const c = new RpaStepVerifyApi();
    expect(c.name).toBe(STEP_VERIFY_CREDENTIAL);
    expect(c.properties.map((p) => [p.name, p.type])).toEqual([
      ['about', 'notice'], ['keys', 'fixedCollection'], ['revokedVersions', 'string'], ['legacySecretKey', 'string'], ['legacyNotice', 'notice'],
    ]);
    const [about, keys, revoked, legacy] = c.properties;
    expect(about.displayName).toBe(
      'Run Steps checks signed steps with the public keys listed here. A public key cannot approve anything: while Legacy HMAC Key is empty, a workflow that has this credential can run approved steps but cannot approve any. Each public key comes from an RPA Step Signing credential with Key Type Ed25519.',
    );
    expect(keys).toMatchObject({ displayName: 'Public Keys', typeOptions: { multipleValues: true }, placeholder: 'Add Public Key' });
    const row = (keys.options as { name: string; displayName: string; values: INodeProperties[] }[])[0];
    expect([row.name, row.displayName]).toEqual(['values', 'Public Key']);
    expect(row.values.map((p) => [p.name, p.displayName, p.type, p.default, p.noDataExpression, p.typeOptions?.password])).toEqual([
      ['keyId', 'Key ID', 'string', '', true, undefined], ['publicKey', 'Public Key', 'string', '', true, undefined], ['use', 'Use', 'options', 'instance', true, undefined],
    ]);
    expect(row.values.map((p) => p.description)).toEqual([
      'The Key ID of the RPA Step Signing credential that holds the private key: 1 to 64 letters, digits, - or _',
      'The Ed25519 public key in PEM form, from -----BEGIN PUBLIC KEY----- to -----END PUBLIC KEY-----. Never a private key: this field is not masked.',
      'What this key is trusted for',
    ]);
    expect((row.values[2].options as OptionLike[]).map((o) => [o.value, o.name, o.description])).toEqual([
      ['instance', 'This Instance', 'Run Steps on this n8n accepts the steps this key signed'],
    ]);
    expect(revoked).toMatchObject({ displayName: 'Revoked Versions', default: '', noDataExpression: true, placeholder: 'orders-export: below 7' });
    expect(revoked.description).toBe(
      'One bot per line, as <bot name>: below <version>. Run Steps refuses the versions of that bot below the number, even with a valid signature. Use it when an approved version must never run again.',
    );
    expect(legacy).toMatchObject({ displayName: 'Legacy HMAC Key', default: '', noDataExpression: true, typeOptions: { password: true } });
    expect(legacy.description).toBe(
      'The Signing Key of an HMAC (0.2) RPA Step Signing credential, so that bots approved with it keep running until they are approved again with a key pair. A key that checks these approvals can also make them: whoever can use this credential can approve steps in the 0.2 format, and runs accept them while the key is set. Leave it empty once no 0.2 approval remains.',
    );
    // It has no private key field, and no field that holds a value is hidden (n8n would drop a hidden field's value).
    expect(JSON.stringify(c.properties)).not.toMatch(/privateKey/);
    for (const p of c.properties.filter((x) => x.type !== 'notice')) expect(p.displayOptions, p.name).toBeUndefined();
  });
  it('RPA Step Verification: a filled Legacy HMAC Key shows a notice that the credential can then approve 0.2 steps', () => {
    const c = new RpaStepVerifyApi();
    const notice = c.properties.find((p) => p.name === 'legacyNotice')!;
    expect(notice.displayName).toBe(
      'This credential holds a Legacy HMAC Key, which can approve steps as well as check them: anyone who can use this credential can approve steps in the 0.2 format, and runs accept them while the key is set. Approving and running are separate only when this field is empty: approve each 0.2 bot again with a key pair, then empty it.',
    );
    const shown = (legacySecretKey?: string) => NodeHelpers.displayParameter(legacySecretKey === undefined ? {} : { legacySecretKey }, notice, null, null);
    expect([shown(), shown(''), shown('hmac-signing-key-0123456789abcdef')]).toEqual([false, false, true]);
    // The notices are the only properties shown or hidden by a value, and they store nothing.
    expect(c.properties.filter((p) => p.displayOptions).map((p) => [p.name, p.type])).toEqual([['legacyNotice', 'notice']]);
  });
  it('package.json registers exactly the credential types', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { n8n: { credentials: string[] }; homepage?: string };
    expect(pkg.n8n.credentials).toEqual([
      'dist/credentials/PlaywrightBrowserApi.credentials.js',
      'dist/credentials/PlaywrightSiteLoginApi.credentials.js',
      'dist/credentials/PlaywrightScriptSigningApi.credentials.js',
      'dist/credentials/PlaywrightRedisApi.credentials.js',
      'dist/credentials/RpaDesktopRunnerApi.credentials.js',
      'dist/credentials/RpaStepVerifyApi.credentials.js',
      'dist/credentials/RpaSecretVariablesApi.credentials.js',
      'dist/credentials/RpaControlApi.credentials.js',
      'dist/credentials/RpaQueueApi.credentials.js',
    ]);
    expect(() => new URL(String(pkg.homepage))).not.toThrow();
  });
});

describe('credential tests', () => {
  it('Browser: a closed port fails at once with the golden message, without the token or the query string', async () => {
    const port = await closedPort();
    const r = await browserTestResult({ mode: 'playwright', wsUrl: `ws://127.0.0.1:${port}/?token=abc123`, token: 'tok-7f3a9c' }, engine);
    expect(r).toEqual({
      status: 'Error',
      message: `Could not connect to the browser server at ws://127.0.0.1:${port}/. Is it running? With the compose stack: docker compose up -d browser; on a Windows machine, run & "C:\\Program Files\\RPA Runner\\rpa.cmd" status there in an administrator PowerShell (README: Where the browser runs).`,
    });
    expect(r.message).not.toContain('tok-7f3a9c');
    expect(r.message).not.toContain('abc123');
  });
  it('Browser: a local browser without Chromium fails with the golden message', async () => {
    expect(await browserTestResult({ mode: 'local' }, engine)).toEqual({ status: 'Error', message: 'Chromium not found. Run: npx playwright install chromium' });
  });
  it('Browser: the fingerprint reaches the engine, which refuses one beside a ws:// address and a malformed one before it connects', async () => {
    const fingerprint = Array.from({ length: 32 }, () => 'AA').join(':');
    expect(await browserTestResult({ mode: 'playwright', wsUrl: 'ws://127.0.0.1:3000/', fingerprint }, engine))
      .toEqual({ status: 'Error', message: 'A certificate fingerprint needs a wss:// Endpoint URL in Browser Server mode.' });
    expect(await browserTestResult({ mode: 'playwright', wsUrl: 'wss://browser.example.net/', fingerprint: 'AA:BB' }, engine))
      .toEqual({ status: 'Error', message: 'The certificate fingerprint must be 64 hexadecimal characters (SHA-256), with or without colons.' });
  });
  it('Browser: a number, a boolean, an object and an empty array as the fingerprint are refused by the engine, not read as no fingerprint', async () => {
    const wsUrl = `wss://127.0.0.1:${await closedPort()}/`;
    for (const fingerprint of [42, false, {}, []]) {
      expect(await browserTestResult({ mode: 'playwright', wsUrl, fingerprint }, engine), JSON.stringify(fingerprint))
        .toEqual({ status: 'Error', message: 'The certificate fingerprint must be 64 hexadecimal characters (SHA-256), with or without colons.' });
    }
  });
  it('Browser: a connection reports the major.minor browser server version the node needs', async () => {
    const stub = {
      openSession: async () => ({ close: async () => undefined }), createMasker: engine.createMasker, PLAYWRIGHT_VERSION: '1.63.0',
    } as unknown as Parameters<typeof browserTestResult>[1];
    expect(await browserTestResult({}, stub)).toEqual({ status: 'OK', message: 'Connected to the browser server (1.63)' });
    expect(await browserTestResult({ mode: 'playwright', wsUrl: 'wss://browser.example.net/ws?token=abc123' }, stub))
      .toEqual({ status: 'OK', message: 'Connected to the browser server (1.63); move the token from the URL to the Token field' });
    expect(engine.PLAYWRIGHT_VERSION.startsWith('1.63.')).toBe(true);
  });
  it('Browser: Test connection waits at most 10 s for a free session of a busy browser service', async () => {
    let deadline = 0;
    const stub = {
      openSession: async (o: { deadlineMs?: number }) => { deadline = o.deadlineMs ?? 0; return { close: async () => undefined }; },
      createMasker: engine.createMasker, PLAYWRIGHT_VERSION: '1.63.0',
    } as unknown as Parameters<typeof browserTestResult>[1];
    const t0 = Date.now();
    await browserTestResult({}, stub);
    expect(CREDENTIAL_TEST_WAIT_MS).toBe(10_000);
    expect(deadline).toBeGreaterThanOrEqual(t0 + 10_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 10_000);
  });
  it('Browser: a browser service whose sessions are all busy passes (its gate accepted the token first)', async () => {
    // The gate's answer when every session is in use (images/browser/gate): 503 with the body `rpa-browser busy`.
    const srv = createHttpServer((_q, res) => { res.statusCode = 404; res.end(); });
    srv.on('upgrade', (_q, socket) => {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nX-RPA-Browser: busy\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: 17\r\n\r\nrpa-browser busy\n');
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address() as AddressInfo;
    try {
      const t0 = Date.now();
      const r = await browserTestResult({ mode: 'playwright', wsUrl: `ws://127.0.0.1:${port}/`, token: 't'.repeat(32) }, engine, 1500);
      expect(r).toEqual({ status: 'OK', message: 'Connected; the browser service accepted the token but every browser session is busy right now' });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
      expect(Date.now() - t0).toBeLessThan(bound(4000, 10_000));
      const hinted = await browserTestResult({ mode: 'playwright', wsUrl: `ws://127.0.0.1:${port}/?token=abc123` }, engine, 0);
      expect(hinted).toEqual({
        status: 'OK', message: 'Connected; the browser service accepted the token but every browser session is busy right now; move the token from the URL to the Token field',
      });
    } finally { srv.closeAllConnections(); await new Promise((resolve) => srv.close(resolve)); }
  });
  it('Site Login: counts what the credential allows, or says what is wrong', () => {
    const base = { loginUrl: 'https://example.com/login', username: 'u', password: 'p' };
    expect(siteLoginTestResult(base)).toEqual({ status: 'OK', message: 'Valid: 1 site(s) the browser may open, 1 password page(s), 0 form(s) it may submit. Require Instance Policy: off.' });
    expect(siteLoginTestResult({ ...base, navHosts: 'files.example.com', allowedSubmits: 'POST example.com/a\nexample.com/b', requireInstancePolicy: true }))
      .toEqual({ status: 'OK', message: 'Valid: 2 site(s) the browser may open, 1 password page(s), 2 form(s) it may submit. Require Instance Policy: on.' });
    // As the node reads the switch: off only when false or absent.
    expect(siteLoginTestResult({ ...base, requireInstancePolicy: false }).message).toMatch(/Require Instance Policy: off\.$/);
    expect(siteLoginTestResult({ ...base, requireInstancePolicy: 'yes' }).message).toMatch(/Require Instance Policy: on\.$/);
    expect(siteLoginTestResult({ ...base, navHosts: '*.example.com' })).toEqual({ status: 'Error', message: '"*.example.com": wildcards are not allowed, list each exact host' });
  });
  it('Secret Variables: counts and names the variables, or says what is wrong without a value', () => {
    const pairs = (...values: { name: string; value: string }[]) => ({ variables: { values } });
    expect(secretVariablesTestResult(pairs({ name: 'password', value: 'Pw-5513-xyz' }, { name: 'pin', value: '4711' })))
      .toEqual({ status: 'OK', message: 'Valid: 2 secret variable(s): password, pin. Require Instance Policy: off.' });
    expect(secretVariablesTestResult({ requireInstancePolicy: true })).toEqual({ status: 'OK', message: 'Valid: 0 secret variable(s). Require Instance Policy: on.' });
    const short = secretVariablesTestResult(pairs({ name: 'pin', value: '471' }));
    expect(short).toEqual({
      status: 'Error',
      message: 'The secret variable "pin" in the RPA Secret Variables credential is shorter than 4 characters: a value that short cannot be masked without also hiding ordinary text. Put a value that is not secret in Options → Variables.',
    });
    const badName = secretVariablesTestResult(pairs({ name: 'Pw-5513-xyz', value: 'Pw-5513-xyz' }));
    expect(badName).toEqual({
      status: 'Error', message: 'The name of secret variable 1 in the RPA Secret Variables credential may only use letters, digits and _, and may not start with a digit.',
    });
    expect(secretVariablesTestResult(pairs({ name: '', value: 'Pw-5513-xyz' }))).toEqual({
      status: 'Error', message: 'Secret variable 1 in the RPA Secret Variables credential has a value but no name.',
    });
    expect(secretVariablesTestResult(pairs({ name: 'pw', value: 'Pw-5513-xyz' }, { name: 'pw', value: 'Other-5513' }))).toEqual({
      status: 'Error', message: 'The secret variable "pw" is listed twice in the RPA Secret Variables credential.',
    });
    // A row left empty is not a variable.
    expect(secretVariablesTestResult(pairs({ name: '', value: '' }, { name: ' pw ', value: 'Pw-5513-xyz' }))).toEqual({ status: 'OK', message: 'Valid: 1 secret variable(s): pw. Require Instance Policy: off.' });
  });
  it('Secret Variables: May Be Typed Into counts the apps and sites, or names the line that is neither, never a value', () => {
    const withTargets = (mayBeTypedInto: unknown) => ({ variables: { values: [{ name: 'pw', value: 'Pw-5513-xyz' }] }, mayBeTypedInto });
    expect(secretVariablesTestResult(withTargets('ErpDemo.exe\n\nerp.example.com\nhttps://Login.Example.com:8443\nerpdemo.EXE'))).toEqual({
      status: 'OK', message: 'Valid: 1 secret variable(s): pw. May be typed into 1 app(s) and 2 site(s) only. Require Instance Policy: off.',
    });
    expect(secretVariablesTestResult(withTargets('  \n'))).toEqual({ status: 'OK', message: 'Valid: 1 secret variable(s): pw. Require Instance Policy: off.' });
    const line = (n: number, rest: string) => `Line ${n} of May Be Typed Into in the RPA Secret Variables credential${rest}`;
    const refused = (mayBeTypedInto: unknown) => secretVariablesTestResult(withTargets(mayBeTypedInto));
    expect(refused('ErpDemo.exe\nC:\\Apps\\ErpDemo.exe')).toEqual({
      status: 'Error', message: line(2, ' ("C:\\Apps\\ErpDemo.exe"): it is neither a program file name such as ErpDemo.exe nor a site host such as erp.example.com.'),
    });
    expect(refused('erp.example.com/login?token=abc')).toEqual({
      status: 'Error', message: line(1, ' ("erp.example.com/login"): it is neither a program file name such as ErpDemo.exe nor a site host such as erp.example.com.'),
    });
    expect(refused('*.example.com')).toEqual({ status: 'Error', message: line(1, ' ("*.example.com"): wildcards are not allowed, list each exact host.') });
    expect(refused(`${'a'.repeat(50)}/x`).message).toBe(line(1, ` ("${'a'.repeat(40)}…"): it is neither a program file name such as ErpDemo.exe nor a site host such as erp.example.com.`));
    // A line that holds a value, or a user:password@ part, is never shown.
    expect(refused('ftp://Pw-5513-xyz')).toEqual({ status: 'Error', message: line(1, ": it holds one of this credential's values: list where they may be typed, not the values.") });
    expect(refused('erp.example.com\nhttps://me:Hunter-22@erp.example.com/')).toEqual({
      status: 'Error', message: line(2, ': it is neither a program file name such as ErpDemo.exe nor a site host such as erp.example.com.'),
    });
    // Typed in, never an expression.
    for (const v of ['={{ $json.hosts }}', '{{ $json.hosts }}', ['erp.example.com'], 42]) {
      expect(refused(v), String(v)).toEqual({ status: 'Error', message: 'May Be Typed Into in the RPA Secret Variables credential must be typed in, not set with an expression.' });
    }
  });
  it('Step Signing: an HMAC key of 31 characters is refused, 32 accepted', () => {
    expect(scriptSigningResult({ secretKey: 'k'.repeat(31) }, engine)).toEqual({
      status: 'Error', message: 'The Step Signing key must be at least 32 characters (let your password manager generate a password of 32 or more characters)',
    });
    expect(scriptSigningResult({ secretKey: 'k'.repeat(32) }, engine)).toEqual({ status: 'OK', message: 'Signing key accepted' });
  });
});

// RPA Control: the client key is made here at test time (rpa_ck_ and 32 random bytes), never committed.
const newKey = (prefix = 'rpa_ck_') => `${prefix}${randomBytes(32).toString('base64url')}`;
/** The Client Key field's value: the key and the address of the RPA Control URL it belongs to. */
const boundTo = (key: string, url: string) => `${key}@${new URL(url).host}`;
type Seen = { path: string; authorization?: string; upgrade?: string; host?: string };
/**
 * What the stand-in answers: a status with a body (an object is sent as JSON), or 'hang' (never answers), 'drip' (the
 * headers, then a byte every 50 ms), 'endless' (the headers, then a body that never ends, as fast as it is read),
 * 'switch' (the worker leg only: 101 Switching Protocols).
 */
type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | 'hang' | 'drip' | 'endless' | 'switch';
/**
 * A stand-in for RPA Control over http on 127.0.0.1 (or https on localhost with `tls`, whose ecdhCurve limits the key
 * exchange groups it accepts): it counts connections, records every request, and answers as RPA Control does unless
 * told otherwise: /healthz 200, the worker leg's upgrade request 400 invalid_message (the key accepted, the missing
 * machine or pool refused). `n` counts the requests, this one too.
 */
async function fakeControl(o: { healthz?: (n: number) => Reply; connect?: (n: number) => Reply; tls?: { key: string; cert: string; ecdhCurve?: string } } = {}) {
  const seen: Seen[] = [];
  let connections = 0;
  const timers = new Set<NodeJS.Timeout>();
  const upgraded = new Set<Socket>();
  const reply = (req: IncomingMessage): Reply => {
    const path = req.url ?? '';
    seen.push({ path, authorization: req.headers.authorization, upgrade: req.headers.upgrade, host: req.headers.host });
    if (path === '/healthz') return o.healthz?.(seen.length) ?? { status: 200, body: { status: 'ok' } };
    return o.connect?.(seen.length) ?? { status: 400, body: { error: 'invalid_message', message: 'machine or pool is missing' } };
  };
  const text = (body: unknown) => (typeof body === 'string' ? body : JSON.stringify(body ?? {}));
  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    const a = reply(req);
    if (a === 'hang' || a === 'switch') return;
    if (a === 'drip') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      timers.add(setInterval(() => res.write('.'), 50));
      return;
    }
    if (a === 'endless') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      const chunk = Buffer.alloc(16_384, 'x');
      const pump = () => {
        while (!res.destroyed && res.write(chunk));
        if (!res.destroyed) res.once('drain', pump);
      };
      pump();
      return;
    }
    res.writeHead(a.status, { 'content-type': 'application/json', ...a.headers }).end(text(a.body));
  };
  const server = o.tls ? createHttpsServer(o.tls, onRequest) : createHttpServer(onRequest);
  server.on('connection', () => connections++);
  // The worker leg is an upgrade request: RPA Control answers it on the raw socket.
  server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
    upgraded.add(socket);
    const a = reply(req);
    if (a === 'hang' || a === 'drip' || a === 'endless') return;
    if (a === 'switch') return void socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    const body = text(a.body);
    const headers = { 'content-type': 'application/json', ...a.headers, 'content-length': String(Buffer.byteLength(body)), connection: 'close' };
    socket.end(`HTTP/1.1 ${a.status} X\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${body}`);
  });
  await new Promise<void>((resolve) => server.listen(0, o.tls ? 'localhost' : '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `${o.tls ? 'https://localhost' : 'http://127.0.0.1'}:${port}`, port, seen, connections: () => connections,
    close: () => new Promise<void>((resolve) => {
      for (const timer of timers) clearInterval(timer);
      for (const socket of upgraded) socket.destroy();
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** What the test says of a service that did not answer as RPA Control: never the status or the text it answered. */
const otherService = (at: string) =>
  `The service at ${at} did not answer as RPA Control: is this the RPA Control address, and does a proxy in front of it pass WebSocket upgrades? The test follows no redirect.`;
const unreachableAt = (at: string) => `Could not reach RPA Control at ${at}: is it running, and is the address right?`;

/**
 * What a pass over TLS says of the key exchange between Node's default client and default server: both offer
 * X25519MLKEM768 first (OpenSSL 3.5, Node 22.20 and 24.5 on), and Node 24.19 and later name it in getEphemeralKeyInfo().
 * Node 22 returns {} for a hybrid group, and then the test says the runtime did not name it (written out here, as the
 * operator reads it).
 */
const [NODE_MAJOR, NODE_MINOR] = process.versions.node.split('.').map(Number);
const NAMES_HYBRID_GROUP = NODE_MAJOR > 24 || (NODE_MAJOR === 24 && NODE_MINOR >= 19);
const NOT_NAMED = ' Key exchange: not named by this Node.js version (Node.js 22 names classical groups only; Node.js 24.19 or later names every group).';
const HYBRID_SENTENCE = NAMES_HYBRID_GROUP ? ' Key exchange: X25519MLKEM768 (post-quantum).' : NOT_NAMED;

describe('RPA Control credential', () => {
  it('has the RPA Control URL, the client key with its address in a password-type field and an optional CA certificate, none of them an expression, and no authenticate block', () => {
    const c = new RpaControlApi();
    expect({ name: c.name, displayName: c.displayName }).toEqual({ name: 'rpaControlApi', displayName: 'RPA Control' });
    // n8n would add an authenticate block's header to requests of its own making: the key goes to RPA Control only.
    expect(c).not.toHaveProperty('authenticate');
    const [about, ...fields] = c.properties;
    expect(about).toMatchObject({ name: 'about', type: 'notice', default: '' });
    expect(about.displayName).toBe(
      'RPA Control connects the Windows machines. Work queues are in RPA Queue, which has a credential of its own: a workflow saved on 0.3.0 keeps this credential for the queues RPA Control made on 0.3.0. The client key RPA Control made for this n8n is stored with the address it belongs to, and this credential sends it nowhere else. The setup command makes this credential from the file that holds the key, for example: npx n8n-nodes-rpa setup --control https://rpa.example.com --control-key-file client.key',
    );
    expect(fields).toEqual([
      {
        displayName: 'RPA Control URL', name: 'url', type: 'string', default: '', required: true, noDataExpression: true, placeholder: 'https://rpa.example.com',
        description: 'The address of RPA Control with its host name: https:// or wss://, and http:// or ws:// only for localhost and 127.0.0.1. No user name or password, IPv6 address or path. It must be the address the Client Key belongs to.',
      },
      {
        displayName: 'Client Key', name: 'clientKey', type: 'string', typeOptions: { password: true }, default: '', required: true, noDataExpression: true, placeholder: 'rpa_ck_…@rpa.example.com',
        description: 'The client key RPA Control made for this n8n (it starts with rpa_ck_ and is shown once), then @ and the address of the RPA Control it belongs to, with :port when the port is not 443. The key is sent to that address only. Whoever may use this credential reaches every pool and queue the key is scoped to: give each team a key of its own.',
      },
      {
        displayName: 'CA Certificate', name: 'ca', type: 'string', typeOptions: { rows: 4 }, default: '', noDataExpression: true, placeholder: '-----BEGIN CERTIFICATE-----',
        description: "Only for RPA Control with a certificate from your own certificate authority: paste that authority's certificate (PEM). When it is filled, n8n trusts only this authority for RPA Control. Leave it empty when n8n already trusts RPA Control's certificate.",
      },
    ]);
  });

  it("reads the address with RPA Control's own address rule: every address the protocol refuses is refused, and a path, and a host the URL parser reads as another address", async () => {
    const protocol = await loadControlProtocol();
    const key = newKey();
    const fixture = JSON.parse(readFileSync(new URL('../../../images/control/protocol/fixtures/audience.json', import.meta.url), 'utf8')) as { cases: { name: string; url: string; expect: { value?: string; error?: unknown } }[] };
    const refused = fixture.cases.filter((c) => c.expect.error);
    expect(refused.length).toBeGreaterThan(10);
    for (const c of refused) expect(() => rpaControlConfig({ url: c.url, clientKey: `${key}@rpa.example.com` }, protocol), c.name).toThrow(RPA_CONTROL_URL_REFUSED);
    for (const c of fixture.cases.filter((x) => x.expect.value !== undefined && !/[^/]\/|[?#]/.test(x.url.replace(/^[a-z]+:\/\//i, '')))) {
      expect(rpaControlConfig({ url: c.url, clientKey: `${key}@${c.expect.value}` }, protocol).audience, c.name).toBe(c.expect.value);
    }
    // The address alone: a path, a query or a fragment would be dropped from every request, so they are refused.
    for (const url of ['https://rpa.example.com/rpa', 'https://rpa.example.com/v1/connect', 'https://rpa.example.com?x=1', 'https://rpa.example.com/#x']) {
      expect(() => rpaControlConfig({ url, clientKey: `${key}@rpa.example.com` }, protocol), url).toThrow(RPA_CONTROL_URL_REFUSED);
    }
    // A host the URL parser reads as another address (0x7f000001 is 127.0.0.1): the address connected to is the one checked.
    for (const host of ['0x7f000001', '0xa9fea9fe', '10.0.0.0x1']) {
      expect(() => rpaControlConfig({ url: `https://${host}`, clientKey: `${key}@${host}` }, protocol), host).toThrow(RPA_CONTROL_URL_REFUSED);
    }
    expect(rpaControlConfig({ url: ' HTTPS://RPA.Example.com/ ', clientKey: `${key}@rpa.example.com` }, protocol)).toEqual({ origin: 'https://rpa.example.com:443', wsOrigin: 'wss://rpa.example.com:443', audience: 'rpa.example.com:443' });
    expect(rpaControlConfig({ url: 'ws://localhost:8080', clientKey: `${key}@localhost:8080` }, protocol)).toEqual({ origin: 'http://localhost:8080', wsOrigin: 'ws://localhost:8080', audience: 'localhost:8080' });
    expect(() => rpaControlConfig({ url: '  ', clientKey: `${key}@rpa.example.com` }, protocol)).toThrow(RPA_CONTROL_URL_MISSING);
  });

  it('takes the client key only with the address it belongs to, which must be the RPA Control URL by the audience rule; the message shows neither the key nor the stored value', async () => {
    const protocol = await loadControlProtocol();
    const key = newKey();
    const accepted: [string, string][] = [
      ['https://rpa.example.com', `${key}@rpa.example.com`], ['https://rpa.example.com', `${key}@rpa.example.com:443`],
      ['https://rpa.example.com', `${key}@RPA.Example.COM`], ['https://RPA.EXAMPLE.com', `${key}@rpa.example.com`],
      ['https://rpa.example.com', `${key}@rpa.example.com.`], ['https://rpa.example.com.', `${key}@rpa.example.com`],
      ['wss://rpa.example.com:8443', `${key}@rpa.example.com:8443`], ['http://localhost:8080', `${key}@localhost:8080`],
    ];
    for (const [url, clientKey] of accepted) expect(rpaControlConfig({ url, clientKey }, protocol).clientKey, `${url} ${clientKey.slice(57)}`).toBe(key);
    const refused: [string, string, string][] = [
      ['https://rpa.example.com', `${key}@other.example.com`, rpaControlKeyElsewhere('other.example.com:443', 'rpa.example.com:443')],
      ['https://rpa.example.com', `${key}@rpa.example.com:8443`, rpaControlKeyElsewhere('rpa.example.com:8443', 'rpa.example.com:443')],
      ['https://rpa.example.com:8443', `${key}@rpa.example.com`, rpaControlKeyElsewhere('rpa.example.com:443', 'rpa.example.com:8443')],
      ['http://localhost:8080', `${key}@127.0.0.1:8080`, rpaControlKeyElsewhere('127.0.0.1:8080', 'localhost:8080')],
      ['http://localhost:8080', `${key}@localhost`, rpaControlKeyElsewhere('localhost:443', 'localhost:8080')],
      ['https://rpa.example.com', key, RPA_CONTROL_KEY_UNBOUND],
      ['https://rpa.example.com', `${key}@`, RPA_CONTROL_KEY_ADDRESS_REFUSED],
      ['https://rpa.example.com', `${key}@rpa.example.com/x`, RPA_CONTROL_KEY_ADDRESS_REFUSED],
      ['https://rpa.example.com', `${key}@user@rpa.example.com`, RPA_CONTROL_KEY_ADDRESS_REFUSED],
      ['https://rpa.example.com', `${key}@[::1]`, RPA_CONTROL_KEY_ADDRESS_REFUSED],
      ['https://rpa.example.com', `${key}@rpa.example.com:0`, RPA_CONTROL_KEY_ADDRESS_REFUSED],
    ];
    for (const [url, clientKey, message] of refused) {
      let thrown = '';
      try {
        rpaControlConfig({ url, clientKey }, protocol);
      } catch (e) {
        thrown = (e as Error).message;
      }
      expect(thrown, `${url} ${clientKey.slice(57)}`).toBe(message);
      expect(thrown).not.toContain(key.slice(7, 20));
    }
    expect(RPA_CONTROL_KEY_UNBOUND).toContain('write it as rpa_ck_…@rpa.example.com (with :port when the port is not 443), or let npx n8n-nodes-rpa setup --control write it.');
  });

  it('sends nothing, not even /healthz, when the key belongs to another address than the RPA Control URL', async () => {
    const home = await fakeControl();
    const other = await fakeControl();
    try {
      const key = newKey();
      const stored = boundTo(key, home.url);
      const r = await rpaControlTestResult({ url: other.url, clientKey: stored }, await loadControlProtocol(), { timeoutMs: 2000 });
      expect(r).toEqual({ status: 'Error', message: rpaControlKeyElsewhere(`127.0.0.1:${home.port}`, `127.0.0.1:${other.port}`) });
      expect(r.message).not.toContain(key);
      expect(r.message).not.toContain(stored);
      expect([home.connections(), other.connections()]).toEqual([0, 0]);
    } finally {
      await home.close();
      await other.close();
    }
  });

  it('takes only a client key before the @, says what else was pasted, and never shows any part of it', async () => {
    const protocol = await loadControlProtocol();
    const url = 'https://rpa.example.com';
    const key = newKey();
    expect(rpaControlConfig({ url, clientKey: `  ${key}@rpa.example.com\n` }, protocol).clientKey).toBe(key);
    expect(() => rpaControlConfig({ url, clientKey: '' }, protocol)).toThrow(RPA_CONTROL_KEY_MISSING);
    const cases: [string, RegExp][] = [
      [newKey('rpa_ak_'), /is RPA Control's admin key, which never goes into n8n/],
      [newKey('rpa_et_'), /is an enrollment token, which enrolls a Windows machine/],
      [`${key}x`, /is not a client key: one starts with rpa_ck_ and has 50 characters, not counting the @ and the address after it/],
      [key.slice(0, -1), /is not a client key/],
      ['Bearer ' + key, /is not a client key/],
    ];
    for (const [value, message] of cases) {
      let thrown = '';
      try {
        rpaControlConfig({ url, clientKey: `${value}@rpa.example.com` }, protocol);
      } catch (e) {
        thrown = (e as Error).message;
      }
      expect(thrown).toMatch(message);
      expect(thrown).not.toContain(value.slice(7, 20));
    }
  });

  it('keeps the client key out of JSON, logs and copies of the endpoint', async () => {
    const key = newKey();
    const endpoint = rpaControlConfig({ url: 'https://rpa.example.com', clientKey: `${key}@rpa.example.com` }, await loadControlProtocol());
    expect(endpoint.clientKey).toBe(key);
    expect(JSON.stringify(endpoint)).not.toContain(key);
    expect(inspect(endpoint, { depth: 5 })).not.toContain(key);
    expect({ ...endpoint }).not.toHaveProperty('clientKey');
  });

  it('takes no expression in any field: item data never chooses where the client key goes', async () => {
    const protocol = await loadControlProtocol();
    const props = new RpaControlApi().properties;
    const base = { url: 'https://rpa.example.com', clientKey: `${newKey()}@rpa.example.com` };
    for (const [field, value, label] of [
      ['url', '=https://{{ $json.host }}', 'RPA Control URL'], ['url', '={{ $json.url }}', 'RPA Control URL'],
      ['clientKey', '={{ $json.key }}', 'Client Key'], ['ca', '={{ $json.ca }}', 'CA Certificate'],
    ] as const) {
      // As n8n saves it and reads it for a run: the "=" is kept on save and dropped on a run.
      const saved = NodeHelpers.getNodeParameters(props, { ...base, [field]: value }, false, false, null, null) ?? {};
      const read = NodeHelpers.getNodeParameters(props, saved, true, false, null, null) ?? {};
      for (const data of [saved, read]) expect(() => rpaControlConfig(data as never, protocol), `${field} ${value}`).toThrow(`${label} in the RPA Control credential must be typed in, not set with an expression.`);
    }
  });

  it('CA Certificate: PEM certificates only; a private key is refused with a message that holds none of it', async () => {
    const protocol = await loadControlProtocol();
    const { cert, key } = selfSignedCert('rpa.example.com');
    const base = { url: 'https://rpa.example.com', clientKey: `${newKey()}@rpa.example.com` };
    expect(rpaControlConfig({ ...base, ca: `\n${cert}\n${cert}` }, protocol).ca).toBe(`${cert.trim()}\n${cert.trim()}`);
    expect(rpaControlConfig({ ...base, ca: '  ' }, protocol)).not.toHaveProperty('ca');
    for (const ca of [`${cert}${key}`, key]) {
      let thrown = '';
      try {
        rpaControlConfig({ ...base, ca }, protocol);
      } catch (e) {
        thrown = (e as Error).message;
      }
      expect(thrown).toBe(RPA_CONTROL_CA_PRIVATE_KEY);
    }
    for (const ca of ['not a certificate', `${cert}trailing text`, '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----']) {
      expect(() => rpaControlConfig({ ...base, ca }, protocol), ca).toThrow(RPA_CONTROL_CA_REFUSED);
    }
  });
});

describe('RPA Control credential test', () => {
  const quick = { timeoutMs: 2000 };
  it('asks /healthz without the key, then the authenticated no-op: the worker leg with the key and without a machine or a pool', async () => {
    const control = await fakeControl();
    try {
      const key = newKey();
      const r = await rpaControlTestResult({ url: control.url, clientKey: boundTo(key, control.url) }, await loadControlProtocol(), quick);
      expect(r).toEqual({ status: 'OK', message: `Connected to RPA Control at http://127.0.0.1:${control.port}: it accepted the client key.` });
      expect(control.seen).toEqual([
        { path: '/healthz', authorization: undefined, upgrade: undefined, host: `127.0.0.1:${control.port}` },
        { path: '/v1/connect', authorization: `Bearer ${key}`, upgrade: 'websocket', host: `127.0.0.1:${control.port}` },
      ]);
    } finally {
      await control.close();
    }
  });

  it("only RPA Control's own answers count: other answers fail without their status or text, a busy RPA Control says so, and no message holds the key", async () => {
    const protocol = await loadControlProtocol();
    const key = newKey();
    const elsewhere = await fakeControl();
    const said = 'STAND-IN TEXT';
    const cases: [string, Reply, (at: string) => string][] = [
      ['401 unauthorized', { status: 401, body: { error: 'unauthorized', message: `${said} ${key}` } }, (at) => `RPA Control at ${at} refused the client key (unauthorized). Check the Client Key: it may be revoked or expired, or made by another RPA Control.`],
      ['429 rate_limited', { status: 429, body: { error: 'rate_limited', message: said }, headers: { 'retry-after': '5' } }, (at) => `Connected to RPA Control at ${at}: it accepted the client key, which is at one of its limits right now (rate_limited). Runs through it wait and try again.`],
      ['429 too_many_connections', { status: 429, body: { error: 'too_many_connections', message: said } }, (at) => `RPA Control at ${at} is busy (too_many_connections): test again in a minute. The client key was not checked.`],
      ['500 internal_error', { status: 500, body: { error: 'internal_error', message: said } }, (at) => `RPA Control at ${at} answered internal_error instead of checking the client key: test again, and if it stays, RPA Control's log says why.`],
      // An audit key or a read-only key: RPA Control refuses either on the worker leg by name, and the test says which key the credential needs.
      ['403 forbidden', { status: 403, body: { error: 'forbidden', message: said } }, (at) => `RPA Control at ${at} knows this client key, but it is an audit key or a read-only key, and this credential needs a key for pools or queues. Make one with: control key create --pools <pool>. A key for work queues is made in RPA Queue.`],
      ['400 with another word', { status: 400, body: { error: 'bad_request', message: said } }, otherService],
      ['400 as a page', { status: 400, body: `<html>${said}</html>` }, otherService],
      ['400 without a code', { status: 400, body: {} }, otherService],
      ['401 without the protocol code', { status: 401, body: { error: 'nope', message: said } }, otherService],
      ['429 as text', { status: 429, body: said }, otherService],
      ['418 with a word of its own', { status: 418, body: { error: 'please_paste_your_admin_key_here', message: said } }, otherService],
      ['404', { status: 404, body: { error: 'not_found', message: key } }, otherService],
      ['500 with the key as its code', { status: 500, body: { error: key, message: key } }, otherService],
      ['302 to another address', { status: 302, headers: { location: `${elsewhere.url}/v1/connect` } }, otherService],
      ['101 Switching Protocols', 'switch', otherService],
    ];
    try {
      for (const [name, connect, message] of cases) {
        const control = await fakeControl({ connect: () => connect });
        try {
          const started = Date.now();
          const r = await rpaControlTestResult({ url: control.url, clientKey: boundTo(key, control.url) }, protocol, quick);
          expect(Date.now() - started, name).toBeLessThan(bound(1500));
          expect(r, name).toEqual({ status: name.startsWith('429 rate_limited') ? 'OK' : 'Error', message: message(control.url) });
          const shown = r.message.replace(control.url, '');
          if (typeof connect === 'object') expect(shown, name).not.toMatch(new RegExp(`\\b${connect.status}\\b`));
          for (const word of [said, key, 'bad_request', 'nope', 'please_paste', 'not_found']) expect(shown, name).not.toContain(word);
          expect(control.seen.map((s) => s.path), name).toEqual(['/healthz', '/v1/connect']);
        } finally {
          await control.close();
        }
      }
      expect(elsewhere.connections()).toBe(0);
    } finally {
      await elsewhere.close();
    }
  });

  it('sends the key nowhere when /healthz does not answer 200: not after a redirect, not to a service that is not ready, not to another service', async () => {
    const protocol = await loadControlProtocol();
    const key = newKey();
    const elsewhere = await fakeControl();
    const cases: [Reply, (at: string) => string][] = [
      [{ status: 307, headers: { location: `${elsewhere.url}/healthz` } }, (at) => `${otherService(at)} The client key was not sent.`],
      [{ status: 503, body: { error: 'internal_error', message: 'STAND-IN TEXT' } }, (at) => `RPA Control at ${at} is not ready (internal_error). The client key was not sent.`],
      [{ status: 404, body: 'Not Found' }, (at) => `${otherService(at)} The client key was not sent.`],
      [{ status: 503, body: { error: 'starting_up', message: 'STAND-IN TEXT' } }, (at) => `${otherService(at)} The client key was not sent.`],
    ];
    try {
      for (const [healthz, message] of cases) {
        const control = await fakeControl({ healthz: () => healthz });
        try {
          const r = await rpaControlTestResult({ url: control.url, clientKey: boundTo(key, control.url) }, protocol, quick);
          expect(r).toEqual({ status: 'Error', message: message(control.url) });
          expect(control.seen).toEqual([{ path: '/healthz', authorization: undefined, upgrade: undefined, host: `127.0.0.1:${control.port}` }]);
        } finally {
          await control.close();
        }
      }
      expect(elsewhere.connections()).toBe(0);
    } finally {
      await elsewhere.close();
    }
  });

  it('refuses an address the protocol refuses before anything is sent: a user name, a path, plain http to another host', async () => {
    const control = await fakeControl();
    try {
      const key = newKey();
      for (const url of [`http://user:pw@127.0.0.1:${control.port}`, `${control.url}/v1`, `http://127.0.0.2:${control.port}`, `http://[::1]:${control.port}`, `ftp://127.0.0.1:${control.port}`]) {
        expect(await rpaControlTestResult({ url, clientKey: boundTo(key, control.url) }, await loadControlProtocol(), quick), url).toEqual({ status: 'Error', message: RPA_CONTROL_URL_REFUSED });
      }
      expect(control.connections()).toBe(0);
    } finally {
      await control.close();
    }
  });

  it('asks again while RPA Control answers 503 not_leader, with the protocol\'s backoff and its Retry-After as the floor; after about 15 s it says the replicas are changing over', async () => {
    const protocol = await loadControlProtocol();
    const notLeader = (): Reply => ({ status: 503, body: { error: 'not_leader', message: 'not leading' }, headers: { 'retry-after': '1' } });
    // A clock of the test: sleeping moves it, so nothing waits. random 0.5: the first wait is the floor of 1 s lengthened to 1250 ms, then the backoff's own.
    const clock = () => {
      let at = 0;
      const waits: number[] = [];
      return { waits, now: () => at, random: () => 0.5, sleep: async (ms: number) => void (waits.push(ms), (at += ms)) };
    };
    const twice = clock();
    const control = await fakeControl({ connect: (n) => (n <= 3 ? notLeader() : { status: 400, body: { error: 'invalid_message', message: 'machine or pool is missing' } }) });
    try {
      const r = await rpaControlTestResult({ url: control.url, clientKey: boundTo(newKey(), control.url) }, protocol, { ...quick, ...twice });
      expect(r.status).toBe('OK');
      expect(twice.waits).toEqual([1250, 1000]);
      expect(control.seen.map((s) => s.path)).toEqual(['/healthz', '/v1/connect', '/v1/connect', '/v1/connect']);
    } finally {
      await control.close();
    }
    const always = clock();
    const stuck = await fakeControl({ connect: notLeader });
    try {
      const r = await rpaControlTestResult({ url: stuck.url, clientKey: boundTo(newKey(), stuck.url) }, protocol, { ...quick, ...always });
      expect(r).toEqual({ status: 'Error', message: `${rpaControlReplicasChanging(stuck.url)} The client key was not checked.` });
      expect(rpaControlReplicasChanging('X')).toBe('RPA Control at X: its replicas are changing over (not_leader). Try again in a minute.');
      expect(always.waits).toEqual([1250, 1000, 2000, 4000]);
      expect(always.waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(RPA_CONTROL_LEADER_WAIT_MS);
      expect(stuck.seen).toHaveLength(1 + 5);
    } finally {
      await stuck.close();
    }
    // A 503 that is not RPA Control's own is not asked again.
    const proxy = await fakeControl({ connect: () => ({ status: 503, body: 'Service Unavailable', headers: { 'retry-after': '0' } }) });
    try {
      const r = await rpaControlTestResult({ url: proxy.url, clientKey: boundTo(newKey(), proxy.url) }, protocol, quick);
      expect(r).toEqual({ status: 'Error', message: otherService(proxy.url) });
      expect(proxy.seen).toHaveLength(2);
      // Nor is a 503 with another code of RPA Control's own.
      const busy = await fakeControl({ connect: () => ({ status: 503, body: { error: 'internal_error', message: 'x' } }) });
      try {
        await rpaControlTestResult({ url: busy.url, clientKey: boundTo(newKey(), busy.url) }, protocol, quick);
        expect(busy.seen).toHaveLength(2);
      } finally {
        await busy.close();
      }
    } finally {
      await proxy.close();
    }
  });

  it('a closed port, a service that never answers, one that answers no HTTP and a body that never ends in time all fail with the one "could not reach" message', async () => {
    const protocol = await loadControlProtocol();
    const short = { timeoutMs: 500 };
    const port = await closedPort();
    const closed = `http://127.0.0.1:${port}`;
    expect(await rpaControlTestResult({ url: closed, clientKey: boundTo(newKey(), closed) }, protocol, short)).toEqual({ status: 'Error', message: unreachableAt(closed) });
    const sockets = new Set<Socket>();
    const notHttp = createServer((socket) => sockets.add(socket) && socket.end('SSH-2.0-stand-in\r\n'));
    await new Promise<void>((resolve) => notHttp.listen(0, '127.0.0.1', resolve));
    const raw = `http://127.0.0.1:${(notHttp.address() as AddressInfo).port}`;
    try {
      expect(await rpaControlTestResult({ url: raw, clientKey: boundTo(newKey(), raw) }, protocol, short)).toEqual({ status: 'Error', message: unreachableAt(raw) });
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => notHttp.close(() => resolve()));
    }
    // The timer covers the whole answer: a /healthz that never answers, a worker leg that never answers, and a body
    // that drips after its headers all end at timeoutMs.
    for (const stand of [{ healthz: () => 'hang' as const }, { connect: () => 'hang' as const }, { healthz: () => 'drip' as const }]) {
      const control = await fakeControl(stand);
      try {
        const started = Date.now();
        expect(await rpaControlTestResult({ url: control.url, clientKey: boundTo(newKey(), control.url) }, protocol, short)).toEqual({ status: 'Error', message: unreachableAt(control.url) });
        expect(Date.now() - started).toBeLessThan(bound(1500));
      } finally {
        await control.close();
      }
    }
  });

  it('an https:// address that answers without TLS, and a host name that does not resolve, each say so; the client key is not sent', async () => {
    const protocol = await loadControlProtocol();
    const sockets = new Set<Socket>();
    let received = '';
    // A plain HTTP listener behind an https:// address.
    const plain = createServer((socket) => {
      sockets.add(socket);
      socket.on('data', (chunk: Buffer) => { received += chunk.toString('latin1'); socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
    });
    await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve));
    const url = `https://localhost:${(plain.address() as AddressInfo).port}`;
    const key = newKey();
    const [ERR_SSL_WRONG_VERSION_NUMBER, EPROTO] = ['ERR_SSL_WRONG_VERSION_NUMBER', 'EPROTO'];
    const noTls = (at: string, code: string) =>
      `RPA Control at ${at}: the address answers without TLS (${code}). Use RPA Control's https:// address: the one its certificate names, not a plain http listener or port.`;
    try {
      const r = await rpaControlTestResult({ url, clientKey: boundTo(key, url) }, protocol, { ...quick, resolve: async () => ({ address: '127.0.0.1', family: 4 }) });
      // Node's https names the handshake's failure EPROTO, its tls ERR_SSL_WRONG_VERSION_NUMBER: either says it.
      expect(r.status).toBe('Error');
      expect([ERR_SSL_WRONG_VERSION_NUMBER, EPROTO].map((code) => noTls(url, code))).toContain(r.message);
      expect(received).not.toContain(key);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => plain.close(() => resolve()));
    }
    const nowhere = 'https://control.example.com';
    const notFound = async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND control.example.com'), { code: 'ENOTFOUND' }); };
    expect(await rpaControlTestResult({ url: nowhere, clientKey: boundTo(newKey(), nowhere) }, protocol, { ...quick, resolve: notFound })).toEqual({
      status: 'Error', message: `Could not reach RPA Control at ${nowhere}:443: its host name did not resolve (ENOTFOUND). Check the address.`,
    });
  });

  it(`reads at most ${MAX_ANSWER_BYTES} bytes of an answer: a /healthz whose body never ends is read as its status`, async () => {
    const control = await fakeControl({ healthz: () => 'endless' });
    try {
      // Without the limit the body would be read until timeoutMs, and the test would fail as unreachable.
      const r = await rpaControlTestResult({ url: control.url, clientKey: boundTo(newKey(), control.url) }, await loadControlProtocol(), { timeoutMs: 3000 });
      expect(r).toEqual({ status: 'OK', message: `Connected to RPA Control at ${control.url}: it accepted the client key.` });
    } finally {
      await control.close();
    }
  });

  it('uses no proxy: a default agent that leads every connection to a proxy gets none of them', async () => {
    const httpModule = createRequire(import.meta.url)('node:http') as typeof import('node:http');
    let proxied = 0;
    const proxy = createServer((socket) => {
      proxied++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const viaProxy = new httpModule.Agent();
    (viaProxy as unknown as { createConnection: () => Socket }).createConnection = () => netConnect((proxy.address() as AddressInfo).port, '127.0.0.1');
    const before = httpModule.globalAgent;
    httpModule.globalAgent = viaProxy;
    const control = await fakeControl();
    try {
      const r = await rpaControlTestResult({ url: control.url, clientKey: boundTo(newKey(), control.url) }, await loadControlProtocol(), quick);
      expect(r.status).toBe('OK');
      expect(proxied).toBe(0);
      expect(control.seen).toHaveLength(2);
    } finally {
      httpModule.globalAgent = before;
      await control.close();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it('resolves the host name once: both requests go to that one address, under the name', async () => {
    const control = await fakeControl();
    const url = `http://localhost:${control.port}`;
    const asked: string[] = [];
    const resolve = async (host: string) => {
      asked.push(host);
      return { address: '127.0.0.1', family: 4 };
    };
    try {
      const r = await rpaControlTestResult({ url, clientKey: boundTo(newKey(), url) }, await loadControlProtocol(), { ...quick, resolve });
      expect(r).toEqual({ status: 'OK', message: `Connected to RPA Control at ${url}: it accepted the client key.` });
      expect(asked).toEqual(['localhost']);
      expect(control.seen.map((s) => [s.path, s.host])).toEqual([['/healthz', `localhost:${control.port}`], ['/v1/connect', `localhost:${control.port}`]]);
    } finally {
      await control.close();
    }
  });

  it('verifies TLS: a certificate n8n does not trust gets no key; with its authority in CA Certificate, only that authority is trusted', async () => {
    const protocol = await loadControlProtocol();
    const tls = selfSignedCert('localhost');
    const control = await fakeControl({ tls });
    try {
      const key = newKey();
      const clientKey = boundTo(key, control.url);
      const untrusted = await rpaControlTestResult({ url: control.url, clientKey }, protocol, quick);
      expect(untrusted.status).toBe('Error');
      expect(untrusted.message).toMatch(new RegExp(`^RPA Control at https://localhost:${control.port} has a certificate n8n does not trust \\([A-Z_]+\\)\\. If your own certificate authority made it, paste that authority's certificate in CA Certificate\\.$`));
      expect(control.seen).toEqual([]);
      // Another authority in CA Certificate: refused as well.
      const other = await rpaControlTestResult({ url: control.url, clientKey, ca: selfSignedCert('other-authority.example').cert }, protocol, quick);
      expect(other.status).toBe('Error');
      expect(control.seen).toEqual([]);
      const trusted = await rpaControlTestResult({ url: control.url, clientKey, ca: tls.cert }, protocol, quick);
      expect(trusted).toEqual({ status: 'OK', message: `Connected to RPA Control at https://localhost:${control.port}: it accepted the client key.${HYBRID_SENTENCE}` });
      expect(control.seen.map((s) => [s.path, s.authorization])).toEqual([['/healthz', undefined], ['/v1/connect', `Bearer ${key}`]]);
    } finally {
      await control.close();
    }
  });

  it("a filled CA Certificate replaces n8n's trust store: a certificate the process trusts by default is refused when another authority is in the field", async () => {
    const protocol = await loadControlProtocol();
    const tls = selfSignedCert('localhost');
    const control = await fakeControl({ tls });
    const defaults = getCACertificates('default');
    setDefaultCACertificates([...defaults, tls.cert]);
    try {
      const clientKey = boundTo(newKey(), control.url);
      expect(await rpaControlTestResult({ url: control.url, clientKey }, protocol, quick)).toEqual({ status: 'OK', message: `Connected to RPA Control at ${control.url}: it accepted the client key.${HYBRID_SENTENCE}` });
      const other = await rpaControlTestResult({ url: control.url, clientKey, ca: selfSignedCert('other-authority.example').cert }, protocol, quick);
      expect(other.status).toBe('Error');
      expect(other.message).toMatch(/has a certificate n8n does not trust/);
      expect(control.seen).toHaveLength(2);
    } finally {
      setDefaultCACertificates(defaults);
      await control.close();
    }
  });

  it('a pass names the key exchange of the connection that carried the key: post-quantum or not, and nothing when the runtime does not say', async () => {
    const protocol = await loadControlProtocol();
    const tls = selfSignedCert('localhost');
    const passes = async (ecdhCurve: string) => {
      const control = await fakeControl({ tls: { ...tls, ecdhCurve } });
      try {
        return (await rpaControlTestResult({ url: control.url, clientKey: boundTo(newKey(), control.url), ca: tls.cert }, protocol, quick)).message;
      } finally {
        await control.close();
      }
    };
    const connected = (port: string) => `Connected to RPA Control at https://localhost:${port}: it accepted the client key.`;
    const portOf = (message: string) => /localhost:(\d+):/.exec(message)?.[1] ?? '';
    // A server that accepts only a classical group: every runtime names it.
    const classical = await passes('X25519');
    expect(classical).toBe(`${connected(portOf(classical))} Key exchange: X25519 (not post-quantum).`);
    // A server that accepts only the hybrid group: named on Node 24.19 and later, not on Node 22.
    const hybrid = await passes('X25519MLKEM768');
    expect(hybrid).toBe(`${connected(portOf(hybrid))}${HYBRID_SENTENCE}`);
  });

  it('keyExchangeSentence reads only a group name the runtime reports; on TLS 1.3 without one it says the runtime did not name it', () => {
    const socket = (info: unknown, protocol: unknown = 'TLSv1.3') => ({ getEphemeralKeyInfo: () => info, getProtocol: () => protocol });
    expect(keyExchangeSentence(socket({ type: 'TLSGroup', name: 'X25519MLKEM768' }))).toBe(' Key exchange: X25519MLKEM768 (post-quantum).');
    expect(keyExchangeSentence(socket({ type: 'TLSGroup', name: 'SecP256r1MLKEM768' }))).toBe(' Key exchange: SecP256r1MLKEM768 (post-quantum).');
    expect(keyExchangeSentence(socket({ type: 'ECDH', name: 'prime256v1', size: 256 }))).toBe(' Key exchange: prime256v1 (not post-quantum).');
    expect(keyExchangeSentence(socket({ type: 'ECDH', name: 'X25519', size: 253 }, 'TLSv1.2'))).toBe(' Key exchange: X25519 (not post-quantum).');
    // No name: on TLS 1.3 (Node.js 22 and a hybrid group) the sentence says so; on TLS 1.2, or with no protocol, nothing.
    for (const info of [{}, null, undefined, { type: 'DH', size: 2048 }, { name: 'X25519 MLKEM768' }, { name: 7 }]) {
      expect(keyExchangeSentence(socket(info))).toBe(NOT_NAMED);
      expect(keyExchangeSentence(socket(info, 'TLSv1.2'))).toBe('');
      expect(keyExchangeSentence(socket(info, null))).toBe('');
      expect(keyExchangeSentence({ getEphemeralKeyInfo: () => info })).toBe('');
    }
    expect(keyExchangeSentence({ getEphemeralKeyInfo: () => { throw new Error('closed'); } })).toBe('');
    expect(keyExchangeSentence({ getEphemeralKeyInfo: () => ({}), getProtocol: () => { throw new Error('closed'); } })).toBe('');
    // A plain http socket has no such method.
    expect(keyExchangeSentence({ remoteAddress: '127.0.0.1' })).toBe('');
    expect(keyExchangeSentence(undefined)).toBe('');
  });
});

// RPA Queue: the work queue service. Its credential has RPA Control's three fields and rules, read by the same code
// (rpaControlConfig with RPA_QUEUE); only the texts name RPA Queue. Its test reads the review list with the key.
describe('RPA Queue credential', () => {
  it('has the RPA Queue URL, the client key with its address in a password-type field and an optional CA certificate, none of them an expression, and no authenticate block', () => {
    const c = new RpaQueueApi();
    expect({ name: c.name, displayName: c.displayName }).toEqual({ name: RPA_QUEUE_CREDENTIAL, displayName: 'RPA Queue' });
    expect(RPA_QUEUE_CREDENTIAL).toBe('rpaQueueApi');
    expect(c).not.toHaveProperty('authenticate');
    expect(c.documentationUrl).toBe('https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/reference/operations.md#work-queues');
    const [about, ...fields] = c.properties;
    expect(about).toMatchObject({ name: 'about', type: 'notice', default: '' });
    expect(about.displayName).toBe(
      'RPA Queue is the work queue service. The work queue nodes and the RPA Queue Trigger use this credential. Run queue-key in the RPA Queue container: it makes the queues you name and prints a client key for them with its address (rpa_ck_…@host). This credential stores the key with that address and sends it nowhere else.',
    );
    expect(fields).toEqual([
      {
        displayName: 'RPA Queue URL', name: 'url', type: 'string', default: '', required: true, noDataExpression: true, placeholder: 'https://queue.example.com',
        description: "The address of RPA Queue with its host name: https://, and http:// only for localhost and 127.0.0.1. No user name or password, IPv6 address or path. It must be the address after the @ of the Client Key. RPA Control's address does not go here: the test of this credential fails on it.",
      },
      {
        displayName: 'Client Key', name: 'clientKey', type: 'string', typeOptions: { password: true }, default: '', required: true, noDataExpression: true, placeholder: 'rpa_ck_…@queue.example.com',
        description: 'Paste the whole line queue-key printed in the RPA Queue container: the key (it starts with rpa_ck_ and is shown once), then @ and the address of the RPA Queue it belongs to. The key is sent to that address only. Whoever may use this credential reaches every queue the key names: give each team a key of its own.',
      },
      {
        displayName: 'CA Certificate', name: 'ca', type: 'string', typeOptions: { rows: 4 }, default: '', noDataExpression: true, placeholder: '-----BEGIN CERTIFICATE-----',
        description: "Only for RPA Queue with a certificate from your own certificate authority: paste that authority's certificate (PEM). When it is filled, n8n trusts only this authority for RPA Queue. Leave it empty when n8n already trusts RPA Queue's certificate.",
      },
    ]);
  });

  it("reads its fields with RPA Control's rules, and every refusal names RPA Queue and never shows the key", async () => {
    const protocol = await loadControlProtocol();
    const key = newKey();
    const config = (data: Record<string, string>) => () => rpaControlConfig(data, protocol, RPA_QUEUE);
    expect(config({ url: 'https://queue.example.com', clientKey: `${key}@queue.example.com` })()).toEqual({ origin: 'https://queue.example.com:443', wsOrigin: 'wss://queue.example.com:443', audience: 'queue.example.com:443' });
    expect(config({ url: 'http://localhost:8080', clientKey: `${key}@localhost:8080` })().origin).toBe('http://localhost:8080');
    const URL_REFUSED = "The RPA Queue URL in the RPA Queue credential is refused: give RPA Queue's host name with https://, such as https://queue.example.com. Plain http:// only for localhost and 127.0.0.1; no user name or password, IP address in another form than four decimal numbers, IPv6 address, path, query or fragment.";
    expect(URL_REFUSED).not.toMatch(/wss:|ws:/);
    // RPA Control's rule and text stay as they were: it takes wss:// and ws://, and says so.
    expect(rpaControlConfig({ url: 'wss://rpa.example.com', clientKey: `${key}@rpa.example.com` }, protocol).origin).toBe('https://rpa.example.com:443');
    expect(rpaControlConfig({ url: 'ws://localhost:8080', clientKey: `${key}@localhost:8080` }, protocol).origin).toBe('http://localhost:8080');
    expect(RPA_CONTROL_URL_REFUSED).toBe(
      "The RPA Control URL in the RPA Control credential is refused: give RPA Control's host name with https:// or wss://, such as https://rpa.example.com. Plain http:// and ws:// only for localhost and 127.0.0.1; no user name or password, IP address in another form than four decimal numbers, IPv6 address, path, query or fragment.",
    );
    expect(new RpaQueueApi().properties.map((p) => `${p.displayName} ${p.description ?? ''} ${p.placeholder ?? ''}`).join(' ')).not.toMatch(/wss:|ws:/);
    const refused: [Record<string, string>, string][] = [
      [{ url: '', clientKey: `${key}@queue.example.com` }, 'The RPA Queue credential needs the RPA Queue URL, such as https://queue.example.com.'],
      [{ url: 'https://queue.example.com/v1', clientKey: `${key}@queue.example.com` }, URL_REFUSED],
      // RPA Queue has no worker leg: no WebSocket address, whatever the host.
      [{ url: 'wss://queue.example.com', clientKey: `${key}@queue.example.com` }, URL_REFUSED],
      [{ url: 'WSS://queue.example.com:8443', clientKey: `${key}@queue.example.com:8443` }, URL_REFUSED],
      [{ url: 'ws://localhost:8080', clientKey: `${key}@localhost:8080` }, URL_REFUSED],
      [{ url: 'ws://127.0.0.1:8080', clientKey: `${key}@127.0.0.1:8080` }, URL_REFUSED],
      [{ url: 'https://queue.example.com', clientKey: '' }, 'The RPA Queue credential needs the Client Key that RPA Queue made for this n8n, with the address it belongs to: rpa_ck_…@queue.example.com.'],
      [{ url: 'https://queue.example.com', clientKey: key },
        'The Client Key in the RPA Queue credential needs the address of the RPA Queue it belongs to after it: write it as rpa_ck_…@queue.example.com (with :port when the port is not 443), or let npx n8n-nodes-rpa setup --queue write it. The credential sends the key to that address only.'],
      [{ url: 'https://queue.example.com', clientKey: `${key}@queue.example.com/x` },
        'The address after the @ in the Client Key of the RPA Queue credential is not a host name with an optional port, such as queue.example.com or queue.example.com:8443.'],
      [{ url: 'https://queue.example.com', clientKey: `${key}@rpa.example.com` },
        'This client key belongs to rpa.example.com:443, not to queue.example.com:443 (the RPA Queue URL): the credential sends a client key only to the address it belongs to. Give that address, or the client key made for queue.example.com:443.'],
      [{ url: 'https://queue.example.com', clientKey: `${newKey('rpa_ak_')}@queue.example.com` },
        "The Client Key in the RPA Queue credential is RPA Queue's admin key, which never goes into n8n: make a client key for this n8n in RPA Queue, and paste that."],
      [{ url: 'https://queue.example.com', clientKey: `${key}@queue.example.com`, ca: 'not a certificate' },
        "The CA Certificate in the RPA Queue credential is not a PEM certificate: paste the certificate authority's certificate, from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----."],
      [{ url: 'https://queue.example.com', clientKey: `${key}@queue.example.com`, ca: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----' },
        "The CA Certificate in the RPA Queue credential holds a private key: remove it, and paste only the certificate authority's certificate."],
      [{ url: '={{ $json.url }}', clientKey: `${key}@queue.example.com` }, 'RPA Queue URL in the RPA Queue credential must be typed in, not set with an expression.'],
    ];
    for (const [data, message] of refused) {
      expect(config(data), message).toThrow(message);
      try {
        config(data)();
      } catch (error) {
        expect((error as Error).message).not.toContain(key);
      }
    }
  });

  it('the credential test asks /healthz and the machine list without the key, then the review list with it: 200 passes, 401 is a key not accepted, 403 a key that is not for queues, any other answer another service', async () => {
    const protocol = await loadControlProtocol();
    const key = newKey();
    const none = () => readInstancePolicy({ env: {} });
    const said = 'STAND-IN TEXT';
    const healthy = (review: QueueReply | undefined): QueueHandler => (s) => (s.path === '/healthz' ? ok({ status: 'ok' }) : s.path === '/v1/review' ? review : undefined);
    const cases: [string, QueueReply | undefined, (at: string) => { status: 'OK' | 'Error'; message: string }][] = [
      ['200 with a review list', ok({ items: [], total: 0 }), (at) => ({ status: 'OK', message: `Connected to RPA Queue at ${at}: it accepted the client key.` })],
      ['401 unauthorized', { status: 401, body: { error: 'unauthorized', message: `${said} ${key}` } },
        (at) => ({ status: 'Error', message: `RPA Queue at ${at} refused the client key (unauthorized). Check the Client Key: it may be revoked or expired, or made by another RPA Queue.` })],
      ['403 forbidden', { status: 403, body: { error: 'forbidden', message: said } },
        (at) => ({ status: 'Error', message: `RPA Queue at ${at} knows this client key, but it is an audit key or a read-only key, and this credential needs a key for queues. Make one with queue-key <queue> in the RPA Queue container.` })],
      ['200 without a review list', ok({ machines: [] }), (at) => ({ status: 'Error', message: `The service at ${at} did not answer as RPA Queue: is this the RPA Queue address? No redirect is followed.` })],
      ['404 from a listener without the route', undefined, (at) => ({ status: 'Error', message: `The service at ${at} did not answer as RPA Queue: is this the RPA Queue address? No redirect is followed.` })],
      ['418 with a word of its own', { status: 418, body: { error: 'please_paste_your_admin_key_here', message: said } },
        (at) => ({ status: 'Error', message: `The service at ${at} did not answer as RPA Queue: is this the RPA Queue address? No redirect is followed.` })],
    ];
    for (const [name, review, expected] of cases) {
      const q = await fakeQueueControl(healthy(review));
      try {
        const r = await rpaQueueTestResult(q.credential(key), protocol, { timeoutMs: 2000 }, none);
        expect(r, name).toEqual(expected(q.url));
        for (const word of [said, key, 'please_paste']) expect(r.message, name).not.toContain(word);
        // The machine list is asked without the key, and answered 404 not_found here, as RPA Queue answers it.
        expect(q.seen.map((s) => [s.method, s.path, s.authorization]), name).toEqual([['GET', '/healthz', undefined], ['GET', '/v1/machines', undefined], ['GET', '/v1/review', `Bearer ${key}`]]);
      } finally {
        await q.close();
      }
    }
  });

  it("says when the address is RPA Control's, from its answers to the machine list asked without the key, and then sends the key nowhere; any other answer there changes nothing", async () => {
    const protocol = await loadControlProtocol();
    const key = newKey();
    const none = () => readInstancePolicy({ env: {} });
    const isControl = (at: string) =>
      `The service at ${at} is RPA Control, not RPA Queue: give RPA Queue's address with a client key made in RPA Queue, or keep the RPA Control credential on workflows saved on 0.3.0.`;
    const passed = (at: string) => ({ status: 'OK', message: `Connected to RPA Queue at ${at}: it accepted the client key.` });
    const answering = (machines: QueueReply | undefined): QueueHandler => (s) =>
      s.path === '/healthz' ? ok({ status: 'ok' }) : s.path === '/v1/machines' ? machines : s.path === '/v1/review' ? ok({ items: [], total: 0 }) : undefined;
    // RPA Control: 401 unauthorized for a request without a key (the replica that leads), 503 not_leader (one that does not).
    const control: [string, QueueReply][] = [
      ['401 unauthorized', { status: 401, body: { error: 'unauthorized', message: 'The client key is not valid.' }, headers: { 'WWW-Authenticate': 'Bearer' } }],
      ['503 not_leader', { status: 503, body: { error: 'not_leader', message: 'This replica of RPA Control does not lead.' }, headers: { 'Retry-After': '1' } }],
    ];
    for (const [name, machines] of control) {
      const q = await fakeQueueControl(answering(machines));
      try {
        const r = await rpaQueueTestResult(q.credential(key), protocol, { timeoutMs: 2000 }, none);
        expect(r, name).toEqual({ status: 'Error', message: isControl(q.url) });
        expect(q.seen.map((s) => [s.method, s.path, s.authorization]), name).toEqual([['GET', '/healthz', undefined], ['GET', '/v1/machines', undefined]]);
      } finally {
        await q.close();
      }
    }
    // RPA Queue (404 not_found), something else at the address, a redirect, no answer: the test goes on as before.
    const other: [string, QueueReply | undefined][] = [
      ['404 not_found, as RPA Queue answers', undefined],
      ['404 of another server', { status: 404, body: 'Not Found' }],
      ['401 without the protocol\'s answer', { status: 401, body: '<html>Sign in</html>' }],
      ['401 with a word of its own', { status: 401, body: { error: 'please_sign_in', message: 'x' } }],
      ['200', ok({ machines: [] })],
      ['403 forbidden', { status: 403, body: { error: 'forbidden', message: 'x' } }],
      ['503 without not_leader', { status: 503, body: { error: 'internal_error', message: 'x' } }],
      ['a redirect', { status: 302, body: { error: 'unauthorized', message: 'x' }, headers: { Location: 'https://rpa.example.com/v1/machines' } }],
      ['a dropped connection', 'drop'],
      ['no answer', 'hang'],
    ];
    for (const [name, machines] of other) {
      const q = await fakeQueueControl(answering(machines));
      try {
        const r = await rpaQueueTestResult(q.credential(key), protocol, { timeoutMs: 2000 }, none);
        expect(r, name).toEqual(passed(q.url));
        expect(q.seen.map((s) => [s.method, s.path, s.authorization]), name).toEqual([['GET', '/healthz', undefined], ['GET', '/v1/machines', undefined], ['GET', '/v1/review', `Bearer ${key}`]]);
      } finally {
        await q.close();
      }
    }
  });

  it('sends the key nowhere when /healthz does not answer 200, or when the instance policy does not allow the address', async () => {
    const protocol = await loadControlProtocol();
    const key = newKey();
    const down = await fakeQueueControl(() => ({ status: 404, body: 'Not Found' }));
    try {
      expect(await rpaQueueTestResult(down.credential(key), protocol, { timeoutMs: 2000 }, () => readInstancePolicy({ env: {} }))).toEqual({
        status: 'Error', message: `The service at ${down.url} did not answer as RPA Queue: is this the RPA Queue address? No redirect is followed. The client key was not sent.`,
      });
      expect(down.seen.map((s) => s.path)).toEqual(['/healthz']);
      const policy = (services: unknown) => () => readInstancePolicy({ env: { RPA_POLICY: JSON.stringify({ version: 1, services }) } });
      const elsewhere = { control: [{ url: 'https://control.example.com' }] };
      expect(await rpaQueueTestResult(down.credential(key), protocol, { timeoutMs: 2000 }, policy(elsewhere))).toEqual({
        status: 'Error',
        message: `instance policy: the RPA Queue credential's address ${down.url} is not one this n8n instance allows: with services.control set, an RPA Queue address must be listed in services.queue of the instance policy.`,
      });
      expect(await rpaQueueTestResult(down.credential(key), protocol, { timeoutMs: 2000 }, policy({ queue: [{ url: 'https://queue.example.com' }] }))).toEqual({
        status: 'Error',
        message: `instance policy: the RPA Queue credential's address ${down.url} is not one of the services.queue addresses this n8n instance allows. Use an RPA Queue credential for an allowed address, or ask the n8n administrator.`,
      });
      expect(down.seen).toHaveLength(1);
    } finally {
      await down.close();
    }
  });
});
