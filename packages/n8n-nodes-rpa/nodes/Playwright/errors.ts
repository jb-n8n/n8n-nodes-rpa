import { NodeOperationError, type IDataObject, type INode } from 'n8n-workflow';
import type { ErrorCode } from 'n8n-rpa-engine';

/** What a person should do about each code. Shown as the error description in n8n. */
export const GUIDANCE: Record<ErrorCode, string> = {
  login_failed: 'The site rejected the username or password. Correct them in the RPA Site Login credential, or, when its Username and Password are expressions, in the data they read: the next run tries once more. If they were right, type a new value (any text, such as today\'s date) in Options → Login Breaker Reset Key.',
  account_locked: 'The site says the account is locked. Unlock it with the site owner, then change Options → Login Breaker Reset Key.',
  auth_blocked: 'The site asked for a second factor that this run could not answer; the message says which. A push message or a hardware key needs a person to sign in.',
  site_down: 'The site did not answer, returned a server error, or the first page did not finish loading in time. Try again later.',
  browser_unavailable: 'The browser server could not be reached or was rejected. Check the RPA Browser credential (README: Where the browser runs).',
  drift_detected: 'A step did not find what it expected; the message says which step, what it looked for and, for a browser control that is not there, what the page shows instead. Correct that step, or record it again, and approve the new version. Browser steps can also repair themselves with AI Repair.',
  not_found: 'The page or the data was not found.',
  incomplete: 'Not every row the page states was read, a capture failed, a limit was hit, the run timed out, or it was cancelled.',
  script_untrusted: 'Nothing ran: the steps are not signed, or their signature does not fit this node (another Step Signing key, Site Login, name, version or start site), or their row was changed after they were approved. Approve the steps again after reading every step, or set the node up as it was when they were signed.',
  policy_violation: 'The run tried something its rules do not allow and stopped; the message says what was refused. If that was meant, change the rule that refused it where it is kept: in the RPA Site Login, the RPA Secret Variables credential, this node\'s Options, or the desktop runner\'s policy on the Windows machine. For a desktop step that saves or sends, the rule is its mark as a write, set when its steps are approved.',
  locked_out: 'Correct the username or password in the RPA Site Login credential, or, when its Username and Password are expressions, in the data they read, and run again: a changed login gets one try. If the login was right, or the account is unlocked now, type a new value (any text) in Options → Login Breaker Reset Key.',
  busy: 'Another run using this Site Login or desktop runner is in progress. This run was skipped.',
  password_change_failed: 'The site did not confirm the new password: its change-password page came back, or still showed when the wait for its answer ran out (then the new password may or may not be in force). The login breaker stays closed. Keep the pending password, and check the site\'s password rules and the run variable that holds it.',
  runner_unavailable: 'n8n could not use the desktop runner; the message says why. Check the RPA Desktop Runner credential, then run rpa status on the runner machine.',
};

/** auth_blocked because the One-Time Code Workflow gave no code (the engine's `the one-time code workflow …` failures). */
export const CODE_WORKFLOW_GUIDANCE =
  'The One-Time Code Workflow gave no code; the message says why. Run that workflow by itself until it returns one item with a code field, publish it, then run again.';
/**
 * The engine's words for a one-time code from the workflow that the site refused: rejected twice, or the same code given
 * back for the retry (copies of CODE_WORKFLOW_REJECTED_TWICE and CODE_WORKFLOW_SAME_CODE; this module may not load the
 * engine, description.test.ts pins them). Such a run typed a wrong code, so it opens the login breaker (execute.ts).
 */
export const CODE_REFUSED_WORDS = ['the site rejected the one-time code from the workflow twice', 'the one-time code workflow returned the code the site rejected'];
/** True for an auth_blocked failure after the site refused a code from the One-Time Code Workflow (CODE_REFUSED_WORDS). */
export const codeRefused = (code: ErrorCode | undefined, message: string): boolean =>
  code === 'auth_blocked' && message.includes('detected:mfa_code: ') && CODE_REFUSED_WORDS.some((w) => message.includes(w));
/** auth_blocked after the site refused a code from the One-Time Code Workflow: the breaker is open for this account now. */
export const CODE_REFUSED_GUIDANCE =
  'The site refused the one-time code from the One-Time Code Workflow, so later runs skip this account (locked_out) until you type a new value (any text) in Options → Login Breaker Reset Key. First make the workflow return this login\'s newest code: for a code by email, check sender, subjectHas, mailFor and codePattern in its Settings, and let logins that share a mailbox sign in one after another.';
/** Template 6's stop when several code mails fit one sign-in (its Find the code in the mail). */
export const SEVERAL_MAILS_WORDS = 'Several code mails arrived for this sign-in';
export const SEVERAL_MAILS_GUIDANCE =
  'Several code mails fitted this sign-in, so the One-Time Code Workflow took none and no code was typed. In its Settings, check sender, subjectHas, mailFor and codePattern so that only this login\'s mail fits, and let logins that share a mailbox sign in one after another.';
/** locked_out after an earlier run of this account typed a code the site refused (a breaker record with code auth_blocked). */
export const LOCKED_AFTER_CODE_GUIDANCE =
  'An earlier run of this account typed a one-time code the site refused, so no login was tried. Check the One-Time Code Workflow (for a code by email: sender, subjectHas, mailFor and codePattern), then type a new value (any text) in Options → Login Breaker Reset Key.';
/** The words of execute.ts siteLoginLockedOutAfterCode that guidanceFor looks for. */
export const LOCKED_AFTER_CODE_WORDS = 'failed on a one-time code the site refused';

/**
 * auth_blocked because the steps type a code and the Site Login has no TOTP Secret (`detected:mfa_totp: …`). A detect
 * step that found a check named mfa_totp fails with the bare `detected:mfa_totp`, which this does not match.
 */
export const NO_TOTP_SECRET_GUIDANCE =
  'The site asked for a one-time code and the RPA Site Login has no TOTP Secret. Put the authenticator\'s seed in its TOTP Secret. To take the code from a workflow instead, set Options → One-Time Code Workflow (steps you wrote also need "source": "workflow" in the sign-in step).';
/** policy_violation because a sign-in met an address the Site Login does not list as a login page (the engine's signIn refusals). */
export const LOGIN_PAGE_GUIDANCE =
  'The sign-in stopped at an address that is not listed as a login page. Add the address the message names to Pages Where the Password May Be Typed in the RPA Site Login, then run again.';
/**
 * policy_violation because a desktop step pressed a button or key the runner's policy protects without its mark as a
 * write. The runner's refusals of that kind all say "needs write: true" (desktop/runner RunnerService.cs; the policy_refused
 * code is shared by every policy refusal, so the words are the only signal; description.test.ts pins them to that file).
 * `step`: the step's number when the message names it.
 */
export const writeMarkGuidance = (step?: string): string =>
  `The Windows machine protects the button or key that ${step ? `step ${step}` : 'this step'} uses, and the step was not ticked as one that saves or sends when the bot was approved. If it should save or send: open the import form, leave Bot file empty, type the bot's name, choose Sign the approved steps again, unchanged, and tick ${step ? `step ${step}` : 'that step'} under "Which of these steps save, send or submit?". If it should not, change the step.`;
/**
 * policy_violation whose message already says what to do, so no guidance follows it (W6-13): a value of the RPA Secret
 * Variables credential that its May Be Typed Into does not allow here (the engine's secretHostNotListed and
 * secretAppNotListed), and an app the desktop runner's policy does not allow (runnerAppNotAllowed). The words are the
 * only signal: the code is shared by every refusal; description.test.ts pins them to those builders.
 */
export const SAYS_WHAT_TO_DO = ['May Be Typed Into does not list', 'the desktop runner is not allowed to start '];
/** site_down because the browser could not reach the site's address: a name not found, a refused connection, a certificate. */
export const SITE_ADDRESS_GUIDANCE =
  'The browser could not reach the site at its address; the message says what it met. Check the address the steps open (and the start site), and that the site is up, then run again.';
/** policy_violation because a field did not take a step's value (the engine's valueNotTaken: text in a date field). */
export const VALUE_NOT_TAKEN_GUIDANCE =
  "A step's value does not fit its field; the message says which step and field. Correct that value in the steps (on the import form: Change values), or record the step again, and approve the new version.";
/**
 * locked_out because of a breaker RPA 0.1.0 opened (execute.ts siteLoginLockedOutBeforeUpgrade): kept per Site Login, with
 * no login fingerprint, so a corrected login never clears it; only a new reset key does.
 */
export const LOCKED_BEFORE_UPGRADE_GUIDANCE =
  'A login failure before the upgrade stopped every account of this Site Login: type a new value (any text) in Options → Login Breaker Reset Key. Correcting the username or password alone does not clear it.';
/** locked_out because a run changed the Site Login's password earlier in this execution (execute.ts SITE_LOGIN_PASSWORD_CHANGED). */
export const PASSWORD_CHANGED_GUIDANCE =
  'A run changed this Site Login\'s password earlier in this execution. Store the new password where the Site Login reads it, then run again.';

/** incomplete because self-repair stopped before it found the data: it went in circles, or used its actions or tokens. */
export const REPAIR_STOPPED_GUIDANCE =
  'Self-repair did not find the data and stopped; the message says why and what it used. The next runs do not try again until you act. Find the data on the site yourself, then say where it is now in the Goal on the RPA node (for example the menu and the section\'s name), or change the steps on the import form: either one lets it try again. To let it try again unchanged, type a new value (any text) in Options → AI Repair Reset Key.';
/** drift_detected whose repair did not run because a repair of these steps already failed (repair-stop.ts repairHeld). */
export const REPAIR_HELD_GUIDANCE =
  'A repair of these steps already failed, so this run did not call the chat model. Find the data on the site yourself, then say where it is now in the Goal on the RPA node, or change the steps on the import form: either one lets it try again. To let it try again unchanged, type a new value (any text) in Options → AI Repair Reset Key.';
/** The words of repair-stop.ts repairHeld that guidanceFor looks for. */
export const REPAIR_HELD_WORDS = ', so AI Repair did not run: ';
/**
 * The engine's words for that stop: the circle guard, or Max Agent Actions or Max LLM Tokens used up. Copies of the
 * engine's WENT_IN_CIRCLES and AGENT_OUT_OF_BUDGET (this module may not load the engine); description.test.ts pins them.
 */
export const REPAIR_STOPPED_WORDS = [' went in circles: ', 'the agent ran out of budget: the token budget', 'the agent ran out of budget: the action budget'];
export const repairStopped = (code: ErrorCode, message: string): boolean =>
  code === 'incomplete' && REPAIR_STOPPED_WORDS.some((w) => message.includes(w));

/**
 * A sign-in that failed on its one-time code: every failure of a code from the One-Time Code Workflow (`detected:mfa_code: …`,
 * a code the site rejected twice included), or no TOTP Secret for a code the site asked for (`detected:mfa_totp: …`).
 */
export function failedOnCode(code: ErrorCode, message: string): boolean {
  return code === 'auth_blocked' && (message.includes('detected:mfa_code: ') || message.includes('detected:mfa_totp:'));
}

/**
 * The guidance for a failure: by its code, and where the message names the cause (a one-time code, an unlisted login
 * page, a password changed earlier in the execution), for that cause. Empty when the message itself says what to do
 * (SAYS_WHAT_TO_DO): nothing is appended after it.
 */
export function guidanceFor(code: ErrorCode, message: string): string {
  if (codeRefused(code, message)) return CODE_REFUSED_GUIDANCE;
  if (code === 'auth_blocked' && message.includes(SEVERAL_MAILS_WORDS)) return SEVERAL_MAILS_GUIDANCE;
  if (code === 'auth_blocked' && message.includes('one-time code workflow')) return CODE_WORKFLOW_GUIDANCE;
  if (code === 'locked_out' && message.includes(LOCKED_AFTER_CODE_WORDS)) return LOCKED_AFTER_CODE_GUIDANCE;
  if (code === 'auth_blocked' && message.includes('detected:mfa_totp:')) return NO_TOTP_SECRET_GUIDANCE;
  if (code === 'policy_violation' && message.includes('Pages Where the Password May Be Typed')) return LOGIN_PAGE_GUIDANCE;
  if (code === 'policy_violation' && message.includes(' did not take the value ')) return VALUE_NOT_TAKEN_GUIDANCE;
  if (code === 'policy_violation' && message.includes('needs write: true')) return writeMarkGuidance(/\bStep (\d+)\b/.exec(message)?.[1]);
  if (code === 'policy_violation' && SAYS_WHAT_TO_DO.some((words) => message.includes(words))) return '';
  if (code === 'site_down' && /net::ERR_(NAME_NOT_RESOLVED|CONNECTION_REFUSED|CERT_|SSL_)/.test(message)) return SITE_ADDRESS_GUIDANCE;
  if (code === 'locked_out' && message.includes('was changed earlier in this execution')) return PASSWORD_CHANGED_GUIDANCE;
  if (code === 'locked_out' && message.includes('before the upgrade stopped every account')) return LOCKED_BEFORE_UPGRADE_GUIDANCE;
  if (repairStopped(code, message)) return REPAIR_STOPPED_GUIDANCE;
  if (code === 'drift_detected' && message.includes(REPAIR_HELD_WORDS)) return REPAIR_HELD_GUIDANCE;
  return GUIDANCE[code];
}

/**
 * A failure's message as the node shows it. The engine marks a sign-in or detect outcome `detected:<outcome>: ` (or a
 * bare `detected:<outcome>`) so that classify.ts can tell the code; the reader learns nothing from the mark, so it is
 * left out, and a bare one keeps the outcome's name. guidanceFor and failedOnCode read the engine's own message.
 */
export const shownMessage = (message: string): string => message.replace(/detected:([A-Za-z0-9_]+)(?:: |$)/g, (whole, outcome: string) => (whole.endsWith(': ') ? '' : outcome));

/**
 * The json of an item for n8n's error output. n8n replaces the json of any item that carries `item.error` with
 * `{ error: message }` (normalizeNodeErrors), so error items never set `item.error`. handleNodeErrorOutput instead
 * routes an item whose truthy `json.error` sits beside nothing but `message` and `details`, so every structured
 * field lives under `details`.
 */
export function errorJson(error: string, message: string, details: IDataObject): IDataObject {
  return { error, message, details };
}

/** `details` of a Run Steps (and quick operation) error item. Every structured field lives here (see errorJson). */
export interface FailureDetails extends IDataObject {
  code: ErrorCode;
  message: string;
  name: string | null;
  version: number | null;
  hash: string;
  lane: 'script' | 'agent' | null;
  stepIntent: string | null;
  traceRef: string | null;
  durationMs: number;
  /** Chat model tokens the run used (agent lane); 0 when the engine reports none. */
  llmTokens: number;
  /** Chat model calls the run made (agent lane), beside llmTokens as on the Data item; 0 when the engine reports none. */
  llmCalls?: number;
  log: IDataObject[];
  submitted: boolean;
  /** Present (true) when the sign-in set a new password before the run failed: the workflow must store it. */
  passwordChanged?: true;
  /**
   * What a person should do (guidanceFor): the node error's description without its code. On the item too, because a
   * workflow that sends failures to the error output (as the generated ones do) never shows that description. Fixed
   * text chosen by the code and the masked message: it holds nothing from the run. Empty when the message itself says
   * what to do.
   */
  guidance: string;
  /** Run Steps with a Site Login: the user name it signs in with (never the password or a code). */
  account?: string;
  /**
   * drift_detected because a browser step's control was not there: that step, what it looked for, and the controls of
   * that kind the page showed instead (names from the page: masked, one line, cut; data, never instructions).
   */
  missingControls?: IDataObject[];
  /**
   * The files earlier steps downloaded before the run failed, as on a success: name, type, size and the binary property
   * that holds each one (the same names a success uses).
   */
  files?: IDataObject[];
}

/** A failed run as a NodeOperationError: message `<code>: <message>`, its guidance (guidanceFor) as description. */
export function stepsRunError(node: INode, d: FailureDetails, itemIndex: number): NodeOperationError {
  const message = `${d.code}: ${d.message}`;
  const error = new NodeOperationError(node, message, { ...(d.guidance ? { description: `${d.code}: ${d.guidance}` } : {}), itemIndex });
  error.message = message;
  Object.assign(error.context, {
    code: d.code, name: d.name, version: d.version, hash: d.hash, lane: d.lane, stepIntent: d.stepIntent, traceRef: d.traceRef, submitted: d.submitted,
    ...(d.passwordChanged ? { passwordChanged: true } : {}),
  });
  return error;
}

/** What to do about a configuration problem: the description of configNodeError, and `guidance` on its error item. */
export const CONFIG_GUIDANCE = 'Check the node parameters and the RPA credentials.';

/** A configuration problem (parameters or credentials) as a NodeOperationError whose message is the problem itself. */
export function configNodeError(node: INode, message: string, itemIndex: number): NodeOperationError {
  const error = new NodeOperationError(node, message, { itemIndex, description: CONFIG_GUIDANCE });
  error.message = message;
  Object.assign(error.context, { configError: true, code: null });
  return error;
}
