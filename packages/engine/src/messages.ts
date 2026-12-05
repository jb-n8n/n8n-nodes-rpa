import type { StatementRefusal } from './sign3.js';
import type { Locator } from './types.js';

// User-facing texts that several modules share, or that the node and its tests name. A text used in one place stays
// next to its code. Tests assert them verbatim, and test/wording.test.ts checks that none of these contains a use-case word.

/** Words no user-facing text may contain. */
export const USE_CASE_WORDS = /\b(portal|notice|partner)s?\b/i;

/** A step or check that was waiting on the page when it closed (a cancelled run, the run's time budget, a lost browser). */
export const PAGE_CLOSED = 'the page was closed';

// signSteps refusal reasons.
export const STEPS_HASH_MISMATCH = 'the steps do not match the hash that was reviewed';
export const STEPS_NAME_MISMATCH = 'the steps have a different name than the repaired steps item';
export const STEPS_VERSION_MISMATCH = 'the steps version does not match the repaired steps item';
export const STEPS_CHANGED_AFTER_REVIEW = 'the repaired steps changed after they were reviewed';

/** validateScript: a literal secret in the steps; `location` names the step or the field. */
export const secretInLocation = (location: string) => `${location} contains a credential secret`;
/** renderVars: a rendered {{var.x}} value contains a secret. */
export const INPUT_CONTAINS_SECRET = 'an input value contains a credential secret';

// Agent lane: a repair (or a first build) that stopped before it found the data. The node's guidance matches these words.
export const AGENT_OUT_OF_BUDGET = 'the agent ran out of budget';
/** The circle guard stopped the agent: `the repair went in circles: …` (`the AI …` on a first build). */
export const WENT_IN_CIRCLES = 'went in circles';
/** What a repair used, as one sentence: `It used 4 chat model calls and 27,321 tokens.` */
export function costSentence(llmCalls: number, tokens: number, pictures?: { count: number; tokens: number }): string {
  const n = (x: number) => x.toLocaleString('en-US');
  // Desktop repair's screenshots: the provider reports them inside the input tokens; their share is an estimate.
  const shots = pictures && pictures.count > 0
    ? `, about ${n(Math.min(pictures.tokens, tokens))} of them for ${n(pictures.count)} ${pictures.count === 1 ? 'screenshot' : 'screenshots'}`
    : '';
  return `It used ${n(llmCalls)} chat model ${llmCalls === 1 ? 'call' : 'calls'} and ${n(tokens)} tokens${shots}.`;
}

/** An agent-lane failure once the model was called: the message ends with what it used. */
export function withCost(message: string, llmCalls: number, tokens: number, pictures?: { count: number; tokens: number }): string {
  if (llmCalls <= 0) return message;
  return `${message}${/[.!?]$/.test(message) ? '' : '.'} ${costSentence(llmCalls, tokens, pictures)}`;
}

// Agent lane: the run ended on a login outcome after the agent's own sign_in.
export const agentSignInLocked = (note: string) => `the site says the account is locked after the agent's sign-in: ${note}`;
export const agentSignInRejected = (note: string) => `the site rejected the agent's sign-in: ${note}`;

/** Agent tool enter_code when the Site Login has no TOTP secret. */
export const NO_TOTP_SECRET = 'no authenticator secret is configured for this site; call done with outcome "blocked"';
/** Agent tools: why a control is refused (the destructive denylist), after "refused: e12 " or "refused: a section header contains a control that ". */
export const LOOKS_DESTRUCTIVE = 'looks like it deletes, cancels, pays, sends or otherwise changes something, or signs out';

// Trust gate. Golden: tests assert them verbatim.
/** Also what steps signed with an earlier Step Signing key get: the way back is the import form's sign-again page. */
export const UNSIGNED_REQUIRED =
  'The steps are not signed, or the signature is not valid, and Require Signed Steps is on. '
  + 'To sign a bot again, for example after the signing key changed, open the import form, leave Bot file empty and type the bot\'s name. '
  + 'Its steps may also have been changed in the Data Table after they were approved: read every step on the form before you approve. '
  + 'Steps used without the form: sign them with Sign Steps first.';
export const SIGNATURE_INVALID =
  'The signature is not valid for these steps: it does not match their name, version, start site, Site Login or approver.';
/** An HMAC approval (pw-steps/2) on a node with no key to check it. */
export const SIGNATURE_WITHOUT_KEY =
  'an HMAC signature (pw-steps/2) is present but no key to check it is attached: fill the Legacy HMAC Key of the RPA Step Verification credential, or attach the HMAC RPA Step Signing credential that approved the steps';
export const UNSIGNED_WRITES =
  'Unsigned steps cannot sign in, submit a form or download through a form. Sign them with Sign Steps, or turn on Options → Allow Unsigned Writes.';
export const UNSIGNED_SECRET_FILL =
  'Unsigned steps cannot type a secret into a password field (fill with secret: true). Sign them with Sign Steps; Allow Unsigned Writes does not cover it.';
/** A desktop fill of a secret variable in unsigned steps: as a secret fill in the browser, only signed steps type one. */
export const UNSIGNED_SECRET_VARIABLE = 'Unsigned steps cannot type a secret variable. Sign them with Sign Steps; Allow Unsigned Writes does not cover it.';
/** A value of the RPA Secret Variables credential would be typed on a host its May Be Typed Into does not list. */
export const secretHostNotListed = (where: string) =>
  `A value from the RPA Secret Variables credential may not be typed on ${where}: the credential's May Be Typed Into does not list it. List it there only if the value is meant for it.`;
/** A desktop run of an app the RPA Secret Variables credential's May Be Typed Into does not list: refused before the app starts. */
export const secretAppNotListed = (app: string) =>
  `The RPA Secret Variables credential's May Be Typed Into does not list ${app}, so this run may not start it. Add ${app} there, or remove the credential from this node.`;
/**
 * A signIn with changePassword in unsigned steps: refused at the trust gate before the browser opens, whatever Allow
 * Unsigned Writes says, and by the step itself before anything is typed.
 */
export const UNSIGNED_CHANGE_PASSWORD = 'Unsigned steps cannot set a new password (signIn.changePassword). Sign them with Sign Steps.';
export const nameMismatch = (signed: string, expected: string) => `the signed steps are named "${signed}", not "${expected}"`;
export const versionMismatch = (signed: number, expected: number) => `the signed steps are version ${signed}, but Expected Version is ${expected}`;
export const startSiteMismatch = (signed: string, expected: string) => `the signed steps start on ${signed}, but this run starts on ${expected}`;

// Key-pair approvals (pw-steps/3) and the end of HMAC approvals (pw-steps/2). Golden: tests assert them verbatim. Each
// refusal names its code in brackets, so that a workflow or a person can tell the reasons apart.
/** A pw3 approval on a node without the credential that holds the public keys. The signing key is never used to check one. */
export const PW3_WITHOUT_VERIFY =
  'The steps carry a key-pair approval (pw-steps/3), and no RPA Step Verification credential is attached: attach the one that holds the public key of the RPA Step Signing credential that approved them.';
/** Why a pw3 approval refused, by verifySignedSteps' reason. */
const APPROVAL_REFUSED: Record<StatementRefusal, string> = {
  invalid_argument: 'the public keys or the trusted keys given to the check cannot be read',
  too_many_keys: 'the RPA Step Verification credential lists more public keys than a run checks',
  envelope_malformed: 'the signature is not a well-formed key-pair approval, so it was changed after the steps were approved',
  signature_invalid: 'no public key of the RPA Step Verification credential verifies it: the steps were approved with another key, or their row was changed after they were approved',
  key_untrusted: "the key that approved them is not trusted on this n8n instance: its fingerprint is not in signing.trustedKeys of the instance policy",
  statement_invalid: 'the approval it carries is not one this version can read',
  statement_not_yet_valid: "it is dated more than 5 minutes after this n8n host's clock: check the clock here and where the steps were approved",
  statement_expired: 'it has expired: approve the steps again',
  steps_mismatch: 'it is for other steps: the steps, their name, version or start changed after they were approved',
  bind_mismatch: 'it is for another RPA Site Login or another n8n instance',
};
export const approvalRefused = (reason: StatementRefusal) => `The approval of these steps is not accepted (${reason}): ${APPROVAL_REFUSED[reason]}.`;
/** A version below the floor of the verify credential's Revoked Versions. */
export const versionRevoked = (name: string, version: number, below: number) =>
  `Version ${version} of "${name}" is revoked (version_revoked): the RPA Step Verification credential's Revoked Versions lets only version ${below} and later run.`;
/** The day after which HMAC approvals no longer run: the instance policy's acceptHmacUntil, or the default. */
export const hmacNoLongerAccepted = (until: string) =>
  `The steps carry an HMAC approval (pw-steps/2), which this n8n instance accepted until ${until} (acceptHmacUntil). Approve them again with a key pair: an RPA Step Signing credential with Key Type Ed25519.`;
/** Said on a run of an HMAC approval before that day. */
export const hmacDeprecated = (until: string) =>
  `These steps run on an HMAC approval (pw-steps/2), accepted until ${until} (acceptHmacUntil). Approve them again with a key pair (an RPA Step Signing credential with Key Type Ed25519) before then.`;

// Network guard. Golden: tests assert them verbatim.
export const browserUnreachable = (url: string) =>
  `Could not connect to the browser server at ${url}. Is it running? With the compose stack: docker compose up -d browser; on a Windows machine, run & "C:\\Program Files\\RPA Runner\\rpa.cmd" status there in an administrator PowerShell (README: Where the browser runs).`;
export const browserVersionMismatch = (server: string, client: string) =>
  `The browser server is version ${server} but this node needs ${client}. Use image mcr.microsoft.com/playwright:v${client}.`;
export const CHROMIUM_MISSING = 'Chromium not found. Run: npx playwright install chromium';
/** The endpoint answered the upgrade with 401/403. `url`: origin + pathname only. */
export const tokenRefused = (url: string) =>
  `The browser server at ${url} refused the token. Check the Token in the RPA Browser credential.`;
/**
 * The browser service's gate refused the session for lack of a policy hash (its BROWSER_GATE_REQUIRE_POLICY is on): the
 * n8n process runs without an instance policy. `url`: origin + pathname only.
 */
export const browserPolicyRequired = (url: string) =>
  `The browser service at ${url} accepts only an n8n that runs under an instance policy (BROWSER_GATE_REQUIRE_POLICY), and this n8n process has none. Set RPA_POLICY_FILE on every n8n process that runs workflows (docs/reference/instance-policy.md).`;
/** A policy hash that is not one: the node sends only its own, so this is a fault, refused before anything connects. */
export const POLICY_HASH_INVALID = 'The instance policy hash must be 64 lowercase hexadecimal digits.';
/**
 * The browser service's gate still answered 503 busy (every session in use) when the session wait ended: the code busy,
 * cause no_free_session, which the node's guidance reads from the bracket. `url`: origin + pathname only; `seconds`: how
 * long the run waited.
 */
export const noFreeBrowserSession = (url: string, seconds: number) =>
  `No browser session of the browser service at ${url} was free within the wait of ${seconds} s (no_free_session).`;
/**
 * The gate still answered 503 draining (the replica is shutting down) when the session wait ended: browser_unavailable,
 * as before. `url`: origin + pathname only; `seconds`: how long the run waited.
 */
export const browserDraining = (url: string, seconds: number) =>
  `The browser service at ${url} was shutting down and took no new browser session within the wait of ${seconds} s. Run again once it is back, or run more than one replica of it.`;
/**
 * CDP mode: the endpoint's discovery answer (/json/version) named a browser address on another host. The engine connects
 * only to the configured host. `url`: origin + pathname only; `host`: the other host's name, as parsed.
 */
export const cdpOtherHost = (url: string, host: string) =>
  `The Chrome DevTools Protocol endpoint at ${url} gave a browser address on another host (${host}). The token is sent only to the host in Endpoint URL: if that other host is meant, put its wss:// address in Endpoint URL.`;
/** CDP mode: the discovery address answered with a redirect, which is not followed. `url`: origin + pathname only. */
export const cdpDiscoveryRedirect = (url: string) =>
  `The Chrome DevTools Protocol endpoint at ${url} answered with a redirect, which is not followed: the token is sent only to the address in Endpoint URL. Put the address it redirects to in Endpoint URL.`;
export const ENDPOINT_NOT_SECURE =
  'Plain ws:// is allowed only on localhost, or on a private-network host with Private Network Endpoint on and a token. Use wss:// for remote endpoints.';
// A wss:// browser server with a self-signed certificate, trusted by the Certificate Fingerprint in the credential.
export const BROWSER_FINGERPRINT_INVALID = 'The certificate fingerprint must be 64 hexadecimal characters (SHA-256), with or without colons.';
export const BROWSER_FINGERPRINT_NEEDS_WSS = 'A certificate fingerprint needs a wss:// Endpoint URL in Browser Server mode.';
/** The server presented another certificate. No request and no token was sent to it; the TLS handshake, with the host name, was. */
export const BROWSER_FINGERPRINT_MISMATCH = "The browser server's certificate does not match the Certificate Fingerprint in the RPA Browser credential.";
/**
 * A connection over wss:// or https:// met a certificate that n8n's Node.js process does not trust (self-signed, an
 * unknown issuer, expired, or another host name), and no fingerprint is set. When the handshake that failed was the
 * one with the configured address itself, no request and no token was sent. The failure can also come after the
 * configured server received the request and the token: it redirected the connection to a host whose certificate is
 * not trusted, or, in CDP mode, its discovery answer named such a host.
 */
export const BROWSER_CERT_NOT_TRUSTED =
  "n8n does not trust the browser server's certificate. If the server uses a certificate of its own, put its SHA-256 fingerprint in Certificate Fingerprint (SHA-256) on the RPA Browser credential.";
/** The same in Chrome DevTools Protocol mode, where the credential has no Certificate Fingerprint field. */
export const BROWSER_CERT_NOT_TRUSTED_CDP =
  "n8n does not trust the browser server's certificate. Use a certificate that n8n's Node.js process trusts, for example one from an authority listed in NODE_EXTRA_CA_CERTS.";
export const notHttp = (protocol: string) => `URL must start with http:// or https:// (got "${protocol}").`;
export const privateAddress = (host: string) =>
  `Blocked: ${host} resolves to a private network address. Turn on Options → Allow Private Network if this site is on your own network.`;
/** A private address with Allow Private Network on, on a host the person did not name (policy.privateHosts: a try, or an import in a workflow the MCP can run). */
export const privateNotNamed = (host: string) =>
  `Blocked: ${host} resolves to a private network address, and this run opens one only on a site named on the node: add ${host} to Options → Also Allow These Sites.`;
export const offListSite = (host: string, navHosts: string[]) =>
  `Blocked: the page tried to open ${host}, which is not allowed. This run only visits ${navHosts.join(', ')}. Add it under Options → Also Allow These Sites if this is expected.`;
/** A goto step to a host the run may not open (policy/validate.ts): offListSite's words, for a step rather than the page. */
export const gotoOffList = (where: string, host: string, navHosts: string[]) =>
  `${where} opens ${host}, which is not allowed. This run only visits ${navHosts.join(', ')}. Add it under Options → Also Allow These Sites (with a Site Login: its Sites the Browser May Open) if this is expected.`;
/** A fatal violation with no more specific message (writes, sockets, sign-in refusals): the v1 text. */
export const BLOCKED_REQUEST = 'a blocked request was attempted during the run';
/**
 * A blocked write, named: `request` is `METHOD host/path` (no query; session segments masked as `(…)`), `readLine` the
 * same as a Requests That Only Read line (a masked segment written with *). A site that posts to read (SAP) is the common
 * case; a real write needs a declared submission.
 */
export const blockedPost = (request: string, readLine: string) =>
  `${BLOCKED_REQUEST}: ${request}. If it only reads data, list it in the RPA Site Login under Requests That Only Read, as ${readLine}; if it saves or sends, only a step that submits may send it, listed under Forms It May Submit.`;
export const blockedWrite = (request: string) =>
  `${BLOCKED_REQUEST}: ${request}. Only a step that submits may send it, listed in the RPA Site Login under Forms It May Submit.`;
/** A main-frame navigation the destructive-action denylist refused (agent and replay sessions). */
export const blockedActionAddress = (request: string) =>
  `${BLOCKED_REQUEST}: ${request}. Its address looks like an action (such as delete, send or sign out), which this run does not open.`;
/** A step stopped only because the session recorded a fatal violation (steps/run.ts). */
export const BLOCKED_STOP = 'stopped: a blocked request was attempted';

// Optional Site Login.
export const SIGNIN_NEEDS_SITE_LOGIN = 'signIn needs a Site Login credential';
/** A two-page signIn clicked next, but the password field did not appear within the step timeout (drift). A username page that comes back is `detected:login_failed` instead. */
export const SIGNIN_NEXT_NO_PASSWORD = 'signIn: after Next the password field did not appear';

// signIn with totp.source 'workflow': the one-time code comes from the run's code provider (the node's One-Time Code
// Workflow). The step failure is `detected:mfa_code: <one of these>` (auth_blocked); none of them carries the code.
/** The steps take the code from a workflow, but the run has no code provider: a configuration error. */
export const CODE_WORKFLOW_NOT_SET =
  'the sign-in takes its one-time code from a workflow, but no One-Time Code Workflow is set (Options → One-Time Code Workflow)';
export const codeWorkflowTimedOut = (seconds: number) => `the one-time code workflow did not return a code within ${seconds} s`;
export const CODE_WORKFLOW_NOT_A_CODE = 'the one-time code workflow did not return a code of 6 to 10 digits';
export const codeWorkflowFailed = (message: string) => `the one-time code workflow failed: ${message}`;
export const CODE_WORKFLOW_REJECTED_TWICE = 'the site rejected the one-time code from the workflow twice';
/** The retry after a rejected code got the same code back from the workflow: never typed a second time. */
export const CODE_WORKFLOW_SAME_CODE = 'the one-time code workflow returned the code the site rejected; it was not typed again';
/** A signIn with totp.via: the code field did not show within the step timeout after the password or the last via click (drift). */
export const signInCodeFieldMissing = (seconds: number, clicked: number, total: number) =>
  `signIn: the one-time code field did not appear within ${seconds} s after the password was submitted (${clicked} of ${total} totp.via clicked)`;
/** Where the code of a signIn with totp comes from, as signInUnfinished names it, and whether the Site Login has a TOTP Secret. */
export type SignInCodeSource = 'totp secret' | 'no totp secret' | 'workflow' | 'workflow, no totp secret';
const SIGN_IN_CODE_SOURCE: Record<SignInCodeSource, string> = {
  'totp secret': "This step types an authenticator app's code, made from the Site Login's TOTP Secret.",
  'no totp secret': "This step types an authenticator app's code, and the Site Login has no TOTP Secret to make it.",
  workflow: 'This step types the code from the One-Time Code Workflow.',
  'workflow, no totp secret': 'This step types the code from the One-Time Code Workflow, and the Site Login has no TOTP Secret.',
};
/**
 * signIn with totp and no totp.via: after the password the site moved to another of its declared sign-in pages, and the
 * step's code field did not show there within the step timeout (`detected:mfa_other: …`, auth_blocked). Nothing was typed
 * after the password, so the login breaker stays closed. `page` is the address as a refusal shows it, `title` the page's
 * title ('' for none), `field` the code field as the node names a locator.
 */
export const signInUnfinished = (page: string, title: string, field: string, seconds: number, source: SignInCodeSource) =>
  `the sign-in did not finish: the site asks for another kind of code or second factor on its sign-in page ${page}${title ? ` (titled "${title}")` : ''}, `
  + `and the code field of this step (${field}) did not show there within ${seconds} s. ${SIGN_IN_CODE_SOURCE[source]}`;
/** signIn.changePassword with via: the change form's first new-password field did not show within the step timeout (drift). */
export const changePasswordFormMissing = (seconds: number, clicked: number, total: number) =>
  `signIn: the change-password form did not appear within ${seconds} s after the site asked for a new password (${clicked} of ${total} changePassword.via clicked)`;
/**
 * signIn.changePassword.signInAgain: the site took the new password, but neither its sign-in page nor any other page
 * showed within the step timeout (drift). The output still says passwordChanged.
 */
export const signInAgainPageMissing = (seconds: number) =>
  `signIn: the site took the new password, but its sign-in page did not show again within ${seconds} s`;
/** The agent's two-page sign_in typed the username and moved to the password page, but never ran its second call. */
export const AGENT_SIGN_IN_UNFINISHED = 'the agent typed the username but did not finish signing in on the password page';

// Shape, locators, verification and the start page.
export const FIRST_STEP_GOTO = 'the first step must be goto to an absolute URL, or set startUrl';

/** A locator as the node UI names it (Find by + value). */
export const describeForUser = (loc: Locator): string => {
  if ('role' in loc) return `Role and Name ${loc.role}${loc.name !== undefined ? ` "${loc.name}"` : ''}`;
  if ('label' in loc) return `Form Label "${loc.label}"`;
  if ('text' in loc) return `Visible Text "${loc.text}"`;
  if ('testId' in loc) return `Test ID "${loc.testId}"`;
  return `CSS Selector "${loc.css}"`;
};
const locatorSuggestion = (desc: string): string =>
  desc.startsWith('Visible Text ') || desc.startsWith('Form Label ')
    ? 'Check the spelling or try Find by: Role and Name.'
    : 'Check the spelling or try Find by: Visible Text.';
/**
 * For signed steps, in place of locatorSuggestion: their owner cannot change a locator on the node ("Find by" is a field
 * of a node whose steps are typed in), so the message names the two ways on.
 */
export const SIGNED_CONTROL_GONE =
  'The page no longer has that control. To go on, change the bot on the import form, or let self-repair fix it if it is set up (AI Repair on the RPA node).';
/** A step failure of signed steps: the Find-by advice of locatorNotFound replaced by SIGNED_CONTROL_GONE; anything else unchanged. */
export const signedStepMessage = (message: string): string =>
  message.replace(/Check the spelling or try Find by: (?:Visible Text|Role and Name)\./, SIGNED_CONTROL_GONE);
/**
 * For the import form's replay (runDraft), in place of locatorSuggestion: the person on the form changes the step
 * itself, on the values page, as JSON or in the file, not a Find by field, using the names the message lists.
 */
export const IMPORT_CONTROL_GONE =
  "To go on, change the step's control name to one the page shows: with Change values or Change the steps as JSON on the import form, or in the file.";
/** A failure of the import's replay: the Find-by advice of locatorNotFound replaced by IMPORT_CONTROL_GONE; anything else unchanged. */
export const importStepMessage = (message: string): string =>
  message.replace(/Check the spelling or try Find by: (?:Visible Text|Role and Name)\./, IMPORT_CONTROL_GONE);
export const locatorNotFound = (desc: string, url: string, seconds: number): string =>
  `No element found for ${desc} on ${url} after ${seconds} s. ${locatorSuggestion(desc)}`;
/**
 * What the page shows at a control that is not there (steps/page-offers.ts): its visible links and buttons, or its
 * fields and lists, by `names` already shown as text (masked, one line, cut), nearest first; `more` it shows besides.
 */
export const pageShows = (kind: 'buttons' | 'fields', names: readonly string[], more: number): string => {
  if (names.length === 0) return kind === 'buttons' ? 'The page shows no links or buttons.' : 'The page shows no fields or lists.';
  const list = names.map((n) => `"${n}"`).join(', ');
  return `The page shows these ${kind === 'buttons' ? 'links and buttons' : 'fields and lists'}: ${list}${more > 0 ? `, and ${more} more` : ''}.`;
};
const stepList = (steps: readonly number[]): string =>
  steps.length === 1 ? `Step ${steps[0]}` : `Steps ${steps.slice(0, -1).join(', ')} and ${steps[steps.length - 1]}`;
/** The import's replay checked the later steps on the same page (steps/page-offers.ts); `allThere`: none is missing. */
export const checkedWithoutActing = (steps: readonly number[], allThere: boolean): string =>
  `${stepList(steps)} ${steps.length === 1 ? 'was' : 'were'} checked on this page too, without acting${allThere ? `: ${steps.length === 1 ? 'its control is' : 'their controls are'} there` : ''}.`;
/** A later step whose control is not on the page either. */
export const alsoMissing = (step: number, intent: string, lookedFor: string): string =>
  `Step ${step} (${intent}) cannot find ${lookedFor} here either.`;
/** Where the check of later steps stopped: the steps from `step` to `last` come after one that can change the page. */
export const notCheckedFrom = (step: number, last: number): string =>
  step >= last
    ? `Step ${step} was not checked: it comes after a step that can change the page.`
    : `Steps ${step} ${last === step + 1 ? 'and' : 'to'} ${last} were not checked: they come after a step that can change the page.`;
export const locatorNotUnique = (desc: string, count: number): string =>
  `${desc} matches ${count} elements. Use a more specific locator; it must match exactly one.`;
export const countMismatch = (expected: number, stated: string, found: number): string =>
  `Expected ${expected} rows (the page says "${stated}") but found ${found}. Nothing was marked successful.`;
export const notReachedNetworkIdle = (seconds: number): string => `the page did not reach network idle within ${seconds} s`;
export const notLoaded = (seconds: number): string => `the page did not finish loading within ${seconds} s`;
export const BROWSER_ERROR_PAGE = 'the browser showed an error page instead of the site';

/** What the browser's network errors that a first run meets mean, by Chromium's name for them (net::ERR_…). */
const NETWORK_SENTENCES: [RegExp, (host: string) => string][] = [
  [/^ERR_NAME_NOT_RESOLVED$/, (h) => `${h} could not be found: no site answers to that name. Check the address, and that the site is up.`],
  [/^ERR_CONNECTION_REFUSED$/, (h) => `${h} refused the connection: nothing answers at that address and port. Check the address, and that the site is up.`],
  [/^ERR_(CONNECTION_)?TIMED_OUT$/, (h) => `${h} did not answer in time. Check the address, or try again later.`],
  [/^ERR_(CERT_[A-Z_]+|SSL_[A-Z_]+|BAD_SSL_CLIENT_AUTH_CERT)$/, (h) => `The certificate of ${h.replace(/^The site/, 'the site')} was not accepted: it may have expired, be made by the site itself, or name another site. Check the address, or the site's certificate.`],
];
/**
 * A browser error that names a network failure (`page.goto: net::ERR_NAME_NOT_RESOLVED at http://site/x`) as a sentence
 * that names the site and says what happened, with the browser's own text after it in brackets for support; any other
 * text unchanged. The bracketed text keeps `net::ERR_`, which classify.ts reads (site_down).
 */
export function networkSentence(text: string): string {
  const m = /net::(ERR_[A-Z_]+)(?: at (\S+))?/.exec(text);
  if (!m) return text;
  const say = NETWORK_SENTENCES.find(([re]) => re.test(m[1]))?.[1];
  if (!say) return text;
  const url = m[2] !== undefined && URL.canParse(m[2]) ? new URL(m[2]) : undefined;
  // "The site …" first: a message may be shown with its first letter in capitals, which a host name must not get.
  return `${say(url ? `The site ${url.host}` : 'The site')} (browser: ${text.trim()})`;
}

/** A desktop choose step whose option is only run variables that are all empty: there is no item to look for. */
export const emptyChoice = (names: readonly string[]): string =>
  `the run variable ${names.map((n) => `"${n}"`).join(' and ')} is empty, so there is no item to choose: give it a value in Options → Variables of the RPA node`;
/** The part of a fill's failure that says the field did not take the value: classify.ts reads it (policy_violation). */
export const VALUE_NOT_TAKEN = ' did not take the value ';
/** A fill whose value the field's type refuses (Playwright's "Malformed value", for example text in a date field). */
export const valueNotTaken = (field: string, value: string, raw: string): string =>
  `the field ${field}${VALUE_NOT_TAKEN}${value}: it does not fit that field, for example text in a date field (browser: ${raw.trim()})`;
export const tooManyRows = (n: number): string => `limit: more than ${n} rows`;

// Capture verbs and output limits.
export const PDF_NEEDS_HEADLESS = 'capture: Save as PDF needs headless Chromium';
export const PAGE_SHOWS_CREDENTIAL = 'the page shows a credential';
export const NOT_A_TABLE = (desc: string): string => `${desc} is not a table`;
export const screenshotTooTall = (h: number): string => `limit: the page is ${h} px tall; screenshots are limited to 16384 px`;
export const captureTooLarge = (what: 'screenshot' | 'PDF', bytes: number): string => `limit: the ${what} is ${bytes} bytes; the limit is 52428800 bytes`;
export const runBinaryTooLarge = (bytes: number): string => `limit: the run produced ${bytes} bytes of files; the limit is 262144000 bytes`;
/** The text of every row of one run together. */
export const rowTextTooLarge = (bytes: number): string => `limit: the rows hold ${bytes} bytes of text; the limit is 20971520 bytes`;
// Capture failures.
export const FRAME_NOT_CHECKED = 'capture: a frame on the page could not be checked for credentials';
export const PDF_TIMED_OUT = 'capture: the PDF could not be made: timed out';
export const elementTooTall = (h: number): string => `limit: the element is ${h} px tall; screenshots are limited to 16384 px`;

// Writes.
export const PASSWORD_FILL_REFUSED = 'Fill and Submit Form cannot fill password fields. For sites behind a login, use Run Steps with a Site Login.';
export const PASSWORD_FILL_REFUSED_STEPS = 'fill cannot type into a password field: passwords are typed only by signIn with a Site Login';
export const PRESS_PASSWORD_REFUSED = 'press cannot send a key to a password field: passwords are typed only by signIn with a Site Login';
export const formPostsElsewhere = (host: string, hosts: string[]): string =>
  `the form posts to ${host}, which is not allowed. This run only submits to ${hosts.join(', ')}. Add it under Options → Also Allow These Sites if the form is meant to post there.`;
export const WINDOW_STEP_NOT_CLICK = 'the write window must be on a click step';
/** A {{var.x}} in a locator of a step that writes or types secrets: a run variable must never steer a write. */
export const varInWriteLocator = (at: string): string => `${at}: {{var.*}} is not allowed in a locator of a step that writes or signs in; use a fixed locator`;
/** A `when` on a run variable on a step that signs in or writes (signIn, submit, download, the write window click). */
export const whenVarOnWrite = (at: string): string => `${at}.when may not use a variable on a step that signs in or writes`;
/** A `when` on a variable that a secret fill types: whether the step ran would tell whether the secret equals a literal. */
export const whenVarSecret = (at: string): string => `${at}.when may not test a variable that a secret fill types`;
/** "step 9" or "steps 9 to 14" (numbers from 1). */
export const stepRange = (from: number, to: number): string => (from === to ? `step ${from}` : `steps ${from} to ${to}`);
/** An optional group whose steps are not one contiguous run of top-level steps. */
export const groupNotContiguous = (name: string): string => `the steps that run only when ${name} is true must follow one another`;
/** An optional group that holds step 1: the start page opens before the steps run, so the first step always runs. */
export const groupFirstStep = (name: string): string => `the optional group ${name} may not hold step 1: the first step opens the start page and always runs`;
/** An optional group with a variable that a secret fill types or a password change sets. */
export const groupVarSecret = (name: string): string => `an optional group may not use ${name}: a secret fill types it or a password change sets it`;
/** R4: skipping a group must never remove a check that guards a later write. */
export const groupGuardsWrite = (from: number, to: number, write: number): string =>
  `${stepRange(from, to)} ${from === to ? 'includes' : 'include'} a check that guards the write at step ${write}: it cannot be skipped`;
/** The words of groupVarInvalid that the node's guidance looks for (its configuration error points at Options → Variables). */
export const GROUP_VAR_INVALID_WORDS = ', and its value is neither true nor false: set ';
/** The run variable of an optional group has a value other than true or false (checked before the browser opens). */
export const groupVarInvalid = (name: string, from: number, to: number): string =>
  `${stepRange(from, to)} run only when ${name} is true${GROUP_VAR_INVALID_WORDS}${name} to true or false in Run Steps → Options → Variables, or leave it empty to skip them`;
/** Why an optional group was skipped: its variable is false, or has no value (the default: a group runs only when asked). */
export const groupSkipped = (name: string, why: 'false' | 'unset'): string => (why === 'unset' ? `${name} is not set` : `${name} is false`);
/** AI repair and optional groups or allowed requests. */
export const REPAIR_REFUSED_CHOICES =
  'AI repair does not work yet on steps with optional groups (runIf) or allowed requests (allow): turn AI Repair off for these steps';
/**
 * A {{var.x}} in a locator key the run never renders (label, testId, css, frame, role, a window selector, a UI Automation
 * controlType, automationId or className, any key of a pop-up handler): it would be matched as literal text.
 */
export const varNotRendered = (at: string): string => `${at}: {{var.*}} is never rendered here; a run variable is rendered only in the name of a Role and Name locator, the text of a Visible Text locator (both in steps, not in pop-up handlers) and the name of a UI Automation condition`;
export const renderedTooLong = (n: number): string => `limit: a rendered value is longer than ${n} characters`;
export const inputTooLong = (name: string, n: number): string => `limit: input "${name}" is longer than ${n} characters`;

// Repair rules.
export const REPAIR_NEEDS_ID_AND_EXTRACT = 'AI repair needs an ID Pattern and an extract step.';
export const REPAIR_REFUSED_WRITES = 'AI repair is not available for steps that submit forms or download through a form.';
export const FIRST_RUN_NEEDS_NAME = 'A first run needs a name: set Options → Name.';
export const REPAIR_ALREADY_RAN = 'AI repair already ran in this execution';
/** Appended to a script-lane drift when a two-page sign-in typed the username but no password was submitted. */
export const REPAIR_SIGN_IN_HALF_DONE = 'AI repair cannot finish a sign-in whose username was already typed: fix the signIn step by hand';
export const REPAIR_PASSWORD_CHANGE_HALF_DONE = 'AI repair cannot finish a password change whose fields were already typed: fix the signIn step by hand';
export const NO_STEPS_NO_REPAIR = 'there are no steps yet and AI repair is off';
export const COMPILE_TOUCHES_SUBMIT = 'the repair would drop or change a form submission step';
export const COMPILE_EMITS_SUBMIT = 'repaired steps never contain a submit step';
// Repair is for data feeds.
export const REPAIR_NO_CAPTURES =
  'AI repair works only on steps that extract rows or download one file: remove screenshot, PDF, read and table steps, or turn AI Repair off';
// Repair of a document that downloads one checked file.
/**
 * Steps that download more than one file, download inside paginate, or download and extract: AI repair cannot repair
 * them, so a run with AI Repair on runs them without it (lane/task.ts) and says this; `steps check` warns with it.
 */
export const REPAIR_OFF_DOWNLOADS =
  'AI repair does not run on these steps: it repairs a download only in steps with exactly one download step, outside paginate, and no extract step';
/** The fix `steps check` gives with REPAIR_OFF_DOWNLOADS. */
export const REPAIR_OFF_DOWNLOADS_FIX =
  'The steps run as they are, without AI repair. For a bot that repairs itself (the bot-with-repair pattern), give it one download step: one bot per file.';
export const REPAIR_DOWNLOAD_NEEDS_CHECK =
  'AI repair of a download needs a check on the download step that names the file or its columns (check.name or check.columns).';
export const FIRST_RUN_NEEDS_TARGET =
  'A first run needs either an ID Pattern (to read rows) or an Expected File with a file name pattern or required columns (to download a file), not both.';
// A first run's Expected File meets the download step rules before the browser opens.
export const expectedFileInvalid = (issues: string[]) => `Expected File: ${issues.join('; ')}`;
// An empty result is never evidence that steps an AI wrote work: a file with no data rows (or no bytes) does not count,
// in the agent's own download as in the proof, whatever the download step's checks allow.
export const PROOF_EMPTY_FILE = 'the proof downloaded a file with no data rows, and an empty result cannot confirm repaired steps';
export const AGENT_EMPTY_FILE =
  'the file has no data rows, so it does not count: if the page has choices (boxes, dates, filters), set them and download again; if the data is really not there, call done with not_found';
export const FILE_WITHHELD = 'the repaired steps did not pass the proof, so the downloaded file was not delivered';
// A file task never succeeds without its file.
export const FILE_NOT_DELIVERABLE = 'the proof passed but there is no downloaded file to deliver, so nothing was delivered';
export const ROWS_WITHHELD ='the repaired steps did not pass the proof, so the rows were not delivered (turn on Options → Deliver Unconfirmed Rows to receive them)';
export const COMPILE_CHANGES_FILE_CHECK = 'a repair may not change the file checks of the download step';
// A CDP connection cannot read downloaded files, so the node refuses before the browser opens.
export const DOWNLOAD_NEEDS_BROWSER_SERVER =
  'Downloads need the Browser Server or Local Browser mode: a Chrome DevTools Protocol (CDP) connection cannot read downloaded files. Pick an RPA Browser credential in Browser Server mode for this node.';

// Imports (Chrome Recorder, Playwright code, UiPath). Golden: tests assert them verbatim.
export const IMPORT_NEEDS_SITE_LOGIN = 'The recording signs in: attach an RPA Site Login so the import can sign in without the typed password.';
export const IMPORT_REFUSES_WRITES = 'Imported steps that submit a form or post to download cannot be adopted: repair and import never write.';
export const IMPORT_NOT_ADOPTABLE =
  'These steps read no rows, download no file and take no screenshot, so there is nothing to prove: the draft is returned for review but cannot be signed.';
/** Steps that do something a replay could prove, in a shape it cannot: what they do (`found`), and what stands in the way. */
export const importCannotProve = (found: string, why: string) =>
  `These steps ${found}, but ${why}: the draft is returned for review but cannot be signed.`;
export const IMPORT_ROWS_NEED_ID =
  'These steps read rows, but a step that reads them has no idPattern, so the replay cannot check the rows: the draft is returned for review but cannot be signed. Give each extract and extractTable step an idPattern, the shape of the ID every row has, such as INV-\\d{4}.';
export const IMPORT_UNSUPPORTED_TARGET = 'Only JavaScript or TypeScript Playwright code can be imported; record with --target javascript.';
export const IMPORT_EMPTY = 'Nothing in this file could be turned into steps.';
export const IMPORT_PROOF_FAILED = 'The imported steps ran, but replaying them in a fresh browser did not pass the proof, so there is nothing to sign';

// Desktop step sets and the desktop runner. Golden: tests assert them verbatim.
/** A desktop step set reached the browser lane (parseScript), or the reverse. */
export const DESKTOP_STEPS_NEED_RUNNER = 'these are desktop steps (surface "desktop"): they run on a desktop runner, never in a browser. Attach an RPA Desktop Runner credential.';
export const BROWSER_STEPS_NEED_BROWSER = 'these are browser steps: they run in a browser, never on a desktop runner. Attach an RPA Browser credential.';
export const secretFillValue = (path: string) => `${path} must be exactly one {{var.name}} template (nothing before or after it) when secret is true`;
export const reservedTemplate = (path: string, name: string) => `${path} uses {{${name}}}: names that start with $ are reserved`;
export const exportDirOnlyInFill = (path: string) => `${path} uses {{$exportDir}}, which is allowed only in the value of a desktop fill step`;
export const browserStepOnDesktop = (path: string, verb: string) => `${path}: "${verb}" is a browser step, not allowed in a desktop step set`;
export const browserLocatorOnDesktop = (path: string, kind: string) => `${path} uses the browser locator "${kind}": desktop step sets find elements with { uia }`;
export const desktopLocatorInBrowser = (path: string) => `${path} uses { uia }, which is allowed only in a desktop step set (surface "desktop")`;
export const DESKTOP_UNSIGNED_WRITES =
  'Unsigned desktop steps cannot run a write step (write: true). Sign them, or turn on Options → Allow Unsigned Writes.';
export const RUNNER_URL_NOT_SECURE = 'The desktop runner URL must start with wss://: plain ws:// is refused.';
export const RUNNER_URL_HAS_CREDENTIALS = 'The desktop runner URL must not carry a token or a user name: put the token in the Token field.';
export const RUNNER_FINGERPRINT_INVALID =
  'The certificate fingerprint must be the SHA-256 fingerprint rpa connection prints: 64 hexadecimal digits, colons optional.';
export const runnerUnreachable = (where: string, why: string) => `Could not connect to the desktop runner at ${where} (${why}). Is it running, and is the port open?`;
/**
 * Nothing answered the TCP connection itself: what to check, in order. `privateHost` is the line's host when it is a
 * private address (the installer's address on the route to n8n, which n8n outside that network cannot reach).
 */
export const runnerNoTcpAnswer = (where: string, seconds: number, privateHost?: string) =>
  `Could not connect to the desktop runner at ${where} (no answer within ${seconds} s). Check, in this order: `
  + '1. The address in the Connection Line is one n8n can reach. '
  + (privateHost
    ? `${privateHost} is a private address: if n8n is outside the Windows machine's network, print the line there in an administrator PowerShell with & "C:\\Program Files\\RPA Runner\\rpa.cmd" connection -ShowTokens -Address followed by the name or address n8n can reach, and paste it again. `
    : '')
  + '2. The port is open to n8n\'s address (Install-Rpa.ps1 -AllowFrom, and any firewall on the way). '
  + '3. The Windows machine is on and the runner runs there (rpa status).';
export const runnerFingerprintMismatch = (where: string, presented: string) =>
  `The desktop runner at ${where} presented a certificate with fingerprint ${presented}, which is not the fingerprint in the RPA Desktop Runner credential. Nothing was sent.`;
export const runnerTokenRefused = (where: string) => `The desktop runner at ${where} refused the token. Check the Token in the RPA Desktop Runner credential.`;
export const RUNNER_DISCONNECTED = 'the desktop runner closed the connection';
export const RUNNER_BUSY = 'the desktop runner is busy with another run';
/**
 * hello named another protocol than this node's (`shown`: the runner's value, cleaned). A higher one: the Windows package
 * is newer than the node. Anything else: older.
 */
export const runnerOtherProtocol = (shown: string, needed: number, newer: boolean) => newer
  ? `the desktop runner speaks protocol ${shown}, newer than this node's ${needed}: upgrade the RPA node (n8n-nodes-rpa) in n8n to the version of the Windows package on that machine`
  : `the desktop runner speaks protocol ${shown}; this node needs ${needed}: upgrade the Windows package on that machine to this node's version`;
/** hello named a runner version older than the oldest this node runs on (`shown`: the runner's value, cleaned), or none. */
export const runnerTooOld = (shown: string | undefined, oldest: string) =>
  `the desktop runner on that machine reports ${shown === undefined ? 'no version' : `version ${shown}`}; this node needs the Windows package ${oldest} or later: upgrade the Windows package on that machine to this node's version`;
/** clipboard.read answered "method not found": the runner predates clipboard reads. */
export const RUNNER_TOO_OLD_FOR_CLIPBOARD = 'the desktop runner is older than clipboard reads (clipboard.read): update the runner to read the clipboard';
/** The words of runnerTooOldFor through RPA Control that the node's guidance looks for (guidance.ts keeps a copy). */
export const CONTROL_MACHINE_GAVE = 'the machine RPA Control gave this run';
/**
 * The steps use something the runner on that machine does not do (needsRunner03: a readTable step, a row target): the
 * run is refused before run.begin, so no step runs. `kind` names it, `needed` is the first Windows package that does it.
 * `machine`: through RPA Control, the machine it made ready (named as RPA Control's other messages name it); directly,
 * undefined (the runner's machine is the one in the RPA Desktop Runner credential).
 */
export const runnerTooOldFor = (kind: string, needed: string, machine?: string) => machine === undefined
  ? `these steps hold ${kind}, which needs the Windows package ${needed} or later on the runner's machine: upgrade the Windows package on that machine to this node's version`
  : `these steps hold ${kind}, which needs the Windows package ${needed} or later on machine "${machine}" (${CONTROL_MACHINE_GAVE}): upgrade the Windows package on machine "${machine}" to this node's version, or choose another machine or pool`;
/** app.launch answered not_found: the allowed app is not installed where the runner's policy says. */
export const runnerAppMissing = (exe: string) =>
  `the desktop runner could not start ${exe}: it is not installed at the path the runner's policy names (allowedApps[].path). Install it there or correct the policy`;
/** app.launch refused because the app is not in the runner's allowedApps (the runner's own text, exactly, is what task.ts recognises). */
export const runnerAppNotAllowed = (exe: string) =>
  `the desktop runner is not allowed to start ${exe}. On the Windows machine, allow it: in the RPA Recorder choose "Allow this app…" after saving a recording of it, or as an administrator run: & "C:\\Program Files\\RPA Runner\\rpa.cmd" policy apply followed by the path of the recording's .policy-change.json file`;
export const desktopNotInteractive = (locked: boolean) =>
  locked ? 'the desktop runner\'s Windows session is locked: unlock it or sign the runner user in again' : 'the desktop runner is not in an interactive Windows session';
/** A desktop step the runner refused: the step (numbered from 1, as the review page numbers it), then the runner's own words. */
export const desktopStepFailure = (number: number, intent: string, runnerSays: string): string => `Step ${number} (${intent}): ${runnerSays}`;

/** The credential test's success message, with the Windows session's state as the runner reports it. */
export const runnerConnected = (session: { interactive?: boolean; locked?: boolean }) =>
  `Connected to the desktop runner (${session?.locked ? 'its Windows session is locked: a run fails until it is unlocked' : session?.interactive ? 'its Windows session is ready for a run' : 'it has no Windows session to work in yet'})`;

/** The site kept its code page after the code made from the TOTP Secret (`detected:mfa_totp: …`, auth_blocked; the node opens the login breaker). */
export const TOTP_CODE_REFUSED =
  "the site refused the code made from the Site Login's TOTP Secret: check that it is this account's key, and that the n8n host's clock is right";
/** A TOTP Secret with a character outside base32, or a length no key has (checked before the browser opens; never quoted). */
export const TOTP_SECRET_NOT_BASE32 =
  "the Site Login's TOTP Secret is not an authenticator key: it may hold only the letters A to Z and the digits 2 to 7 (spaces are ignored), and none may be missing or extra";
/** A TOTP Secret shorter than any authenticator key (checked before the browser opens; never quoted). */
export const TOTP_SECRET_TOO_SHORT = "the Site Login's TOTP Secret is too short for an authenticator key (16 characters or more): check that it was copied whole";
