// The setup run's last phases: the closing lines (closingLines), in the order a person acts, the form's address last;
// then with --profile enterprise the instance policy and every step outside n8n's API (profile.mts).
import { closingControl, QUEUE_SETUP } from './control.mjs';
import { entryLine } from './entry.mjs';
import { detail, reveal, say } from './io.mjs';
import { clean } from './n8n-api.mjs';
import { waitForTakeUp } from './n8n-cli.mjs';
import type { KeyPair } from './keypair.mjs';
import { CONTROL, FORM, type Inputs, RUNNER, VERIFY } from './options.mjs';
import { keyAdvice, record, type Ref } from './ownership.mjs';
import { approvingFingerprint } from './check-layout.mjs';
import { leftForYou, noKeyStep, placePolicy, profilePolicy } from './profile.mjs';
import type { BotCreds } from './run-bot-credentials.mjs';
import type { Creds } from './run-credentials.mjs';
import type { Entry } from './run-entry.mjs';
import type { Decided, Written } from './run-form.mjs';
import type { Finds } from './run-found.mjs';
import type { RunContext } from './run-project.mjs';
import type { Published } from './run-publish.mjs';
import { nameAndId, nodeOf } from './run-shared.mjs';
import { closingRunner, type RunnerTest } from './runner.mjs';
import { codeWorkflowOn, FORM_AUTH, formAuthentication, handOverPoolOn, NODE } from './template.mjs';

/** What the closing lines read: what the run made, picked and tested, and the form's address. */
interface Closing {
  workflow: Record<string, any>;
  formUrl?: string;
  shownUrl?: string;
  shownName: string;
  formSays: string;
  siteForm: boolean;
  siteRef?: Ref;
  /** The form's password when this run set it (shown once), else undefined. */
  formPassword?: string;
  /** The key pair when this run made it (in a new RPA Step Signing, or in place of its key), else undefined. */
  madeKey?: KeyPair;
  /** The RPA Step Verification the form hands over, when the project has one or this run made it. */
  verifyRef?: Ref;
  /** This run made a key pair and kept an RPA Step Verification that may not hold its public key yet. */
  addPublicKey: boolean;
  /** --code-workflow: the One-Time Code Workflow it names, when Import steps has it now. */
  codeOn?: Ref;
  /** The RPA Step Signing credential the form signs with, named in the closing lines. */
  signingRef: Ref;
  /** The form's Basic Auth login when this command did not make it (one a person picked on the form is kept). */
  keptLogin?: Ref;
  showKey: boolean;
  runnerRef?: Ref;
  runnerTest?: RunnerTest;
  runners: any[];
  /** The project's own RPA Control credentials (id and name, as n8n lists them: never a value of one). */
  controls: any[];
  browserRef?: Ref;
  /** A second Windows machine got a credential of its own in this run. */
  newMachine?: boolean;
  /** The approver this run put on the allowlist (a form it made), else undefined. */
  approver?: string;
  /** The agent entry, "RPA: Coding agent access", when this run made or kept it. */
  entry?: { id: string; name: string };
  /** --control: the RPA Control credential and its test. */
  control?: { ref: Ref; test: RunnerTest };
  /** --queue: the RPA Queue credential and its test. */
  queue?: { ref: Ref; test: RunnerTest };
}

/**
 * What the workflow the form hands over does with a desktop bot, said for RPA Control. When Import steps passes RPA
 * Control on: Through RPA Control with that credential, on its pool or with Pool Name left to fill in (a pool is never
 * guessed: --control-pool names it), and never on the RPA Desktop Runner the form may pass on too. When it passes none on
 * but the project has RPA Control and no RPA Desktop Runner: that its desktop bots have no machine, and how to pass it on.
 * Only ids and names, as n8n lists them: never a value of a credential.
 */
function controlLines(form: any, runner: any, controls: any[], runners: any[], withControl: boolean): string[] {
  const handed = form?.nodes?.find((n: any) => n?.name === NODE.importSteps)?.credentials?.[CONTROL.type];
  if (handed?.id === undefined || handed?.id === null) {
    // With --control the run passed it on when the slot was empty, or said to pick it (the slot holds another one).
    if (withControl || runners.length || !controls.length) return [];
    const pick = `"${NODE.importSteps}" in n8n as RPA Control (only passed on to the workflow file) and type its pool in Options → Pool Name for the Workflow File`;
    return controls.length === 1
      ? [`Your project has the RPA Control credential ${nameAndId(controls[0])}, but the form does not pass it on, so the desktop bots of the workflow it gives you have no machine to run on. To pass it on, pick it on ${pick}, or run this again with --control, --control-key-file and --control-pool "<the pool your client key was made for>".`]
      : [`Your project has ${controls.length} RPA Control credentials, ${listed(controls.map(nameAndId))}, and the form passes none on, so the desktop bots of the workflow it gives you have no machine to run on. To pass one on, pick it on ${pick}.`];
  }
  const pool = handOverPoolOn(form);
  const notRunner = runner?.id !== undefined && runner?.id !== null ? `, not on the RPA Desktop Runner ${nameAndId(runner)}` : '';
  return pool
    ? [`The workflow the form gives you runs desktop bots Through RPA Control with ${nameAndId(handed)}${notRunner}, on a free machine of the pool "${clean(pool)}".`]
    : [`The workflow the form gives you runs desktop bots Through RPA Control with ${nameAndId(handed)}${notRunner}, with Pool Name left to fill in: the form has no pool. To set it, type it in Options → Pool Name for the Workflow File on "${NODE.importSteps}" in n8n, or run this again with --control-pool "<the pool your client key was made for>" beside --control and --control-key-file.`];
}

/** Names for one sentence: "a", "a and b", "a, b and c". */
const listed = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** The one line that says what the run made and changed, by name. */
function madeLine(): string {
  const { made, changed } = record;
  if (!made.length && !changed.length) return 'Nothing new was made: your project has the form and its credentials.';
  return [made.length ? `Made ${listed(made)}.` : '', changed.length ? `Changed ${changed.join('; ')}.` : ''].filter(Boolean).join(' ');
}

/**
 * The addresses a form's Sign steps lists in its Approver Allowlist, as one line, or undefined when it lists none or the
 * field is an expression.
 */
function allowlistOf(workflow: Record<string, any>): string | undefined {
  const value = nodeOf(workflow, NODE.signSteps)?.parameters?.approverAllowlist;
  if (typeof value !== 'string' || value.startsWith('=')) return undefined;
  const listed = value.split(',').map((a) => a.trim()).filter((a) => a !== '');
  return listed.length ? clean(listed.join(', ')) : undefined;
}

/**
 * The closing lines of a run that set the form up (exit 0), in the order a person acts: what was made (one line), that
 * the form is ready and how it signs people in, who approves, the signing key, the Windows machine, the API key, what to
 * do next, and last the form's address alone. Every line that warns is said here or above whatever --verbose says. They
 * only read what the run did, and print.
 */
function closingLines(inputs: Inputs, closing: Closing) {
  const { options } = inputs;
  const { workflow, formUrl, shownUrl, shownName, formSays, siteForm, siteRef, formPassword, madeKey, verifyRef, addPublicKey, signingRef, keptLogin, showKey, runnerRef, runnerTest, runners, controls, browserRef, newMachine, approver, codeOn, entry, control, queue } = closing;
  // How the form signs people in, as the form has it.
  const basic = formAuthentication(workflow) === FORM_AUTH.basic;
  say(madeLine());
  say();
  say(`${formSays}.`);
  if (siteForm && siteRef) say(`  Site Login: "${clean(siteRef.name)}". Use this form for the bots that sign in with it. Your other import form is not changed.`);
  if (basic && keptLogin) {
    say(`  Sign-in:    Basic Auth, with the user name and password in ${nameAndId(keptLogin)}, as before. n8n does not show the password again.`);
  } else if (basic) {
    say(`  User name:  ${FORM.user}`);
    if (formPassword) reveal('  Password:   ', formPassword, '   (shown once: keep it in your password manager)');
    else say('  Password:   made earlier, n8n does not show it again. To set a new one, run this again with --new-form-password.');
  } else {
    say('  Sign-in:    your n8n login. The first time, n8n asks whether the form may use it: choose Allow access.');
  }
  if (basic) {
    if (approver) say(`  Approver:   ${approver}, recorded as the approver of each bot.`);
  } else {
    // A form this run kept: who approves is on its Sign steps. No line when it lists nobody (or is an expression).
    const approvers = approver ?? allowlistOf(workflow);
    if (approvers) say(`  Approvers:  ${approvers}. Only the n8n users on "${NODE.signSteps}" → Approver Allowlist may approve: add others there in n8n.`);
  }
  const privateOn = nodeOf(workflow, NODE.importSteps)?.parameters?.options?.allowPrivateNetwork === true;
  // Said whenever the form has it on, whichever way in and whether this run set it or found it set.
  if (privateOn) say('  Private network: on. Imports may open sites on this computer or your own network, and the workflow the form hands over has it on too.');
  if (codeOn) say(`  One-time codes: from the workflow "${clean(codeOn.name)}" (id ${clean(codeOn.id)}), for imports and in the workflow the form hands over.`);
  // A key pair made now: its private key stays in RPA Step Signing and is never printed; the public key checks approvals.
  // One line in the usual case, so the closing stays short.
  if (madeKey) {
    const publicIn = verifyRef && !addPublicKey ? ` Its public key is in ${nameAndId(verifyRef)}, which the workflows the form hands over check approvals with (Run steps never holds RPA Step Signing).` : '';
    const trust = ` If your instance policy lists trusted keys (signing.trustedKeys), add this one: npx n8n-nodes-rpa keys trust ${madeKey.fingerprint} --policy-file <the policy file>`;
    say(`  Signing key: a key pair made by this run, Key ID ${madeKey.keyId}, fingerprint ${madeKey.fingerprint}. Its private key is in ${nameAndId(signingRef)}, on "${NODE.signSteps}" only; n8n never shows it.${publicIn}${trust}`);
    if (addPublicKey && verifyRef) say(`  Public key: add it to ${nameAndId(verifyRef)} → Public Keys in n8n (Key ID ${madeKey.keyId}, Use This Instance), as this run never changes the public keys there. Until you do, Run steps refuse what this key signs:`);
    else if (showKey) say('  Public key:');
    if (showKey || addPublicKey) for (const line of madeKey.publicKey.trim().split('\n')) say(`    ${line}`);
  } else {
    // Made earlier: bots may be approved with it by now.
    say(`  Signing key: in ${nameAndId(signingRef)}, made earlier and kept in n8n, which does not show it again. A new key stops every bot signed with this one until it is approved again, unless RPA Step Verification still holds its public key. To rotate a key pair, use npx n8n-nodes-rpa keys rotate. --replace-signing-key is only for a lost key, or a shared key of release 0.2, which no longer signs.`);
    if (!verifyRef) say(`  No RPA Step Verification: this run makes one only beside a key pair it makes, as n8n never gives a key back. In n8n, make an "${VERIFY.name}" credential with your signing key's public key (npx n8n-nodes-rpa keys rotate makes a key pair), then pick it on "${NODE.importSteps}" so the workflows the form hands over check approvals without the signing key.`);
  }
  // What the workflow the form hands over carries for a desktop bot: the runner on Import steps, by id and name.
  const handed = workflow.nodes?.find((n: any) => n.name === NODE.importSteps)?.credentials?.[RUNNER.type];
  const handsOther = handed?.id !== undefined && handed?.id !== null && runnerRef !== undefined && String(handed.id) !== runnerRef.id;
  // RPA Control on Import steps: the workflow runs desktop bots Through RPA Control, whatever runner the form passes on
  // (said below, after RPA Control's own lines: controlLines), so no line here sends the reader to a runner.
  const controlOnImport = workflow.nodes?.find((n: any) => n.name === NODE.importSteps)?.credentials?.[CONTROL.type]?.id;
  const handsControl = controlOnImport !== undefined && controlOnImport !== null;
  if (newMachine && runnerRef) {
    say(`${nameAndId(runnerRef)} is the new Windows machine's: pick it on the RPA node of each bot that runs there. The bots of your other machine stay on it.`);
  } else if (handsControl) {
    // controlLines below.
  } else if (handsOther && runnerRef) {
    say(`The workflow the form gives you uses the RPA Desktop Runner ${nameAndId(handed)}, not ${nameAndId(runnerRef)}, which this run ${runnerTest && runnerTest.result !== 'untested' ? 'tested' : 'picked'}: to hand that one over, pick it on "${NODE.importSteps}" in n8n.`);
  } else if (handed?.id !== undefined && handed?.id !== null) {
    detail(`The workflow the form gives you already uses the RPA Desktop Runner ${nameAndId(handed)}.`);
  } else if (runnerRef) {
    say(`The workflow the form gives you does not use "${clean(runnerRef.name, runnerRef.id)}" yet: pick it on "${NODE.importSteps}" in n8n.`);
  } else if (runners.length > 1 && !runnerRef) {
    // Several, none named: the slot stays empty, never a guess, and no question.
    say(`Your project has ${runners.length} RPA Desktop Runners, so none is set on "${NODE.importSteps}": run this again with --desktop-runner "<its name>" to set one.`);
  } else if (!runners.length && !controls.length && !browserRef && !options.sampleSite && options.browserUrl === undefined && !inputs.control) {
    // Not said on a browser setup (a browser bot's workflow has no runner slot), nor with --control or an RPA Control
    // credential in the project (the machines connect to RPA Control: controlLines).
    say('No Windows machine is connected. To connect one, run this again with --windows.');
  }
  // Whether the Windows machine is connected: the form is ready either way, and the exit code stays 0.
  if (runnerTest && runnerRef) {
    for (const line of closingRunner(runnerTest, runnerRef, handsOther && !newMachine)) say(line);
  }
  if (control) for (const line of closingControl(control.test, control.ref)) say(line);
  if (queue) for (const line of closingControl(queue.test, queue.ref, QUEUE_SETUP)) say(line);
  for (const line of controlLines(workflow, handed, controls, runners, Boolean(inputs.control))) say(line);
  if (entry) say(entryLine(entry));
  if (!inputs.cli) say(keyAdvice(inputs.keyExpires));
  // Last, where a reader looks: what to do, then the address alone.
  const where = formUrl && !inputs.formBase ? ' (with the host and port you open n8n with, if they differ)' : '';
  say(`Next: open the address below${where}${basic ? ` and sign in with the user name and password ${keptLogin ? 'of that credential' : 'above'}` : ''}. Upload a bot file (an RPA recording, a UiPath project, a Chrome Recorder export, Playwright code or a step document), name the steps and submit. Then review the steps and approve them.`);
  say(`  Address:    ${shownUrl ?? `open "${shownName}" in n8n, then the node "${NODE.form}", for its production URL`}`);
}

/** The closing lines, once the running n8n serves what this run published. */
export async function reportRun(ctx: RunContext, finds: Finds, decided: Decided, creds: Creds, botCreds: BotCreds, written: Written, published: Published, entry: Entry) {
  const { inputs, siteForm, code } = ctx;
  const { runners, controls } = finds;
  const { approver } = decided;
  const { formPassword, madeKey, formRef, signing, verifyRef, addPublicKey } = creds;
  const { runnerRef, newMachine, browserRef, control, queue, siteRef } = botCreds;
  const { reused } = written;
  const { workflow, showKey, formUrl, shownUrl, shownName, formSays, runnerTest } = published;
  const keptLogin = formRef && formRef.name !== FORM.name ? formRef : undefined;
  const codeOn = code && codeWorkflowOn(workflow) === code.ref.id ? code.ref : undefined;
  // Through n8n's command line, the running n8n serves what this run published (the form, the agent entry, RPA:
  // Approved steps) only once it takes it up on its own cycle: the closing lines wait for that, so that they hold.
  await waitForTakeUp(inputs.cli, say);
  closingLines(inputs, {
    workflow, formUrl, shownUrl, shownName, formSays, siteForm, siteRef, formPassword, madeKey, verifyRef, addPublicKey, signingRef: signing.ref, keptLogin, showKey, runnerRef, runnerTest, runners, controls, browserRef,
    newMachine, approver: !reused ? approver : undefined, codeOn, ...(entry ? { entry } : {}), ...(control ? { control } : {}),
    ...(queue ? { queue } : {}),
  });
}

/** --profile enterprise: the instance policy, then every step outside n8n's API in one list. */
export async function profileSteps(ctx: RunContext, creds: Creds, botCreds: BotCreds, entry: Entry) {
  const { inputs, options, projects, client } = ctx;
  const { madeKey, verifyRef, signing } = creds;
  const { runnerRef, browserRef, control, siteRef } = botCreds;
  // --profile enterprise: the instance policy, then every step outside n8n's API in one list (profile.mts).
  if (options.profile) {
    // The key that approves steps, which the policy lists: the key pair made now, else the one reused, by n8n's tests.
    const key = madeKey ? { fingerprint: madeKey.fingerprint }
      : verifyRef ? await approvingFingerprint(client, signing.ref, verifyRef)
        : { why: 'this run has no RPA Step Verification to read it from: none in the project, or several and none picked' };
    const policyStep = 'fingerprint' in key
      ? await placePolicy(profilePolicy({ fingerprint: key.fingerprint, browserUrl: inputs.browser?.href, controlUrl: inputs.control?.data.url, queueUrl: inputs.queue?.data.url }), key.fingerprint, process.env)
      : await noKeyStep(key.why, signing.ref, process.env);
    // What the approval workflows use of the credentials in "RPA bots": shared with "RPA approvals" by the person.
    const share = projects ? [verifyRef, browserRef, control?.ref, runnerRef, siteRef].filter((r): r is Ref => r !== undefined) : [];
    for (const line of leftForYou({ ...(projects ? { projects } : {}), share, ...(projects && entry ? { entry, entryNeedsVerify: entry.needsVerify === true } : {}), policyStep })) say(line);
  }
}
