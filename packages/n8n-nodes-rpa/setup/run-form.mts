// The setup run's form: what to do with the form found (decideForm: reuse it, bring it up to date when the person agrees,
// or make a fresh one, with the approver and a signing key to replace asked before anything is written), and the form
// written (writeForm: brought up to date, its empty slots filled, renamed, or made). A workflow made before its
// credentials are set (halfMade) is removed again when the run stops before that (setup.mts removeStarted).
import { CREDENTIALS } from '../nodes/Playwright/config.js';
import { PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
import { stampOf } from '../nodes/Playwright/shipped-workflows.js';
import { approvedStepsOn, approvedStepsValue, setupApprovedSteps } from './approved-steps.mjs';
import { ask, detail, interactive, say, Stop, warn } from './io.mjs';
import { clean, type Client } from './n8n-api.mjs';
import { waitForTakeUp } from './n8n-cli.mjs';
import { BROWSER, checkApprover, CONTROL, FORM, type Inputs, RUNNER, SIGNING, VERIFY } from './options.mjs';
import { keyOwnerEmail, ownerEntryProject, ownerProject, record, type Ref, setProject, shared, useFound } from './ownership.mjs';
import { askLegacyKey, planLines, planReplace, type ReplacePlan } from './replace-key.mjs';
import type { BotCreds } from './run-bot-credentials.mjs';
import type { Creds } from './run-credentials.mjs';
import type { Finds, Update } from './run-found.mjs';
import type { RunContext } from './run-project.mjs';
import { formAddress, nameAndId, nodeOf, putWorkflow, waitForForm } from './run-shared.mjs';
import { differenceLines } from './sync.mjs';
import {
  codeWorkflowOn, codeWorkflowValue, FORM_AUTH, formAuthentication, formPathTaken, formSettings, HAND_OVER_POOL, handOverPoolOn, loadTemplate, NODE,
  OLD_WORKFLOW_NAME, renamedForm, siteFormTitle, templateNodes, updatedNodes, wire, wire010,
} from './template.mjs';

/** setup.mts confirmReplace: what a new signing key means, and REPLACE typed at a terminal. */
type ConfirmReplace = (plan: () => Promise<{ lines: string[]; plan?: ReplacePlan }>) => Promise<ReplacePlan | undefined>;

/** Names for one printed line: cleaned, at most eight, then how many more. */
const someNames = (names: string[]) => `${names.slice(0, 8).map((n) => `"${clean(n)}"`).join(', ')}${names.length > 8 ? ` and ${names.length - 8} more` : ''}`;

/**
 * Says how a form this command (or RPA 0.1.0) made differs from this version's template and asks whether to update it.
 * Default no; without a terminal it asks nothing and changes nothing.
 */
async function askUpdate(workflow: any, { changes, made010, since }: Update, key?: Ref): Promise<boolean> {
  const what = nameAndId(workflow);
  // The form an older version of this command made, unchanged since: brought up to date without a question.
  if (since?.state === 'shipped') {
    detail(`updating the form ${what}: it is the form RPA ${since.version === '0.2.0' && !stampOf(workflow) ? '0.2.0 or earlier' : since.version} made, unchanged since`);
    return true;
  }
  // Made by a later version than this command's: never taken back to this one.
  if (since?.state === 'newer') {
    say(`The form ${what} was made by RPA ${since.version}, later than this command's ${PACKAGE_VERSION}: it is not changed. Run the setup command of that version or later.`);
    return false;
  }
  // A name up to 0.2.0 becomes this version's (renamedForm): said here, as the update does it.
  const newName = renamedForm(String(workflow.name ?? ''));
  const nameKept = newName ? `the workflow's id (its name becomes "${newName}")` : "the workflow's name and id";
  say(made010 ? `The form ${what} was made by RPA 0.1.0, from its template "${OLD_WORKFLOW_NAME}", and differs from this version's template:`
    : `The form ${what} was made by this command, and differs from this version's template:`);
  if (changes.added.length) say(`  Added in the template:     ${someNames(changes.added)}`);
  if (changes.removed.length) say(`  Not in the template:       ${someNames(changes.removed)}`);
  if (changes.changed.length) say(`  Set differently:           ${someNames(changes.changed)}`);
  if (changes.older.length) say(`  At an older node version:  ${someNames(changes.older)}`);
  if (changes.connections) say('  Connected differently:     the links between its nodes');
  const hand = made010?.hand;
  if (made010 && !hand) say('  Changed by hand since:     nothing. It is the form 0.1.0 made, with what you set in it.');
  // What a person changed since the older version that made it (sync.mts): what an update loses.
  if (since?.state === 'unknown') say(`  This command has no record of what RPA ${since.version} made, so it cannot tell what was changed by hand.`);
  if (since?.state === 'edited') {
    say(`  Changed in n8n since RPA ${stampOf(workflow) ? since.version : `${since.version} or earlier`} made it:`);
    for (const line of differenceLines(since.edits)) say(`  ${line}`);
  }
  if (hand) {
    say('  Changed by hand since 0.1.0 made it:');
    if (hand.removed.length) say(`    Added by hand:           ${someNames(hand.removed)}`);
    if (hand.added.length) say(`    Removed by hand:         ${someNames(hand.added)}`);
    if (hand.changed.length || hand.older.length) say(`    Set by hand:             ${someNames([...hand.changed, ...hand.older])}`);
    if (hand.connections) say('    Connected by hand:       the links between its nodes');
  }
  if (made010) {
    say(`An update gives it this version's nodes and connections, with the new node "${NODE.signSteps}": imports are then approved and signed on this form, with ${key ? `your project's RPA Step Signing key, ${nameAndId(key)}` : 'a new RPA Step Signing key this run makes'}. It keeps the form's address and title, the credentials picked on its nodes (the Site Login on "${NODE.importSteps}" goes on "${NODE.signSteps}" too), Allow Private Network, the workflow picked on Approve steps and whether that node is on, and ${nameKept}.${hand ? ' What was changed by hand is lost.' : ''}`);
    say(made010.toN8nSignIn
      ? "  Its sign-in becomes n8n's sign-in, as this run sets up: people open the form with their n8n login, and its Basic Auth login is no longer used. To keep Basic Auth, answer n and run this again with --form-login basic."
      : `  It keeps its sign-in${formAuthentication(workflow) === FORM_AUTH.basic ? ', Basic Auth, with its login' : ", n8n's sign-in"}.`);
  } else {
    say(`An update gives it this version's nodes and connections. It keeps the Approver Allowlist, the form's sign-in, address and title, the credentials picked on its nodes, Allow Private Network, the Settings node's values, the workflow picked on Approve steps and whether that node is on, and ${nameKept}. Anything else changed by hand in this workflow is lost.`);
  }
  if (changes.removed.length) say(`  Lost with it: the node${changes.removed.length > 1 ? 's' : ''} ${someNames(changes.removed)}, which the template does not have.`);
  if (!interactive()) {
    say('Not updated: without a terminal this command does not ask. To update it, run this command again at a terminal and answer y.');
    return false;
  }
  return /^y(es)?$/i.test(await ask('Update this form to this version? (y/N) '));
}

/** The closing lines when a form is left as it is: whether it answers at its address, and that nothing was changed. */
async function closeUnchanged(workflow: any, inputs: Inputs) {
  const basic = formAuthentication(workflow) === FORM_AUTH.basic;
  const { formUrl, shownUrl } = formAddress(workflow.nodes.find((n: any) => n?.name === NODE.form), inputs);
  const answered = formUrl && workflow.active ? await waitForForm(formUrl, basic, 3) : undefined;
  // Another workflow this run published through n8n's command line (sync.mts): the running n8n takes it up first.
  await waitForTakeUp(inputs.cli, say);
  say();
  say(`The form "${clean(workflow.name, workflow.id)}" was not changed, and nothing else was made or changed.`);
  if (answered?.ready) say(`  It is published, and answers at ${shownUrl}.`);
  else if (workflow.active) say(`  It is published${shownUrl ? `, but did not answer as expected at ${shownUrl} (${answered?.status ?? 'no answer'})` : ''}.`);
  else say('  It is not published: open it in n8n and publish it, or run this again and answer y to bring it up to date.');
}

async function createWorkflow(client: Client, name: string, nodes: Record<string, any>[], projectId: string | undefined): Promise<Record<string, any>> {
  const t = loadTemplate();
  const r = await client.api('POST', '/workflows', { name, nodes, connections: t.connections, settings: formSettings(t.settings), ...(projectId ? { projectId } : {}) });
  if ((r.status !== 200 && r.status !== 201) || !r.json?.id) throw new Stop(`Could not create the workflow "${name}" (${client.reason(r)}).`);
  return r.json;
}

/**
 * What to do with the form found: reused as it is, brought up to date (asked; 0 when the person says no and the form is
 * left as it is: the run ends there), or a fresh one, made at once without credentials when the project is not known
 * yet. The approver, and the replacement of the signing key, are asked here, before anything is written.
 */
export async function decideForm(ctx: RunContext, finds: Finds, confirmReplace: ConfirmReplace) {
  const { inputs, client, options, basic, siteForm, baseName, wantPath, list, workflows, named, projectId, code } = ctx;
  const { differs, reportOthers, SITE, found, verifyNotPicked, findAll, foundSet, useNoneFound } = finds;
  let { workflow, updating } = finds;
  // A reused workflow must use exactly this run's credentials (the form's login, the signing key, the browser): one that
  // points at any other credential of those types is not relied on, and a fresh one is made. Not a form RPA 0.1.0
  // made: it has no signing key yet, and an update keeps the login and browser picked on it (credentialProblem has
  // checked that they are this project's).
  if (workflow && !updating?.made010) {
    const runs: Record<string, string | undefined> = { httpBasicAuth: found.get(FORM.name)?.mine?.id, [SIGNING.type]: found.get(SIGNING.name)?.mine?.id, [BROWSER.type]: found.get(BROWSER.name)?.mine?.id };
    for (const n of workflow.nodes) {
      const required = n.name === NODE.form && basic ? 'httpBasicAuth' : n.name === NODE.signSteps ? SIGNING.type : undefined;
      for (const type of Object.keys(runs)) {
        const ref = n.credentials?.[type]?.id;
        const odd = ref !== undefined ? runs[type] === undefined || String(ref) !== String(runs[type]) : type === required;
        if (odd) {
          say(`not used workflow ${nameAndId(workflow)}: its node "${n.name}" does not use the ${type} credential this run uses. This run makes a fresh one.`);
          workflow = undefined;
          break;
        }
      }
      if (!workflow) break;
    }
  }
  if (!workflow) updating = undefined;
  // findAll (below) reads the form from finds.
  finds.workflow = workflow;
  finds.updating = updating;
  const made010 = updating?.made010 !== undefined;
  // A form this command made that differs from this version's template: brought up to date only when the person says
  // yes at a terminal. Otherwise it stays exactly as it is, and nothing else is made or changed.
  const keyFound = found.get(SIGNING.name)?.mine;
  if (workflow && updating && !(await askUpdate(workflow, updating, keyFound ? { id: String(keyFound.id), name: String(keyFound.name) } : undefined))) {
    await closeUnchanged(workflow, inputs);
    return 0;
  }
  // A form of its name up to 0.2.0 gets this version's name in the first write to it below, or in a write of its own:
  // never when n8n lists another workflow of that name already (it would then show two).
  let renameTo = workflow ? renamedForm(String(workflow.name ?? '')) : undefined;
  if (workflow && renameTo && workflows.items.some((w) => w?.isArchived !== true && w?.name === renameTo && String(w?.id) !== String(workflow?.id))) {
    detail(`not renamed workflow ${nameAndId(workflow)}: n8n has a workflow named "${renameTo}" already`);
    renameTo = undefined;
  }
  const sayRenamed = (w: Record<string, any>) => say(`Renamed the form ${nameAndId(w)} to "${renameTo}", its name from this version on.`);

  // The approver is needed only for a workflow still to create, or a 0.1.0 form whose new Sign steps needs an Approver
  // Allowlist: the API key owner's address when n8n tells it, else asked, before anything is created.
  let approver = options.approver;
  if ((!workflow || made010) && approver === undefined) {
    approver = await keyOwnerEmail(client, inputs.userId);
    if (approver) detail(`approver ${approver}: ${inputs.cli ? "n8n's owner" : "the API key's owner"} (another with --approver)`);
    else if (!interactive()) throw new Stop('Give your email address with --approver: it goes into the Approver Allowlist of Sign steps.', 2);
    else approver = checkApprover(await ask(basic ? 'Your email address (recorded as the approver of each bot): ' : 'Your n8n email address (the approver of each bot): '));
  }

  // An existing signing key is replaced only with --replace-signing-key and the typed word, asked before anything is
  // changed. Nothing else decides it: a key may sign bots this command cannot see. Only this project's key is replaced.
  // For a key this project has: whether it is an HMAC (0.2) key, and the Run Steps nodes that hold it, which get RPA Step
  // Verification before the new key is written (replace-key.mts); after REPLACE, an HMAC key itself for the Legacy HMAC
  // Key of the RPA Step Verification this run makes.
  const keyToReplace = options.replaceSigningKey ? found.get(SIGNING.name)?.mine : undefined;
  const verifyThere = found.get(VERIFY.name)?.mine;
  let replacePlan: ReplacePlan | undefined;
  let legacyKey: string | undefined;
  if (options.replaceSigningKey && list.items.some((c) => c?.type === SIGNING.type)) {
    replacePlan = await confirmReplace(async () => {
      if (!keyToReplace) return { lines: [] };
      const p = await planReplace(client, { id: String(keyToReplace.id), name: String(keyToReplace.name) }, workflows.items, { cli: Boolean(inputs.cli), verifyMade: !verifyThere && !verifyNotPicked });
      return { lines: planLines(p, verifyThere ? { id: String(verifyThere.id), name: String(verifyThere.name) } : undefined), plan: p };
    });
    if (replacePlan?.asksKey) {
      const siteLogins = list.items.filter((c) => c?.type === CREDENTIALS.siteLogin).map((c) => String(c.id));
      legacyKey = await askLegacyKey(client, siteLogins);
    }
  }

  // A workflow to make: made first without credentials when the project is not known yet, so that its project is.
  let made: Record<string, any> | undefined;
  let nodes: Record<string, any>[] | undefined;
  // Why a workflow made here keeps the address with an id, when /form/rpa-import is not free.
  let pathTaken: string | undefined;
  let workflowName = baseName;
  if (!workflow) {
    if (differs || named.some((w) => w.name === baseName || renamedForm(String(w.name ?? '')) === baseName)) {
      // --new-workflow, a set left alone, or another project's of that name (or of its name up to 0.2.0): a dated name,
      // so nobody confuses the two.
      const date = new Date().toISOString().slice(0, 10);
      const taken = new Set(workflows.items.map((w) => w?.name));
      workflowName = taken.has(`${baseName} (${date})`) ? `${baseName} (${date} ${new Date().toISOString().slice(11, 16).replace(':', '-')})` : `${baseName} (${date})`;
    }
    pathTaken = wantPath ? formPathTaken(workflows.items, wantPath) : "the Site Login's name has no letters or digits for an address";
    nodes = templateNodes(approver as string, options.formLogin, options.allowPrivateNetwork, pathTaken ? undefined : wantPath, siteForm ? siteFormTitle(options.siteLogin as string) : undefined);
    if (code) {
      const value = codeWorkflowValue(code.ref);
      nodes = nodes.map((n) => (n.name === NODE.importSteps ? { ...n, parameters: { ...n.parameters, options: { ...n.parameters.options, codeWorkflowId: value } } } : n));
    }
    if (!ctx.home) {
      made = await createWorkflow(client, workflowName, nodes, projectId);
      halfMade = { client, id: String(made.id) };
      const r = await client.api('GET', `/workflows/${encodeURIComponent(String(made.id))}`);
      ctx.home = r.status === 200 ? ownerProject(r.json, 'workflow') : undefined;
      // Made without a projectId, so n8n put it in the key owner's personal project: nothing to ask about there.
      if (ctx.home) setProject(ownerEntryProject(r.json), ctx.home, inputs.userId, !projectId);
      if (!ctx.home) say('Note: n8n does not say which project owns the new workflow, so no credential of the same name is reused: fresh ones are made.');
      // --code-workflow: the project learned now must be the code workflow's own (halfMade is removed on the stop).
      if (code && ctx.home !== ownerProject(workflows.items.find((w) => String(w?.id) === code.ref.id), 'workflow')) {
        throw new Stop(`--code-workflow: "${clean(code.ref.name)}" (id ${clean(code.ref.id)}) is not in the project this form would be made in, so it is not used. Nothing was changed.`, 2);
      }
      if (!ctx.home && SITE) throw new Stop(`--site-login: n8n does not say which project owns the new workflow, so this run cannot tell that "${clean(SITE.name)}" is yours. Pick it on "${NODE.importSteps}" and "${NODE.signSteps}" in n8n instead.`);
      await findAll();
      if (shared.is && !(await useFound(foundSet()))) useNoneFound();
    }
  }
  reportOthers();
  return { made010, renameTo, sayRenamed, approver, replacePlan, legacyKey, made, nodes, pathTaken, workflowName };
}

export type Decided = Exclude<Awaited<ReturnType<typeof decideForm>>, number>;

/**
 * The form written: RPA: Approved steps first, then the form brought up to date, its empty slots filled or renamed, or
 * (none found) made with the credentials set; what stays for the person to do is said.
 */
export async function writeForm(ctx: RunContext, finds: Finds, decided: Decided, creds: Creds, botCreds: BotCreds) {
  const { inputs, client, options, wantPath, workflows, named, projectId, code, home } = ctx;
  const { updating } = finds;
  let { workflow } = finds;
  const { made010, renameTo, sayRenamed, approver, made, nodes, pathTaken, workflowName } = decided;
  const { formRef, signing, verifyRef } = creds;
  const { runnerRef, newMachine, browserRef, control, siteRef } = botCreds;
  // RPA: Approved steps, made or brought up to date and published before the form names it: Import steps hands its id
  // on (Options → Approved Steps Workflow), and the workflow the form hands over calls it for the approved steps.
  const reader = (await setupApprovedSteps({ client, workflows: workflows.items, home, projectId })).ref;
  const readerSaid = `"${clean(reader.name)}" (id ${clean(reader.id)}) in Options → Approved Steps Workflow on "${NODE.importSteps}"`;

  const reused = workflow !== undefined;
  let updated = false;
  if (workflow && updating) {
    // Its nodes and connections become this version's template's, with what the person set kept (updatedNodes). The
    // public API keeps the published version live until the new one is published; n8n's command line unpublishes it
    // on import, so the publish follows at once.
    const old = workflow;
    // A form 0.1.0 made gets its new Sign steps wired: this run's signing key, the Site Login on Import steps, the approver.
    const updatedTo = made010 ? wire010(updatedNodes(old), signing.ref, verifyRef, approver as string, updating.made010?.toN8nSignIn === true, formRef) : updatedNodes(old);
    const r = await putWorkflow(client, old, renameTo ?? old.name, updatedTo, loadTemplate().connections);
    if (r.status !== 200 || !r.json?.id) throw new Stop(`Could not update the workflow "${clean(old.name, old.id)}" (id ${clean(old.id)}) (${client.reason(r)}). ${old.active ? 'n8n keeps its published version until another is published.' : ''}`.trim());
    workflow = { ...r.json, active: inputs.cli ? false : r.json.active };
    updated = true;
    if (renameTo) sayRenamed(old);
    record.changed.push(`the form "${clean(r.json.name, old.id)}" (brought up to this version)`);
    detail(`updated  workflow ${nameAndId(old)}: its nodes and connections are this version's template, with what you set kept`);
    if (made010) {
      const site = updatedTo.find((n) => n.name === NODE.signSteps)?.credentials?.[CREDENTIALS.siteLogin];
      detail(`         its new node "${NODE.signSteps}" signs with ${nameAndId(signing.ref)}${site ? `, for the Site Login ${nameAndId(site)}` : ''}; approver ${approver}. Imports are approved on this form now (Settings → approval).`);
    }
  } else if (workflow) {
    detail(`reused   workflow ${nameAndId(workflow)}: it matches the template${workflow.active ? '' : ', publishing it'}`);
  }
  // An existing form gets what this run picked or made where its slot is empty, by the same rules as the signing key
  // (the project's own, never a guess): the RPA Desktop Runner and the RPA Browser on Import steps, the Site Login
  // (--site-login, --sample-site) on Import steps and Sign steps, Options → Allow Private Network on Import steps
  // (--allow-private-network, --sample-site), and RPA Control (--control) on Import steps with its pool (--control-pool)
  // in Options → Pool Name for the Workflow File. The workflow it hands over then needs none picked. A slot that is set,
  // or a switch turned off by hand, is never replaced: what stays to do is said below. The One-Time Code Workflow
  // (--code-workflow) is the one exception: the flag names that workflow, so it is set, or replaces another one, and
  // the run says which.
  let filled = false;
  if (workflow) {
    const w = workflow;
    const set: string[] = [];
    const codeWas = codeWorkflowOn(w);
    const codeTo = code && codeWas !== code.ref.id ? code.ref : undefined;
    const codeSaid = codeTo ? `"${clean(codeTo.name)}" (id ${clean(codeTo.id)}) in Options → One-Time Code Workflow on "${NODE.importSteps}"` : '';
    if (codeTo && !codeWas) set.push(codeSaid);
    const imp = nodeOf(w, NODE.importSteps);
    // RPA: Approved steps where Options → Approved Steps Workflow is empty, or names a workflow n8n no longer has.
    const readerWas = approvedStepsOn(w, NODE.importSteps);
    const readerTo = imp && (readerWas === undefined || !workflows.items.some((x) => x?.isArchived !== true && String(x?.id) === readerWas)) ? reader : undefined;
    if (readerTo) set.push(readerSaid);
    const sign = nodeOf(w, NODE.signSteps);
    const creds = new Map<string, Record<string, Ref>>();
    const put = (name: string, type: string, ref: Ref) => creds.set(name, { ...(creds.get(name) ?? {}), [type]: ref });
    if (imp && runnerRef && !imp.credentials?.[RUNNER.type]) {
      put(NODE.importSteps, RUNNER.type, runnerRef);
      set.push(`${nameAndId(runnerRef)} on "${NODE.importSteps}"`);
    }
    // RPA Step Verification on Import steps, where it was empty: the workflow it hands over checks approvals with it.
    if (imp && verifyRef && !imp.credentials?.[VERIFY.type]) {
      put(NODE.importSteps, VERIFY.type, verifyRef);
      set.push(`${nameAndId(verifyRef)} on "${NODE.importSteps}"`);
    }
    if (imp && browserRef && !imp.credentials?.[BROWSER.type]) {
      put(NODE.importSteps, BROWSER.type, browserRef);
      set.push(`${nameAndId(browserRef)} on "${NODE.importSteps}"`);
    }
    // RPA Control, this project's own (setupControl), in the slot Import steps only passes on: the workflow it hands over
    // runs desktop bots Through RPA Control. Its pool only beside it, and only where Pool Name for the Workflow File is empty.
    const controlTo = imp && control && !imp.credentials?.[CONTROL.type] ? control.ref : undefined;
    if (controlTo) {
      put(NODE.importSteps, CONTROL.type, controlTo);
      set.push(`${nameAndId(controlTo)} on "${NODE.importSteps}"`);
    }
    const controlOn = controlTo ?? (control && String(imp?.credentials?.[CONTROL.type]?.id) === control.ref.id ? control.ref : undefined);
    const poolTo = imp && controlOn && options.controlPool && handOverPoolOn(w) === undefined ? options.controlPool : undefined;
    if (poolTo) set.push(`the pool "${poolTo}" in Options → Pool Name for the Workflow File on "${NODE.importSteps}"`);
    // The Site Login goes on both nodes or on the empty one, never beside another Site Login on the other node.
    const siteOf = (n: any) => n?.credentials?.[CREDENTIALS.siteLogin]?.id;
    const other = (n: any) => siteOf(n) !== undefined && siteOf(n) !== null && String(siteOf(n)) !== siteRef?.id;
    if (siteRef && imp && sign && !other(imp) && !other(sign)) {
      const on = [imp, sign].filter((n) => siteOf(n) === undefined || siteOf(n) === null);
      for (const n of on) put(n.name, CREDENTIALS.siteLogin, siteRef);
      if (on.length) set.push(`${nameAndId(siteRef)} on ${on.map((n) => `"${n.name}"`).join(' and ')}`);
    }
    const privateOff = imp?.parameters?.options?.allowPrivateNetwork === undefined;
    const turnOn = options.allowPrivateNetwork && imp && privateOff;
    if (turnOn) set.push(`Options → Allow Private Network on "${NODE.importSteps}"`);
    const replaceCode = codeTo !== undefined && codeWas !== undefined;
    if (set.length || replaceCode) {
      const withSlots = w.nodes.map((n: any) => {
        const more = creds.get(n.name);
        let out = more ? { ...n, credentials: { ...n.credentials, ...more } } : n;
        // Import steps never passes RPA Step Signing on (it shows no slot for it): one a 0.2 form holds there goes.
        if (n.name === NODE.importSteps && out.credentials?.[SIGNING.type]) {
          const { [SIGNING.type]: _signing, ...kept } = out.credentials;
          out = { ...out, credentials: kept };
        }
        if (turnOn && n.name === NODE.importSteps) out = { ...out, parameters: { ...out.parameters, options: { ...out.parameters?.options, allowPrivateNetwork: true } } };
        if (codeTo && n.name === NODE.importSteps) out = { ...out, parameters: { ...out.parameters, options: { ...out.parameters?.options, codeWorkflowId: codeWorkflowValue(codeTo) } } };
        if (readerTo && n.name === NODE.importSteps) out = { ...out, parameters: { ...out.parameters, options: { ...out.parameters?.options, approvedStepsWorkflowId: approvedStepsValue(readerTo) } } };
        if (poolTo && n.name === NODE.importSteps) out = { ...out, parameters: { ...out.parameters, options: { ...out.parameters?.options, [HAND_OVER_POOL]: poolTo } } };
        return out;
      });
      const r = await putWorkflow(client, w, (!updated && renameTo) || w.name, withSlots, w.connections);
      if (r.status !== 200 || !r.json?.id) throw new Stop(`Could not set ${[...set, ...(replaceCode ? [codeSaid] : [])].join('; ')} on the workflow "${clean(w.name, w.id)}" (id ${clean(w.id)}) (${client.reason(r)}). ${w.active ? 'n8n keeps its published version until another is published.' : ''}`.trim());
      workflow = { ...r.json, active: inputs.cli ? false : r.json.active };
      filled = true;
      if (!updated && renameTo) sayRenamed(w);
      // Named as it is now (renamed or not).
      const now = { id: w.id, name: r.json.name };
      // The runner alone, as before; anything more is said in one line.
      const runnerOnly = set.length === 1 && creds.get(NODE.importSteps)?.[RUNNER.type] !== undefined;
      if (!updated) {
        record.changed.push(runnerOnly && !replaceCode ? `the form "${clean(now.name, w.id)}" (it now hands over "${clean((runnerRef as Ref).name, (runnerRef as Ref).id)}")`
          : `the form "${clean(now.name, w.id)}" (${[set.length ? 'set where it was empty' : '', replaceCode ? 'its One-Time Code Workflow' : ''].filter(Boolean).join(', ')})`);
      }
      if (runnerOnly) detail(`set      the RPA Desktop Runner ${nameAndId(runnerRef)} on "${NODE.importSteps}" of workflow ${nameAndId(now)}: its slot was empty`);
      // Each part may hold "and" itself: the last one follows ", and".
      else if (set.length) say(`Set on the form ${nameAndId(now)}, where it was empty: ${set.length < 2 ? set[0] : `${set.slice(0, -1).join(', ')}, and ${set.at(-1)}`}.`);
      if (replaceCode) say(`Replaced on the form ${nameAndId(now)}: Options → One-Time Code Workflow on "${NODE.importSteps}" is now "${clean(codeTo.name)}" (id ${clean(codeTo.id)}), instead of the workflow with id ${clean(codeWas)}.`);
    }
  }
  // A form of its name up to 0.2.0 that no write above renamed: renamed alone, its nodes as they are.
  let renamed = false;
  if (workflow && renameTo && !updated && !filled) {
    const w = workflow;
    const r = await putWorkflow(client, w, renameTo, w.nodes, w.connections);
    if (r.status !== 200 || !r.json?.id) throw new Stop(`Could not rename the workflow "${clean(w.name, w.id)}" (id ${clean(w.id)}) to "${renameTo}" (${client.reason(r)}). ${w.active ? 'n8n keeps its published version until another is published.' : ''}`.trim());
    workflow = { ...r.json, active: inputs.cli ? false : r.json.active };
    renamed = true;
    sayRenamed(w);
  }
  if (workflow) {
    if (options.approver !== undefined && !made010) say(`Its Approver Allowlist was left as it is: change it on "${NODE.signSteps}" in n8n.`);
    const onImport = nodeOf(workflow, NODE.importSteps)?.credentials ?? {};
    // The runner by name and id: the one picked may have any name, and Import steps may hold another one.
    const toPick = [inputs.browser && !onImport[BROWSER.type] && browserRef ? nameAndId(browserRef) : '', verifyRef && !onImport[VERIFY.type] ? nameAndId(verifyRef) : '',
      // A second machine's credential is picked on each bot that runs there, not on the form (the first one's stays).
      runnerRef && !newMachine && String(onImport[RUNNER.type]?.id) !== runnerRef.id ? nameAndId(runnerRef) : '',
      control && String(onImport[CONTROL.type]?.id) !== control.ref.id ? nameAndId(control.ref) : ''].filter(Boolean);
    if (toPick.length) say(`Its credentials were left as they are: pick ${toPick.join(', ')} on "${NODE.importSteps}" in n8n, so the workflow file the form hands over carries them.`);
    // What this run did not set on a form it reuses (a slot or switch set otherwise by hand): said, for the person to do.
    const onSign = nodeOf(workflow, NODE.signSteps)?.credentials ?? {};
    const siteOn = (creds: any) => siteRef !== undefined && String(creds?.[CREDENTIALS.siteLogin]?.id) === siteRef.id;
    const wouldSet = [
      siteRef && !(siteOn(onImport) && siteOn(onSign)) ? `pick "${clean(siteRef.name)}" (id ${clean(siteRef.id)}) on "${NODE.importSteps}" and "${NODE.signSteps}"` : '',
      options.allowPrivateNetwork && nodeOf(workflow, NODE.importSteps)?.parameters?.options?.allowPrivateNetwork !== true
        ? `turn on Options → Allow Private Network on "${NODE.importSteps}"` : '',
      code && codeWorkflowOn(workflow) !== code.ref.id ? `choose "${clean(code.ref.name)}" in Options → One-Time Code Workflow on "${NODE.importSteps}"` : '',
      // A pool set there by hand stays: the one this run was given is said, never written over it.
      options.controlPool && handOverPoolOn(workflow) !== undefined && handOverPoolOn(workflow) !== options.controlPool
        ? `type "${options.controlPool}" in Options → Pool Name for the Workflow File on "${NODE.importSteps}" (it says "${clean(handOverPoolOn(workflow) as string)}")` : '',
    ].filter(Boolean);
    if (wouldSet.length) say(`The form ${updated ? 'kept what it had' : 'was left as it is'}, without what you asked for: in n8n, ${wouldSet.join(', and ')}, then publish it again.`);
    // Another workflow picked there by hand is kept: the workflow the form hands over calls that one.
    const readerOther = approvedStepsOn(workflow, NODE.importSteps);
    if (readerOther && readerOther !== reader.id) say(`Its Options → Approved Steps Workflow on "${NODE.importSteps}" names the workflow with id ${clean(readerOther)}, and was left as it is: the workflow the form hands over calls that one. To use this run's, choose ${readerSaid} in n8n, then publish it again.`);
    // A form reused as it is keeps its settings: one the MCP may see is said, never changed here.
    if (workflow.settings?.availableInMCP !== false) say(`The n8n MCP may see the form ${nameAndId(workflow)}: in n8n, open its Settings and turn off Available in MCP, so that an agent connected through the MCP cannot change or run it.`);
  } else {
    const withReader = (nodes as Record<string, any>[]).map((n) => (n.name === NODE.importSteps ? { ...n, parameters: { ...n.parameters, options: { ...n.parameters.options, approvedStepsWorkflowId: approvedStepsValue(reader) } } } : n));
    const wired = wire(withReader, { form: formRef, signing: signing.ref, verify: verifyRef, browser: browserRef, runner: runnerRef, siteLogin: siteRef, control: control?.ref }, options.controlPool);
    if (made) {
      const r = await putWorkflow(client, made, workflowName, wired, made.connections);
      if (r.status !== 200 || !r.json?.id) throw new Stop(`Could not set the credentials on the workflow "${workflowName}" (id ${clean(made.id)}) (${client.reason(r)}). It is not published.`);
      workflow = r.json;
      halfMade = undefined;
    } else {
      workflow = await createWorkflow(client, workflowName, wired, projectId);
    }
    workflow = workflow as Record<string, any>;
    detail(`created  workflow "${workflowName}" (id ${clean(workflow.id)}), approver ${approver}`);
    record.made.push(`the form "${clean(workflowName)}"`);
    if (siteRef) detail(`         with the Site Login "${clean(siteRef.name)}" (id ${clean(siteRef.id)}) on "${NODE.importSteps}" and "${NODE.signSteps}"`);
    if (pathTaken) say(`The form keeps an address with an id${wantPath ? `, not /form/${wantPath}` : ''}: ${pathTaken}.`);
    const same = named.filter((w) => w.name === workflowName);
    if (same.length) say(`n8n now has more than one workflow named "${workflowName}": this run's is id ${clean(workflow.id)}.`);
  }
  return { workflow, reader, reused, updated, filled, renamed };
}

export type Written = Awaited<ReturnType<typeof writeForm>>;

/** A workflow this run made without credentials, until they are set: removed again when the run stops before that. */
let halfMade: { client: Client; id: string } | undefined;
export async function removeHalfMade() {
  if (!halfMade) return;
  const { client, id } = halfMade;
  halfMade = undefined;
  const archived = await client.api('POST', `/workflows/${encodeURIComponent(id)}/archive`).catch(() => undefined);
  const removed = archived?.status === 200 ? await client.api('DELETE', `/workflows/${encodeURIComponent(id)}`).catch(() => undefined) : undefined;
  // n8n's command line cannot delete a workflow: the person does, in n8n.
  if (removed?.status !== 200) warn(`The workflow this run started (id ${id}) has no credentials and is not published: delete it in n8n.`);
}
