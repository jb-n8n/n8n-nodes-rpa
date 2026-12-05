import type { INodeCredentialTestResult } from 'n8n-workflow';
import type { PortalPolicy } from 'n8n-rpa-engine';
import { browserConfig, desktopRunnerConfig, secretTargetsConfig, secretVariablesConfig, siteLoginConfig, type CredentialData } from './config.js';
import {
  checkRpaControl, checkRpaQueue, controlAddress, type ControlProtocol, RPA_QUEUE, rpaControlConfig, type RpaControlCheckOptions, type RpaControlEndpoint,
} from './control.js';
import type { Engine } from './engine.js';
// No module that needs n8n-workflow at run time (policy-gate.ts, errors.ts): the setup command loads these tests from the
// installed node outside n8n, where it does not resolve (test/setup-bundle.test.ts checks).
import { checkBrowserEndpoint, checkControlAddress, checkDirectRunner, checkQueueAddress, PolicyInvalidError, readInstancePolicy, REQUIRE_POLICY_FIELD, withPolicyHash, type PolicyState } from './policy.js';
import { pingRedis, REDIS_TEST_OK } from './redis-store.js';
import { shownName, stepSigningConfig, stepVerifyConfig, type StepKeyEngine } from './step-credentials.js';

/** A policy that allows no host: the endpoint test only connects and closes. */
const PROBE_POLICY: PortalPolicy = { startUrl: 'about:blank', navHosts: [], subresourceHosts: [], login: [], allowedSubmits: [] };
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const TOKEN_IN_URL_HINT = 'move the token from the URL to the Token field';

/** True when the endpoint URL itself carries a credential (a token= query or user:password@), which ends up in logs. */
export function urlCarriesToken(wsUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(wsUrl);
  } catch {
    return /[?&]token=/i.test(wsUrl);
  }
  if (url.username || url.password) return true;
  return [...url.searchParams.keys()].some((k) => k.toLowerCase() === 'token');
}

/**
 * RPA Step Signing: an HMAC (0.2) key is accepted as before; an Ed25519 key shows its public key and fingerprint (never
 * the private key), for RPA Step Verification and the instance policy.
 */
export function scriptSigningResult(data: CredentialData, engine: StepKeyEngine): INodeCredentialTestResult {
  try {
    const signing = stepSigningConfig(data, engine);
    if (signing.keyType === 'hmac') return { status: 'OK', message: 'Signing key accepted' };
    const { key, kid } = signing;
    return {
      status: 'OK',
      message: `Ed25519 private key accepted. In RPA Step Verification, add Key ID ${kid} with this public key: ${key.publicKeyPem.replace(/\n/g, '')} Its fingerprint, for the instance policy: ${key.fingerprint}`,
    };
  } catch (error) {
    return { status: 'Error', message: reason(error) };
  }
}

/**
 * RPA Step Verification: each key with its use and fingerprint, every revoked bot with its version (characters outside
 * printable ASCII escaped, so a look-alike letter shows), and whether a Legacy HMAC Key is set.
 */
export function stepVerifyResult(data: CredentialData, engine: StepKeyEngine): INodeCredentialTestResult {
  try {
    const v = stepVerifyConfig(data, engine);
    const keys = [
      ...v.instanceKeys.map((k) => `${k.kid} (this instance) ${k.fingerprint}`),
      ...v.ignoredKeys.map((k) => `${k.kid} (not trusted: its Use is not This Instance; set it to This Instance or remove it) ${k.fingerprint}`),
    ];
    const revoked = [...v.revokedBelow].map(([name, below]) => `${shownName(name)}: below ${below}`);
    const legacy = v.legacyHmacKey
      ? 'A Legacy HMAC Key is set: it can also approve steps in the 0.2 format, so empty it once no 0.2 approval remains.'
      : 'No Legacy HMAC Key.';
    return {
      status: 'OK',
      message: `Valid. Public keys: ${keys.length ? keys.join('; ') : 'none'}. Revoked versions: ${revoked.length ? revoked.join('; ') : 'none'}. ${legacy}`,
    };
  } catch (error) {
    return { status: 'Error', message: reason(error) };
  }
}

/** Connects to Redis (through the sentinels with Sentinel) and PINGs; the error is the ConfigError message (no password in it). */
export async function redisTestResult(data: CredentialData, ping: typeof pingRedis = pingRedis): Promise<INodeCredentialTestResult> {
  try {
    return { status: 'OK', message: (await ping(data)) || REDIS_TEST_OK };
  } catch (error) {
    return { status: 'Error', message: reason(error) };
  }
}

/** How long Test connection waits for a free session when the browser service is busy. */
export const CREDENTIAL_TEST_WAIT_MS = 10_000;

/**
 * Connects to the RPA Browser endpoint and closes again. Errors are the engine's golden messages (token and query removed).
 * A browser service whose sessions stay busy for CREDENTIAL_TEST_WAIT_MS passes: its gate checks the token before it
 * looks for a free session, so the token and the address are proven even though no browser was opened.
 * The instance policy comes first: n8n fills a blank secret field from the stored credential, so a test would otherwise
 * send the stored token to whatever address the form holds. An invalid policy, or an endpoint it does not allow
 * (Local Browser included), is refused before any connection or launch.
 */
export async function browserTestResult(
  data: CredentialData, engine: Pick<Engine, 'openSession' | 'createMasker' | 'PLAYWRIGHT_VERSION'>,
  waitMs: number = CREDENTIAL_TEST_WAIT_MS, policy: () => Promise<PolicyState> = () => readInstancePolicy(),
): Promise<INodeCredentialTestResult> {
  let hint = '';
  try {
    const state = await policy();
    if (state.state === 'invalid') throw new PolicyInvalidError(state.reason);
    const endpoint = browserConfig(data);
    checkBrowserEndpoint(state, endpoint);
    // The policy hash too, so a browser service that requires one (BROWSER_GATE_REQUIRE_POLICY) takes the test's session.
    const sent = withPolicyHash(endpoint, state);
    hint = endpoint.wsUrl && urlCarriesToken(endpoint.wsUrl) ? `; ${TOKEN_IN_URL_HINT}` : '';
    const session = await engine.openSession({
      endpoint: sent, policy: PROBE_POLICY, masker: engine.createMasker([endpoint.token]), deadlineMs: Date.now() + waitMs,
    });
    await session.close();
    const [major, minor] = engine.PLAYWRIGHT_VERSION.split('.');
    return { status: 'OK', message: `Connected to the browser server (${major}.${minor})${hint}` };
  } catch (error) {
    // The engine's NoFreeSessionError (matched by name: the engine is loaded lazily).
    if (error instanceof Error && error.name === 'NoFreeSessionError') {
      return { status: 'OK', message: `Connected; the browser service accepted the token but every browser session is busy right now${hint}` };
    }
    return { status: 'Error', message: reason(error) };
  }
}

/**
 * Whether Require Instance Policy is on, as the node reads it (policy-gate.ts secretCredential: on unless false or
 * absent), said last in the Site Login's and Secret Variables' test: `npx n8n-nodes-rpa check layout` reads it there,
 * as n8n's API never gives a credential's data back.
 */
const requirePolicyLine = (data: CredentialData) => {
  const on = data[REQUIRE_POLICY_FIELD] !== false && data[REQUIRE_POLICY_FIELD] !== undefined;
  return `Require Instance Policy: ${on ? 'on' : 'off'}.`;
};

export function siteLoginTestResult(data: CredentialData): INodeCredentialTestResult {
  try {
    const { policy } = siteLoginConfig(data);
    return {
      status: 'OK',
      message: `Valid: ${policy.navHosts.length} site(s) the browser may open, ${policy.login.length} password page(s), ${policy.allowedSubmits.length} form(s) it may submit. ${requirePolicyLine(data)}`,
    };
  } catch (error) {
    return { status: 'Error', message: reason(error) };
  }
}

/**
 * Checks the RPA Secret Variables credential's names, values and May Be Typed Into; the message names the variables and
 * counts the apps and sites, never a value.
 */
export function secretVariablesTestResult(data: CredentialData): INodeCredentialTestResult {
  try {
    const secret = secretVariablesConfig(data);
    const names = Object.keys(secret);
    const targets = secretTargetsConfig(data, Object.values(secret));
    const where = targets ? `. May be typed into ${targets.apps.length} app(s) and ${targets.hosts.length} site(s) only` : '';
    return { status: 'OK', message: `Valid: ${names.length} secret variable(s)${names.length ? `: ${names.join(', ')}` : ''}${where}. ${requirePolicyLine(data)}` };
  } catch (error) {
    return { status: 'Error', message: reason(error) };
  }
}

/**
 * Connects to the RPA Desktop Runner (the certificate is checked against the fingerprint before the token is sent),
 * calls hello and closes. Errors are the engine's messages: unreachable, wrong fingerprint, refused token. An invalid
 * instance policy, or one that turns direct runners off, refuses the test before any connection.
 */
export async function desktopRunnerTestResult(
  data: CredentialData, engine: Pick<Engine, 'probeRunner' | 'runnerConnected'>, policy: () => Promise<PolicyState> = () => readInstancePolicy(),
): Promise<INodeCredentialTestResult> {
  try {
    checkDirectRunner(await policy());
    const hello = await engine.probeRunner(desktopRunnerConfig(data));
    return { status: 'OK', message: engine.runnerConnected(hello.runner?.session ?? {}) };
  } catch (error) {
    return { status: 'Error', message: reason(error) };
  }
}

/**
 * The RPA Control test: the credential's fields as the node reads them (the address rule and the client key's format
 * are RPA Control's own, and the key must belong to the RPA Control URL's address), then /healthz and the
 * authenticated no-op at that address only (control.ts checkRpaControl). No message holds the client key. An invalid
 * instance policy, or one whose services.control does not list the address, refuses the test before any connection.
 */
export async function rpaControlTestResult(
  data: CredentialData, protocol: ControlProtocol, options: RpaControlCheckOptions = {}, policy: () => Promise<PolicyState> = () => readInstancePolicy(),
): Promise<INodeCredentialTestResult> {
  let endpoint: RpaControlEndpoint;
  try {
    endpoint = rpaControlConfig(data, protocol);
    checkControlAddress(await policy(), controlAddress(data, endpoint));
  } catch (error) {
    // A ConfigError, whose message names the field and never shows its value, or the policy's refusal.
    return { status: 'Error', message: reason(error) };
  }
  return await checkRpaControl(endpoint, protocol, options);
}

/**
 * The RPA Queue test: the credential's fields read by the same code as RPA Control's (rpaControlConfig with RPA_QUEUE:
 * the same address rule, and the key must belong to the RPA Queue URL's address), then /healthz, GET /v1/machines
 * without the key (an address that answers as RPA Control fails, and the key is not sent) and GET /v1/review with the
 * key at that address only (control.ts checkRpaQueue). No message holds the client key. An invalid instance policy,
 * or one whose services.queue does not list the address, refuses the test before any connection.
 */
export async function rpaQueueTestResult(
  data: CredentialData, protocol: ControlProtocol, options: RpaControlCheckOptions = {}, policy: () => Promise<PolicyState> = () => readInstancePolicy(),
): Promise<INodeCredentialTestResult> {
  let endpoint: RpaControlEndpoint;
  try {
    endpoint = rpaControlConfig(data, protocol, RPA_QUEUE);
    checkQueueAddress(await policy(), controlAddress(data, endpoint));
  } catch (error) {
    return { status: 'Error', message: reason(error) };
  }
  return await checkRpaQueue(endpoint, protocol, options);
}
