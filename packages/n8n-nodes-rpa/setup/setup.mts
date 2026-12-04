// `npx n8n-nodes-rpa setup`: sets an n8n up for importing a first bot, through n8n's public API. It creates the RPA
// Step Signing credential and (with a Connection Line, asked for with --windows) the RPA Desktop Runner credential,
// imports "RPA: Import and approve a bot" with those set and the approver on the allowlist, and publishes it. Without a
// line it picks the project's RPA Desktop Runner when there is exactly one (or the one --desktop-runner names), by id
// and name only. The Windows machine is tested by the node's own test: n8n runs it (POST /credentials/{id}/test, n8n
// 2.18+, scope credential:read), or on n8n's command line way this command runs the installed node's test here
// (runner.mts). A line for a machine the project has no credential for asks whether it is another machine or a new line
// (askMachine). --control makes the RPA Control credential and tests it (control.mts). --sample-site makes the compose
// stack's sample Site Login. The form opens with n8n's own sign-in; with --form-login basic it gets a Basic Auth login (a
// credential made here) instead. It prints what a person acts on, the form's address last; --verbose prints every step
// (io.mts detail). Node 22+, no dependencies: scripts/build-setup.mjs bundles this file, the modules beside it (io,
// options, ownership, runner, template, n8n-cli), setup/n8n-api.mjs and the Connection Line parser of the node into
// dist/setup.mjs, the package's bin; RPA Control's protocol module stays beside it, in dist/control (control.mts). This
// file keeps what a run reads first (readInputs), the checks of n8n, and the run itself.
//
// Secrets: the API key and the Connection Line come from the environment or a prompt that does not echo, never from a
// flag. Every line printed passes through the redactor, which knows every secret (also a server error that echoes a
// request). The form's password (--form-login basic) is printed once, on the line that shows it; the signing key only with
// --show-signing-key on the run that makes it. Nothing is written to a file.
//
// Ownership: it works in one project, the API key owner's personal project or the one --project-id names, and reuses only
// what that project owns. A credential or workflow of the same name owned anywhere else is left alone and reported: on an
// n8n with several users, someone else could have made an "RPA Step Signing" with a key they know. Where n8n's answer
// does not say who owns a thing, it is not reused (fail closed): a fresh one is made, so the user never ends up with a
// signing key they did not make. What n8n 2.45 tells (packages/cli/src/public-api/v1/controllers): a credential list item
// has shared[] = { id: project id, name, role: 'credential:owner' | 'credential:user' }; a workflow list item has
// shared[] = { role: 'workflow:owner' | ..., projectId }; GET /workflows/{id} adds shared[].project = { id, type
// ('personal' | 'team'), creatorId }. The key owner's user id is the subject of the API key, a JWT
// (PublicApiKeyService.generateApiKey), and a personal project's creatorId is its user. /projects needs a license.
//
// Through n8n's command line (setup/n8n-cli.mts) the same rule holds: n8n's own tables (export:entities) name the owner,
// the owner's personal project (where n8n's import puts things by default, and this run's project unless --project-id
// names another), and each credential's and workflow's project with its role. Only what this run's project owns is
// reused; a credential merely shared into it is not.
//
// The RPA Step Signing and the RPA Browser are found by their type, whatever their name (0.1.0's guides had n8n name them
// "RPA Step Signing account"): the project's only one is reused; of several, the one --signing-key names or the person
// picks at a terminal, never a guess (ownership.mts byType). Other credentials are found by this command's names.
//
// It never rewrites what is there on its own: a credential or workflow of its project is reused as it is, and a reused
// workflow must match the template (node names and types, credentials of its project) before it is
// published. Only a flag made for it changes one: --new-form-password (the form's login) and --replace-signing-key,
// which also asks for the word REPLACE at a terminal, because every bot signed with the old key stops until it is
// approved again; before the new key is written, the Run Steps nodes that hold the old one get RPA Step Verification
// (replace-key.mts). n8n's API never returns a secret, so a second run cannot show a password made earlier. One exception
// is a name: a form still named as up to 0.2.0 (template.mts renamedForm) is found as its own and gets this version's
// name, and the run says so in one line.
import { PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CREDENTIALS, parseConnectionLine } from '../nodes/Playwright/config.js';
import { runCli } from './cli.mjs';
import { ask, askHidden, detail, interactive, redact, redactor, replayDetails, reveal, say, Stop, verbose, warn } from './io.mjs';
import {
  browserCredentialData, clean, type Client, createClient, isLoopback, MIN_BROWSER_TOKEN_LENGTH, parseBrowserUrl, parseN8nUrl,
} from './n8n-api.mjs';
import {
  checkSameN8n, CliError, cliClient, type Clock, createCli, fileClock, findN8n, N8N_STILL_STARTING, n8nFolderOf, removeSecretDirs, type StartWait, systemClock, type Ownership,
  waitForTakeUp, whileStarting,
} from './n8n-cli.mjs';
import {
  BROWSER, checkApprover, CONTROL, FORM, type Inputs, type Options, readOptions, RUNNER, SAMPLE_SITE, SIGNING, USAGE, VERIFY, WHERE_KEYS, WHERE_LINE, WORKFLOW_NAME,
} from './options.mjs';
import { type KeyPair, keyIdFor, newKeyPair, privateKeyParts, signingData, verifyData } from './keypair.mjs';
import {
  byNameAndId, byType, credential, keyAdvice, keyClaims, keyOwnerEmail, leftAlone, noDesktopRunner, noSiteLogin, ownerEntryProject, ownerProject,
  personalProject, projectCredentials, projectOf, record, type Ref, replaceData, sameName, setProject, shared, useFound,
} from './ownership.mjs';
import { askLegacyKey, holdersNow, keyNotReplaced, moveHolders, planLines, planReplace, type ReplacePlan, stillHolding } from './replace-key.mjs';
import { askMachine, closingRunner, correctLine, machineName, offerLine, removeTrial, type RunnerTest, testRunner } from './runner.mjs';
import { ENTRY_NODE, entryFailed, entryLine, setupEntry } from './entry.mjs';
import { approvedStepsOn, approvedStepsValue, letCallersIn, setupApprovedSteps } from './approved-steps.mjs';
import { setupAlerts } from './alerts.mjs';
import { differenceLines, judge, syncShipped, SYNCED, type Verdict } from './sync.mjs';
import { SHIPPED_WORKFLOWS, stampOf } from '../nodes/Playwright/shipped-workflows.js';
import { offerBrowser, removeBrowserTrial } from './browser.mjs';
import { closingControl, readControl, setupControl } from './control.mjs';
import { leftForYou, NO_PROJECTS, placePolicy, profilePolicy, profileProjects } from './profile.mjs';
import {
  type Changes, codeWorkflowOn, codeWorkflowRef, codeWorkflowValue, credentialProblem, FORM_AUTH, FORM_PATH, formAuthentication, formPathOf, formPathTaken, handChanges010, HAND_OVER_POOL, handOverPoolOn, isForm010,
  formSettings, isOwnForm, loadTemplate, NODE, OLD_WORKFLOW_NAME, renamedForm,
  siteFormName, siteFormNames, siteFormTitle, startsAsForm, siteSlug, structuralDifference, templateChanges, templateNodes, updatedNodes, wire, wire010, WORKFLOW_NAMES,
} from './template.mjs';

const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;
// The docs at this version's tag (guidance.ts PACKAGE_VERSION, pinned to package.json by test/error-catalogue.test.ts).
const DOCS = `https://github.com/jb-n8n/n8n-nodes-rpa/blob/v${PACKAGE_VERSION}/docs`;
const INSTALL_DOC = `${DOCS}/reference/operator.md#install-the-node`;
const LOST_KEY_DOC = `${DOCS}/reference/security.md#if-the-signing-key-is-lost-or-changed`;

/** How to reach the way without an API key, said when it is not possible. */
const CLI_HOW = "Run this as n8n's user where n8n runs, with n8n's settings (with n8n in Docker: docker exec -it <n8n container> node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup), or use an API key (--api-key).";

/**
 * Which way this run takes: n8n's own command line when no API key was given or asked for, the n8n command is here, and
 * it provably works on the database of the n8n that runs here (checkSameN8n); else the API key way, with the reason.
 */
async function chooseWay(options: Options, env: NodeJS.ProcessEnv, wait: StartWait): Promise<{ command: string; database: string } | { why: string; chosen: boolean }> {
  if (options.apiKey) return { why: options.profile ? '--profile enterprise needs it' : '--api-key was given', chosen: true };
  if ((env.N8N_API_KEY ?? '').trim()) return { why: 'N8N_API_KEY is set', chosen: true };
  const command = findN8n(env);
  if (!command) return { why: 'the command n8n is not here', chosen: false };
  // Tests give a made-up /proc: one cannot be made on another system. Whoever sets it can only fool their own run.
  // In n8n's container while n8n starts (a restart), it waits a little; it never sends anyone to make an API key for that.
  const same = await whileStarting(() => checkSameN8n(env, process.cwd(), env.N8N_RPA_SETUP_TEST_PROC || '/proc'), wait, say);
  // What it saw last goes with it: when n8n has started and this stays, that is the cause to look at.
  if (same.starting) throw new Stop(`${N8N_STILL_STARTING} What this command saw last: ${same.ok ? 'n8n' : same.why}.`, 2);
  if (!same.ok) return { why: same.why, chosen: false };
  return { command, database: same.database };
}

/** Everything typed or set before anything is sent: the address, the API key, the Connection Line, the browser. */
async function readInputs(options: Options, env: NodeJS.ProcessEnv): Promise<Inputs> {
  // Registered first, so that no message below can print them.
  for (const s of [env.N8N_API_KEY, env.RPA_CONNECTION_LINE, env.RPA_BROWSER_TOKEN]) redactor.add(s);
  // The sample site's values are published sample data; they are never printed all the same.
  if (options.sampleSite) for (const s of [SAMPLE_SITE.data.password, SAMPLE_SITE.data.totpSecret]) redactor.add(s);
  const n8n = parseN8nUrl(options.url, '--url');
  if (n8n.problem !== undefined) throw new Stop(n8n.problem, 2);
  if (options.approver !== undefined) checkApprover(options.approver);
  if (options.projectId !== undefined && !PROJECT_ID.test(options.projectId)) throw new Stop('--project-id must be an n8n project id (letters, digits, _ and -).', 2);

  let browser: Inputs['browser'];
  let browserWithoutToken: string | undefined;
  if (options.browserUrl !== undefined) {
    const url = parseBrowserUrl(options.browserUrl, '--browser-url');
    if (url.problem !== undefined) throw new Stop(url.problem, 2);
    const token = env.RPA_BROWSER_TOKEN ?? '';
    // No token: the project's RPA Browser is used as it is, when it has one (findAll stops when it has none).
    if (!token) browserWithoutToken = url.href;
    else if (token.length < MIN_BROWSER_TOKEN_LENGTH) throw new Stop(`RPA_BROWSER_TOKEN is shorter than ${MIN_BROWSER_TOKEN_LENGTH} characters: the browser service refuses such a token.`, 2);
    else browser = { href: url.href, token };
  }
  // --control: RPA Control's address and the client key from its file, checked as the node checks them.
  const control = await readControl(options);

  // The clock the run waits by for the running n8n (whileStarting, waitForTakeUp). Tests give a made-up one in a file,
  // so that no test sleeps: whoever sets it can only shorten their own run's wait.
  const clock = env.N8N_RPA_SETUP_TEST_CLOCK ? fileClock(env.N8N_RPA_SETUP_TEST_CLOCK) : systemClock;
  const startWait: StartWait = { clock, since: clock.now(), said: false };
  const way = await chooseWay(options, env, startWait);
  if ('command' in way) {
    say("Setting up n8n for RPA through n8n's own command line: no API key is needed.");
    detail(`  Why this way: no API key was given, the command n8n is here, and it works on the database of the n8n that runs here (${way.database}).`);
  } else if (options.noApiKey) {
    throw new Stop(`--no-api-key: n8n's command line cannot be used here: ${way.why}. ${CLI_HOW} Nothing was changed.`, 2);
  } else {
    say(way.chosen ? `This run uses an n8n API key: ${way.why}.` : `This run uses an n8n API key, because ${way.why}. Where n8n runs, as n8n's user, it needs none.`);
  }
  const cliWay = 'command' in way ? way : undefined;
  let cli: { client: Client; ownership: Ownership; lastPublish(): number | undefined; clock: Clock } | undefined;
  if (cliWay) {
    const commandLine = createCli({ command: cliWay.command, env, redact, clean });
    // Who owns what, from n8n's own tables, before anything is asked or decided: the project this run works in, and
    // which credentials and workflows that project owns (not merely has shared into it).
    let ownership: Ownership;
    try {
      ownership = await commandLine.ownership();
    } catch (err) {
      throw new Stop(`${err instanceof CliError ? err.message : `n8n's command line could not say who owns what (${clean(redact((err as Error)?.message))})`}. Use an API key (--api-key). Nothing was changed.`);
    }
    const project = options.projectId !== undefined ? ownership.projects.get(options.projectId) : ownership.ownerProject;
    if (!project) throw new Stop(`--project-id: n8n has no project with the id ${clean(options.projectId)}. Nothing was changed.`, 2);
    detail(options.projectId !== undefined
      ? `  Your project: ${nameAndId(project)}, as --project-id says.`
      : `  Your project: n8n's owner's personal project ${nameAndId(project)}, where n8n's command line puts what it imports.`);
    const client = cliClient(commandLine, ownership, redact, clean, clock.now);
    cli = { client, ownership, lastPublish: client.lastPublish, clock };
  }
  if (n8n.plaintext && !options.allowHttp && !cliWay) {
    throw new Stop(`${options.url} is http:// to another machine: the API key would cross the network unencrypted. Use n8n's https:// address, or add --allow-http if this network is yours.`, 2);
  }

  let apiKey = (env.N8N_API_KEY ?? '').trim();
  if (!apiKey && !cliWay) {
    if (!interactive()) throw new Stop(`No API key: set N8N_API_KEY (read -rs N8N_API_KEY && export N8N_API_KEY), or run this in a terminal to be asked. ${WHERE_KEYS}`, 2);
    say(WHERE_KEYS);
    apiKey = await askHidden('n8n API key (not shown): ');
    redactor.add(apiKey);
    if (!apiKey) throw new Stop('No API key given: nothing was changed.', 2);
  }

  let line = (env.RPA_CONNECTION_LINE ?? '').trim() || undefined;
  // A Windows machine is asked about only on a Windows setup: --windows says so. A browser setup, a Site Login's own form
  // and a run again are never asked (a line in RPA_CONNECTION_LINE, or --desktop-runner, needs no question either).
  if (!line && options.windows && interactive()) {
    say(WHERE_LINE);
    line = (await askHidden('Paste the Connection Line, which starts with rpa-runner:// (not shown), or press Enter to skip: ')) || undefined;
    redactor.add(line);
    if (!line) detail('No line given: the Windows machine can be connected later, by running this again with --windows.');
  }
  if (line) {
    try {
      // The node's own parser; its messages never repeat any part of the line.
      redactor.add(parseConnectionLine('runner', line).token);
    } catch (err) {
      throw new Stop(`${(err as Error).message} Nothing was sent to n8n.`, 2);
    }
  }
  if (cliWay && cli) {
    return {
      options, origin: n8n.origin, plaintext: false, client: cli.client, line, browser, browserWithoutToken, control, userId: cli.ownership.owner.id,
      formBase: formBase(env, new URL(n8n.origin).hostname),
      cli: { ownership: cli.ownership, folder: n8nFolderOf(env, process.cwd()), lastPublish: cli.lastPublish, clock: cli.clock, startWait },
    };
  }
  const claims = keyClaims(apiKey);
  return {
    options, origin: n8n.origin, plaintext: n8n.plaintext, client: createClient({ base: n8n.base, apiKey, redact }), ...claims, line, browser, browserWithoutToken, control,
    formBase: formBase(env, new URL(n8n.origin).hostname),
  };
}

/**
 * n8n's own address for its forms, when this command runs where n8n does (it talks to n8n on this machine, as inside
 * n8n's container): N8N_WEBHOOK_URL, n8n's address for webhooks and forms; else WEBHOOK_URL, its older name (n8n 2.45
 * still reads it, and warns); else N8N_EDITOR_BASE_URL. n8n's public API does
 * not tell it. Only an http(s) address without a user, a password, a query or a fragment, ending in "/"; undefined
 * otherwise. Nothing is asked of that address: the form is checked at the address this command reaches n8n at.
 */
function formBase(env: NodeJS.ProcessEnv, reachedHost: string): string | undefined {
  if (!isLoopback(reachedHost)) return undefined;
  for (const value of [env.N8N_WEBHOOK_URL, env.WEBHOOK_URL, env.N8N_EDITOR_BASE_URL]) {
    const text = (value ?? '').trim();
    if (!text) continue;
    const url = URL.canParse(text) ? new URL(text) : undefined;
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) continue;
    return url.href.endsWith('/') ? url.href : `${url.href}/`;
  }
  return undefined;
}

/** n8n answers, the key works, the node is installed (n8n knows its credential types), with the fields used here. */
async function checkN8n({ client, origin }: Inputs, types: { type: string; fields: string[] }[]) {
  let r;
  try {
    r = await client.api('GET', '/workflows?limit=1');
  } catch (err) {
    throw new Stop(`n8n does not answer at ${origin} (${(err as Error).message.replace(/^.* failed: /, '')}). Check that n8n runs and the address is right (--url).`);
  }
  if (r.status === 401 || r.status === 403) throw new Stop(`n8n refused the API key (${client.reason(r)}). ${WHERE_KEYS}`);
  if (r.status === 404) throw new Stop(`${origin} has no n8n public API (${client.reason(r)}). Check the address (--url), and that the API is on (N8N_PUBLIC_API_DISABLED is not true).`);
  if (r.status !== 200) throw new Stop(`n8n answered ${client.reason(r)} at ${origin}. Check the address (--url) and try again.`);
  for (const { type, fields } of types) {
    const schema = await client.api('GET', `/credentials/schema/${type}`);
    if (schema.status === 404) {
      throw new Stop(`The RPA node is not installed in this n8n (it does not know the credential type ${type}). Install the package n8n-nodes-rpa (${INSTALL_DOC}), restart n8n, then run this again.`);
    }
    if (schema.status !== 200) throw new Stop(`Could not read the ${type} credential schema (${client.reason(schema)}). This needs n8n 2.45 or later.`);
    const known = Object.keys(schema.json?.properties ?? {});
    const missing = fields.filter((f) => !known.includes(f));
    if (missing.length) throw new Stop(`The installed RPA node is too old: its ${type} credential has no field ${missing.join(', ')}. Update n8n-nodes-rpa, then run this again.`);
  }
}

const newPassword = () => randomBytes(24).toString('base64url'); // 32 characters

/** A project, credential or workflow as a printed line names it: its name (cleaned) in quotes, then its id. */
const nameAndId = (x: any) => `"${clean(x.name, x.id)}" (id ${clean(x.id)})`;
/** A workflow's node by name (a workflow n8n gave back with its nodes). */
const nodeOf = (workflow: Record<string, any>, name: string) => workflow.nodes.find((n: any) => n.name === name);
/** Writes a workflow back (PUT /workflows/{id}) with this name, nodes and connections, and its settings (formSettings). */
const putWorkflow = (client: Client, w: Record<string, any>, name: unknown, nodes: unknown, connections: unknown) => client.api('PUT', `/workflows/${encodeURIComponent(String(w.id))}`, { name, nodes, connections, settings: formSettings(w.settings) });

/**
 * The address of a workflow's form node: its Form Path (rpa-import, set here) or its webhook id, which comes from n8n,
 * at the address this command reaches n8n at (formUrl), and the address to open (shownUrl): n8n's own when its
 * environment gives it here, else formUrl. Used only when it is a plain id, never printed otherwise.
 */
function formAddress(formNode: any, inputs: Inputs) {
  const webhookId = formPathOf(formNode) || formNode?.webhookId;
  const formUrl = typeof webhookId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(webhookId) ? `${inputs.origin}/form/${webhookId}` : undefined;
  const shownUrl = formUrl && inputs.formBase ? new URL(`form/${webhookId}`, inputs.formBase).href : formUrl;
  return { formUrl, shownUrl };
}

/** Names for one printed line: cleaned, at most eight, then how many more. */
const someNames = (names: string[]) => `${names.slice(0, 8).map((n) => `"${clean(n)}"`).join(', ')}${names.length > 8 ? ` and ${names.length - 8} more` : ''}`;

/**
 * A form to bring up to date: how it differs from this version's template, and for a form RPA 0.1.0 made (made010),
 * what a person changed in it since, as 0.1.0's own template tells it (handChanges010).
 */
interface Update { changes: Changes; made010?: { hand?: Changes; toN8nSignIn: boolean }; since?: Verdict }

/**
 * Where a form this command made stands against what its version shipped (sync.mts judge), with what an update keeps
 * (updatedNodes) not counted as a change.
 */
const formVerdict = (workflow: any): Verdict => judge(workflow, SHIPPED_WORKFLOWS.importForm.id, (t, o) => updatedNodes(o, t), loadTemplate());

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

/**
 * Asks the form's address until it answers as a published form does without a sign-in: 401 (Basic Auth), or a redirect
 * to n8n's sign-in or authorize page (n8n's sign-in). Anything else means the address is not (yet) the form's.
 */
async function waitForForm(url: string, basic: boolean, seconds: number): Promise<{ ready: boolean; status?: string; seconds: number }> {
  const signsIn = (r: Response | undefined) => (basic ? r?.status === 401
    : r?.status === 302 && /\/(signin|[\w-]*oauth[\w-]*\/authorize)\b/.test(r.headers.get('location') ?? ''));
  const start = Date.now();
  let probe: Response | undefined;
  for (let i = 0; i < seconds * 2; i++) {
    if (i) await new Promise((resolve) => setTimeout(resolve, 500));
    probe = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    if (signsIn(probe)) return { ready: true, seconds: Math.max(1, Math.round((Date.now() - start) / 1000)) };
  }
  return { ready: false, status: probe ? `HTTP ${probe.status}` : 'no answer', seconds };
}

/**
 * The way through n8n's command line: n8n answers at the address (where the form is checked), and the RPA node is
 * installed in n8n's folder with the credential types this run writes. n8n's command line does not check a credential's
 * type or fields on import, so this does.
 */
async function checkCli(inputs: Inputs, types: { type: string; fields: string[] }[]) {
  const { folder, startWait } = inputs.cli as NonNullable<Inputs['cli']>;
  // n8n runs here and has its database open (checkSameN8n), so no answer yet is most likely n8n still starting: waited
  // for a little. No answer after that wait: the address is the likelier cause, said as before.
  const { health } = await whileStarting(async (): Promise<{ health?: Response; starting?: boolean }> => {
    const answer = await fetch(`${inputs.origin}/healthz`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    return answer ? { health: answer } : { starting: true };
  }, startWait, say);
  if (health?.status !== 200) throw new Stop(`n8n does not answer at ${inputs.origin} (${health ? `HTTP ${health.status}` : 'no answer'}), where this command checks the form. Check the address (--url). Nothing was changed.`);
  const manifest = join(folder, 'nodes', 'node_modules', 'n8n-nodes-rpa', 'package.json');
  let pkg: any;
  try {
    pkg = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : undefined;
  } catch {
    pkg = undefined;
  }
  if (!pkg) throw new Stop(`The RPA node is not installed in n8n's folder (${join(folder, 'nodes')}). Install the package n8n-nodes-rpa (${INSTALL_DOC}), restart n8n, then run this again. Nothing was changed.`);
  const files: string[] = Array.isArray(pkg?.n8n?.credentials) ? pkg.n8n.credentials : [];
  for (const { type } of types) {
    const file = `${type[0].toUpperCase()}${type.slice(1)}.credentials.js`;
    if (!files.some((f) => String(f).endsWith(`/${file}`))) {
      throw new Stop(`The RPA node installed in n8n (version ${clean(pkg.version)}) has no credential type ${type}. Update n8n-nodes-rpa, restart n8n, then run this again. Nothing was changed.`);
    }
  }
  detail(`  The RPA node in n8n: version ${clean(pkg.version)}.`);
}

async function createWorkflow(client: Client, name: string, nodes: Record<string, any>[], projectId: string | undefined): Promise<Record<string, any>> {
  const t = loadTemplate();
  const r = await client.api('POST', '/workflows', { name, nodes, connections: t.connections, settings: formSettings(t.settings), ...(projectId ? { projectId } : {}) });
  if ((r.status !== 200 && r.status !== 201) || !r.json?.id) throw new Stop(`Could not create the workflow "${name}" (${client.reason(r)}).`);
  return r.json;
}

async function publish(client: Client, id: string, versionId: unknown, name: string, retry?: (r: Awaited<ReturnType<Client['api']>>) => Promise<{ versionId: unknown } | undefined>) {
  const r = await client.api('POST', `/workflows/${encodeURIComponent(id)}/activate`, typeof versionId === 'string' ? { versionId } : undefined);
  if (r.status !== 200 || r.json?.active !== true) {
    // One more try, when the caller can change what n8n refused (a form path another workflow holds).
    const again = retry ? await retry(r) : undefined;
    if (again) return publish(client, id, again.versionId, name);
    throw new Stop(`The workflow "${name}" (id ${id}) is in n8n but not published (${client.reason(r)}). Open it in n8n and click Publish, or run this again.`);
  }
}

/**
 * Says what a new signing key means (for a key the project has: what replacing it loses, and the Run Steps nodes it
 * moves first, planReplace) and goes on only when the person types REPLACE at a terminal.
 */
async function confirmReplace(plan: () => Promise<{ lines: string[]; plan?: ReplacePlan }>): Promise<ReplacePlan | undefined> {
  const what = `A new signing key stops every bot signed with the old one (script_untrusted) until it is approved again, unless RPA Step Verification still holds the old key's public key (an HMAC key: its Legacy HMAC Key): ${LOST_KEY_DOC}`;
  if (!interactive()) throw new Stop(`--replace-signing-key needs you at a terminal, to type REPLACE. ${what} Run it by hand. Nothing was changed.`, 2);
  const planned = await plan();
  say(what);
  for (const line of planned.lines) say(line);
  if ((await ask('Type REPLACE to make a new key, anything else to stop: ')) !== 'REPLACE') throw new Stop('Nothing was changed.');
  return planned.plan;
}

/**
 * The workflow this run uses, from this project's workflows of this run's names (ours), newest first, archived ones left
 * out: one that matches the template and signs people in as asked; else one this command made, or RPA 0.1.0 made
 * (isForm010, whatever its sign-in: 0.1.0's forms all had Basic Auth), that differs from this version's template, with
 * its changes (updating: brought up to date when the person agrees, asked later). Says why one this command made that
 * signs in another way is not used. Stops on one that differs, unless --new-workflow; differs is the first one that does.
 */
async function chooseWorkflow(inputs: Inputs, ours: any[], credentials: any[], home: string | undefined, siteForm: boolean, reportOthers: () => void) {
  const { client, options } = inputs;
  const basic = options.formLogin === 'basic';
  let workflow: Record<string, any> | undefined;
  let differs: { id: string; name: string; why: string; active: boolean; made010: boolean; own?: { json: any; update: Update } } | undefined;
  // One that matches the template but signs people in another way (Basic Auth or n8n's sign-in) is not used.
  let otherLogin: Record<string, any> | undefined;
  for (const w of [...ours].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))) {
    const r = await client.api('GET', `/workflows/${encodeURIComponent(String(w.id))}`);
    if (r.status !== 200 || !Array.isArray(r.json?.nodes)) throw new Stop(`Could not read the workflow "${clean(w.name, w.id)}" (${client.reason(r)}).`);
    // Archived since it was listed: not counted (it cannot be published until someone restores it).
    if (r.json.isArchived === true) continue;
    // Read again, from the workflow itself: it is used only when it still belongs to this project.
    const notMine = ownerProject(r.json, 'workflow') !== home ? 'n8n does not say it belongs to your project' : undefined;
    const credentialWhy = notMine ?? credentialProblem(r.json, credentials, home as string, inputs.profileBots);
    const changes = credentialWhy ? undefined : templateChanges(r.json);
    if (!credentialWhy && !changes) {
      if (formAuthentication(r.json) === FORM_AUTH[options.formLogin]) {
        workflow = r.json;
        break;
      }
      otherLogin ??= r.json;
      continue;
    }
    // One this command made (its name, its project, the template's three nodes, credentials of the project) that
    // differs from this version's template: it may be brought up to date (askUpdate), when it signs in as asked.
    const own = !credentialWhy && changes && isOwnForm(r.json);
    if (own && formAuthentication(r.json) !== FORM_AUTH[options.formLogin]) {
      otherLogin ??= r.json;
      continue;
    }
    // One RPA 0.1.0 made: brought up to date like this command's own, keeping its sign-in; what a person changed in it
    // since is told apart by 0.1.0's own template (handChanges010).
    // Only one that signs people in: a 0.1.0 form whose sign-in was turned off is made fresh, as one of this command's is.
    // Basic Auth (as 0.1.0 made them all) is kept with --form-login basic, or becomes n8n's sign-in as the run asks.
    const auth010 = formAuthentication(r.json);
    const made010 = isForm010(r.json) && (auth010 === FORM_AUTH[options.formLogin] || (auth010 === FORM_AUTH.basic && !basic));
    if (isForm010(r.json) && !made010) {
      otherLogin ??= r.json;
      continue;
    }
    const update: Update | undefined = !credentialWhy && changes && (own || made010)
      ? { changes, ...(made010 ? { made010: { hand: handChanges010(r.json), toN8nSignIn: auth010 !== FORM_AUTH[options.formLogin] } } : { since: formVerdict(r.json) }) } : undefined;
    differs ??= {
      id: String(w.id), name: String(w.name), active: r.json.active === true, made010,
      why: credentialWhy ?? structuralDifference(r.json) ?? "its nodes' settings or connections differ from this version's template",
      ...(update ? { own: { json: r.json, update } } : {}),
    };
  }
  // The form to bring up to date, when the person agrees (asked below, before anything is written).
  let updating: Update | undefined;
  if (!workflow && differs?.own && (!options.newWorkflow || siteForm)) {
    workflow = differs.own.json;
    updating = differs.own.update;
  }
  if (!workflow && otherLogin) {
    const auth = formAuthentication(otherLogin);
    const has = auth === FORM_AUTH.basic ? 'Basic Auth' : auth === FORM_AUTH.n8n ? "n8n's sign-in" : 'no sign-in';
    say(`not used workflow ${nameAndId(otherLogin)}: its form uses ${has}, and this run sets up ${basic ? 'Basic Auth (--form-login basic)' : "n8n's sign-in"}. This run makes a fresh one: unpublish the old one in n8n when you no longer use it.`);
  }
  if (!workflow && differs && !options.newWorkflow) {
    reportOthers();
    const state = differs.active ? 'This run changed nothing: that form is still published at its address.' : 'It is not published, and this run changed nothing.';
    // Only a credential stands in the way of a form this command or RPA 0.1.0 made: never "undo that change" for a
    // change the person did not make.
    const fix = differs.made010 || differs.why.startsWith('a credential') || differs.why.startsWith('n8n does not say')
      ? 'To keep its address, pick credentials of your project on it in n8n, or delete that workflow, and run this again.'
      : 'To keep its address, undo that change in n8n, or delete that workflow, and run this again.';
    const what = differs.made010 ? `was made by RPA 0.1.0, and this run cannot update it: ${differs.why}` : `differs from the template: ${differs.why}`;
    throw new Stop(`The workflow ${nameAndId(differs)} in your project ${what}. ${state} ${fix} --new-workflow makes another form at a new address${options.siteLogin !== undefined ? ", with --site-login a form of that Site Login's own" : ''}.`);
  }
  return { workflow, updating, differs };
}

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
  /** The form's Basic Auth login when this command did not make it (a form RPA 0.1.0 made keeps its own). */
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
  /** The approver this run put on the allowlist (a form it made, or a 0.1.0 form it updated), else undefined. */
  approver?: string;
  /** The agent entry, "RPA: Coding agent access", when this run made or kept it. */
  entry?: { id: string; name: string };
  /** --control: the RPA Control credential and its test. */
  control?: { ref: Ref; test: RunnerTest };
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
  const { workflow, formUrl, shownUrl, shownName, formSays, siteForm, siteRef, formPassword, madeKey, verifyRef, addPublicKey, signingRef, keptLogin, showKey, runnerRef, runnerTest, runners, controls, browserRef, newMachine, approver, codeOn, entry, control } = closing;
  // How the form signs people in: as asked, or as a form RPA 0.1.0 made kept it.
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
    say(`  Signing key: in ${nameAndId(signingRef)}, made earlier and kept in n8n, which does not show it again. A new key (--replace-signing-key) stops every bot signed with this one, unless RPA Step Verification still checks it, until it is approved again.`);
    if (!verifyRef) say(`  No RPA Step Verification: this run makes one only beside a key pair it makes, as n8n never gives a key back. In n8n, make an "${VERIFY.name}" credential with your signing key's public key (npx n8n-nodes-rpa keys rotate makes a key pair; an HMAC (0.2) key goes in its Legacy HMAC Key), then pick it on "${NODE.importSteps}" so the workflows the form hands over check approvals without the signing key.`);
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
  for (const line of controlLines(workflow, handed, controls, runners, Boolean(inputs.control))) say(line);
  if (entry) say(entryLine(entry));
  if (!inputs.cli) say(keyAdvice(inputs.keyExpires));
  // Last, where a reader looks: what to do, then the address alone.
  const where = formUrl && !inputs.formBase ? ' (with the host and port you open n8n with, if they differ)' : '';
  say(`Next: open the address below${where}${basic ? ` and sign in with the user name and password ${keptLogin ? 'of that credential' : 'above'}` : ''}. Upload a bot file (an RPA recording, a UiPath project, a Chrome Recorder export, Playwright code or a step document), name the steps and submit. Then review the steps and approve them.`);
  say(`  Address:    ${shownUrl ?? `open "${shownName}" in n8n, then the node "${NODE.form}", for its production URL`}`);
}

async function run(inputs: Inputs): Promise<number> {
  const { client, options, origin } = inputs;
  const basic = options.formLogin === 'basic';
  shared.basic = basic;
  // --new-workflow --site-login: a form of the Site Login's own, beside the first one, which this run never touches. It
  // has its own name, title and address, and signs with the same RPA Step Signing credential (never a new key).
  const siteForm = options.newWorkflow && options.siteLogin !== undefined;
  const baseName = siteForm ? siteFormName(options.siteLogin as string) : WORKFLOW_NAME;
  const slug = siteForm ? siteSlug(options.siteLogin as string) : '';
  const wantPath = !siteForm ? FORM_PATH : slug ? `${FORM_PATH}-${slug}` : undefined;
  if (inputs.plaintext) {
    warn('WARNING: --allow-http: the API key crosses the network unencrypted.');
  }
  // One address for n8n, or two said once with what each is for: the one this command talks to (inside n8n's container,
  // n8n's own port) and the one to open in the browser (n8n's own address, formBase), which the form's address uses.
  const browserBase = inputs.formBase && inputs.formBase !== `${origin}/` ? inputs.formBase : undefined;
  if (inputs.cli) {
    if (browserBase) detail(`  This command checks the form at ${origin}; in your browser, n8n is at ${browserBase}.`);
  } else {
    detail(browserBase ? `Setting up n8n for RPA. This command talks to n8n at ${origin}; in your browser, n8n is at ${browserBase}.` : `Setting up ${origin} for RPA`);
  }
  await (inputs.cli ? checkCli : checkN8n)(inputs, [
    { type: SIGNING.type, fields: ['keyType', 'keyId', 'privateKey'] },
    { type: VERIFY.type, fields: ['keys'] },
    ...(inputs.line ? [{ type: RUNNER.type, fields: ['connectionLine'] }] : []),
    ...(options.sampleSite ? [{ type: SAMPLE_SITE.type, fields: Object.keys(SAMPLE_SITE.data) }] : []),
    ...(inputs.browser ? [{ type: BROWSER.type, fields: ['mode', 'wsUrl', 'token', 'privateNetwork'] }] : []),
    ...(inputs.control ? [{ type: CONTROL.type, fields: ['url', 'clientKey', 'ca'] }] : []),
  ]);

  const list = await client.listAll('/credentials');
  if (!list.ok) {
    const r = list.response;
    throw new Stop(r.status === 403 || r.status === 404
      ? 'This API key may not list credentials, so this command cannot tell what exists already. Make the API key as the owner or an admin of n8n.'
      : `Could not list the credentials (${client.reason(r)}).`);
  }
  const workflows = await client.listAll('/workflows');
  if (!workflows.ok) throw new Stop(`Could not list the workflows (${client.reason(workflows.response)}).`);

  // The workflows of this run's names: the template's name (or the dated name), or the name up to 0.2.0. A Site Login's
  // own form is found by its name, or by the Site Login's credential id on its node Import steps (the credential may
  // have been renamed since).
  const names = siteForm ? siteFormNames(options.siteLogin as string) : WORKFLOW_NAMES;
  const siteIds = new Set(siteForm ? list.items.filter((c) => c?.type === CREDENTIALS.siteLogin && c?.name === options.siteLogin).map((c) => String(c.id)) : []);
  const carriesSite = (w: any) => startsAsForm(String(w?.name ?? ''))
    && siteIds.has(String(w?.nodes?.find((n: any) => n?.name === NODE.importSteps)?.credentials?.[CREDENTIALS.siteLogin]?.id));
  // The first import form under another name: found by its stamp (a Site Login's own form keeps a name that says so).
  const renamedFirst = (w: any) => !siteForm && !startsAsForm(String(w?.name ?? '')) && stampOf(w)?.id === SHIPPED_WORKFLOWS.importForm.id;
  // An archived workflow is not counted: n8n's API and its command line both list it, with isArchived true.
  const named = workflows.items.filter((w) => w?.isArchived !== true && (names.test(String(w?.name ?? '')) || carriesSite(w) || renamedFirst(w)));

  // The project this run works in. Without --project-id, the key owner's personal project, learned from a workflow that
  // lives there; when none does, it is learned from the workflow this run makes, before any credential is chosen. Through
  // n8n's command line, the personal project that holds these workflows, when the person says it is theirs.
  // --profile enterprise: its two projects, made or reused by name (profile.mts); without n8n's projects, said once.
  const profile = options.profile ? await profileProjects(client, inputs.userId) : undefined;
  if (profile === 'none') say(NO_PROJECTS);
  const projects = profile && profile !== 'none' ? profile : undefined;
  if (projects) inputs.profileBots = projects.bots.id;
  const projectId = projects?.approvals.id ?? options.projectId;
  shared.reuse = options.reuseProject;
  // Through n8n's command line, its owner's personal project, named by n8n's own tables (readInputs): what its import uses
  // by default. A project found holding these names is never taken for this run's: what another project holds goes
  // through the same question as on the API key way.
  const own = inputs.cli?.ownership;
  let home = projectId ?? (own ? own.ownerProject.id : await personalProject(client, workflows.items, inputs.userId));
  if (own) setProject(projectId ? own.projects.get(projectId) : own.ownerProject, home as string, inputs.userId, !projectId);
  else if (projectId) setProject(projects ? { ...projects.approvals, type: 'team' } : await projectOf(client, workflows.items, projectId), projectId, inputs.userId);
  // The profile keeps every credential but the signing key and the form's login in "RPA bots", where the bots run: found
  // there (sideOf) and made there (createIn). Without the profile both are this run's project, as before.
  const bots = projects?.bots.id;
  const botsSide = (spec: { name: string }) => bots !== undefined && spec !== SIGNING && spec !== FORM;
  const sideOf = (spec: { name: string }) => (botsSide(spec) ? bots : home);
  const createIn = (spec: { name: string }) => (botsSide(spec) ? bots : projectId);
  // Every other shipped workflow the project has (RPA: Approve by email, One-time sign-in code, Operations, the examples):
  // brought up to this version when it is an older version's copy, asked about when somebody changed it (sync.mts). With
  // the profile, those of "RPA bots" too.
  await syncShipped({ client, workflows: workflows.items, home }, SYNCED);
  if (bots !== undefined) await syncShipped({ client, workflows: workflows.items, home: bots }, SYNCED);
  // --code-workflow: found by its name before anything is made, as a literal pick (never an expression).
  const code = options.codeWorkflow !== undefined ? codeWorkflowRef(workflows.items, options.codeWorkflow, home) : undefined;
  // The project is not known yet (no workflow tells it): the one of that name is used only when n8n says it is in the
  // API key owner's personal project, as personalProject checks a project. Otherwise nothing is made (fail closed).
  if (code && !home) {
    const r = await client.api('GET', `/workflows/${encodeURIComponent(code.ref.id)}`);
    const project = r.status === 200 ? ownerEntryProject(r.json) : undefined;
    const mine = project?.type === 'personal' && inputs.userId !== undefined && project.creatorId === inputs.userId;
    if (!mine) throw new Stop(`--code-workflow: n8n does not say that "${clean(code.ref.name)}" (id ${clean(code.ref.id)}) is in your own project, so it is not used. Give the name of a One-Time Code Workflow your project owns, or pick it on "${NODE.importSteps}" in n8n. Nothing was changed.`, 2);
  }
  if (code && !code.published) say(`Note: the One-Time Code Workflow "${clean(code.ref.name)}" (id ${clean(code.ref.id)}) is not published: publish it in n8n, or a sign-in that asks for a code stops.`);

  // The workflow: one of this project's that matches the template.
  const ours = home ? named.filter((w) => ownerProject(w, 'workflow') === home) : [];
  // Reported once the project is known (it may be learned from the workflow this run makes).
  const reportOthers = () => { for (const w of named.filter((x) => !ours.includes(x))) leftAlone('workflow', w, '', home); };
  const chosen = await chooseWorkflow(inputs, ours, list.items, home, siteForm, reportOthers);
  let { workflow, updating } = chosen;
  const { differs } = chosen;

  // The credentials found in the project: the signing key and the browser by type (the browser's too without
  // --browser-url: a reused workflow may use it), the others by name.
  // The Site Login (--site-login) is found the same way, and only picked: it must be there.
  const SITE = options.siteLogin !== undefined ? { name: options.siteLogin, type: CREDENTIALS.siteLogin } : undefined;
  // The RPA Desktop Runner: the one --desktop-runner names; else made from the Connection Line; else, when the project
  // has exactly one, that one, whatever its name (n8n names one made by hand "RPA Desktop Runner account"). A Connection
  // Line for one the project has may replace its line (offerLine).
  const DESKTOP = options.desktopRunner !== undefined ? { name: options.desktopRunner, type: RUNNER.type } : undefined;
  // A line for a machine of its own: the credential a second Windows machine gets, named for it (askMachine).
  const MACHINE = inputs.line && !DESKTOP ? { name: machineName(inputs.line), type: RUNNER.type } : undefined;
  const specs = [...(basic ? [FORM] : []), SIGNING, VERIFY, ...(DESKTOP ? [DESKTOP] : inputs.line ? [RUNNER] : []), ...(MACHINE ? [MACHINE] : []), BROWSER, ...(SITE ? [SITE] : []), ...(inputs.control ? [CONTROL] : [])];
  let runners: any[] = [];
  // The project's own RPA Control credentials, for the closing lines only (controlLines): never another project's.
  let controls: any[] = [];
  let found = new Map<string, { mine?: any; others: any[] }>();
  // The project's only RPA Desktop Runner, when it has exactly one and no other is named: found beside `found`.
  let onlyRunner: { mine?: any; others: any[] } | undefined;
  // The RPA Step Signing and the RPA Browser are found by their type, whatever their name (byType); the rest by name.
  const browserOnForm = () => {
    const id = workflow ? nodeOf(workflow, NODE.importSteps)?.credentials?.[BROWSER.type]?.id : undefined;
    return id === undefined || id === null ? undefined : String(id);
  };
  // The project's RPA Step Verification credentials, when it has several and none was picked.
  let verifyNotPicked: string | undefined;
  const findAll = async () => {
    found = new Map();
    verifyNotPicked = undefined;
    for (const spec of specs) {
      if (spec === SIGNING) {
        found.set(spec.name, await byType(list.items, SIGNING, home, {
          named: options.signingKey,
          why: 'Bots signed with one key do not run with another: pick the one your bots were approved with.',
          noPick: (all) => `Your project has several RPA Step Signing credentials, ${all}, and this command does not pick one by guess: bots signed with one key do not run with another. Name the one your bots were approved with: --signing-key "<its name>". Nothing was changed.`,
        }));
      } else if (spec === VERIFY) {
        // RPA Step Verification, by its type: the project's only one; of several none is guessed, and none is made beside them.
        found.set(spec.name, await byType(list.items, VERIFY, sideOf(VERIFY), {
          noPick: (all) => {
            verifyNotPicked = all;
            return undefined;
          },
        }));
      } else if (spec === BROWSER) {
        found.set(spec.name, await byType(list.items, BROWSER, sideOf(BROWSER), {
          preferId: browserOnForm(),
          noPick: (all) => {
            if (inputs.browser || inputs.browserWithoutToken) return `Your project has several RPA Browser credentials, ${all}, and this command does not pick one by guess. Run this at a terminal to pick one, or delete the ones you do not use in n8n. Nothing was changed.`;
            say(`not picked: your project has several RPA Browser credentials, ${all}, and without a terminal this run picks none. Pick one on "${NODE.importSteps}" in n8n.`);
            return undefined;
          },
        }));
      } else if (spec === CONTROL) {
        // RPA Control, by its type as the browser: the project's only one is kept, of several none is guessed.
        found.set(spec.name, await byType(list.items, CONTROL, sideOf(CONTROL), {
          noPick: (all) => `Your project has several RPA Control credentials, ${all}, and this command does not pick one by guess. Run this at a terminal to pick one, or delete the ones you do not use in n8n. Nothing was changed.`,
        }));
      } else if (spec === FORM) {
        // The form's Basic Auth login: this command's "RPA import form", else the one on the form found when the project
        // owns it (a form 0.1.0 made has its own, whatever its name).
        const byName = sameName(list.items, FORM, home);
        const onForm = workflow ? nodeOf(workflow, NODE.form)?.credentials?.httpBasicAuth?.id : undefined;
        const login = byName.mine || onForm === undefined || onForm === null ? undefined : projectCredentials(list.items, FORM.type, home).find((c) => String(c.id) === String(onForm));
        found.set(spec.name, login ? { mine: login, others: byName.others } : byName);
      } else {
        found.set(spec.name, sameName(list.items, spec, sideOf(spec)));
      }
    }
    onlyRunner = undefined;
    controls = projectCredentials(list.items, CONTROL.type, sideOf(CONTROL));
    // The sample site's Site Login is made when the project has none of its name; any other is only picked.
    if (SITE && !options.sampleSite && !found.get(SITE.name)?.mine) throw new Stop(noSiteLogin(SITE.name, list.items, sideOf(SITE)), 2);
    if (DESKTOP && !found.get(DESKTOP.name)?.mine) throw new Stop(noDesktopRunner(DESKTOP.name, list.items, sideOf(DESKTOP)), 2);
    // --browser-url without a token makes no RPA Browser: it needs the project's own, or the token to make one.
    if (inputs.browserWithoutToken !== undefined && !found.get(BROWSER.name)?.mine) {
      throw new Stop(`--browser-url needs the browser service token in RPA_BROWSER_TOKEN (read -rs RPA_BROWSER_TOKEN && export RPA_BROWSER_TOKEN): your project has no RPA Browser credential to use instead, and this run makes one only with the token. Nothing was changed.`, 2);
    }
    if (!inputs.line && !DESKTOP) {
      runners = projectCredentials(list.items, RUNNER.type, sideOf(RUNNER));
      if (runners.length === 1) onlyRunner = { mine: runners[0], others: [] };
    }
  };
  // Everything found, in the order it was found: by name, then the only RPA Desktop Runner.
  const allFound = () => [...found.values(), ...(onlyRunner ? [onlyRunner] : [])];
  // What was found that this run would use, as useFound lists it: the credentials, then the workflow when there is one.
  const foundSet = (w?: Record<string, any>) => [...allFound().filter((f) => f.mine).map((f) => ({ kind: 'credential', name: String(f.mine.name), id: String(f.mine.id) })),
    ...(w ? [{ kind: 'workflow', name: String(w.name), id: String(w.id) }] : [])];
  // A set this run does not use: each credential found is left alone, as one of another project would be.
  const useNoneFound = () => { for (const f of allFound()) { if (f.mine) f.others.push(f.mine); f.mine = undefined; } };
  // The RPA Desktop Runners a new line may be for: the project's own, whatever their names; in a shared project only the
  // one of this command's name, when the person said to use what was found there.
  const lineCandidates = (): Ref[] => (shared.is ? [found.get(RUNNER.name)?.mine].filter(Boolean) : projectCredentials(list.items, RUNNER.type, sideOf(RUNNER)))
    .map((c: any) => ({ id: String(c.id), name: String(c.name) }));
  if (home) await findAll();

  // In a shared project, one answer for what was found there, as a set: all of it is used, or none of it.
  if (home) {
    const set = foundSet(workflow);
    if (!(await useFound(set))) {
      say(`left alone in the shared project: ${set.map((f) => `${f.kind} id ${clean(f.id)}`).join(', ')}. This run makes its own set.`);
      useNoneFound();
      workflow = undefined;
    }
  }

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
    if (!home) {
      made = await createWorkflow(client, workflowName, nodes, projectId);
      halfMade = { client, id: String(made.id) };
      const r = await client.api('GET', `/workflows/${encodeURIComponent(String(made.id))}`);
      home = r.status === 200 ? ownerProject(r.json, 'workflow') : undefined;
      // Made without a projectId, so n8n put it in the key owner's personal project: nothing to ask about there.
      if (home) setProject(ownerEntryProject(r.json), home, inputs.userId, !projectId);
      if (!home) say('Note: n8n does not say which project owns the new workflow, so no credential of the same name is reused: fresh ones are made.');
      // --code-workflow: the project learned now must be the code workflow's own (halfMade is removed on the stop).
      if (code && home !== ownerProject(workflows.items.find((w) => String(w?.id) === code.ref.id), 'workflow')) {
        throw new Stop(`--code-workflow: "${clean(code.ref.name)}" (id ${clean(code.ref.id)}) is not in the project this form would be made in, so it is not used. Nothing was changed.`, 2);
      }
      if (!home && SITE) throw new Stop(`--site-login: n8n does not say which project owns the new workflow, so this run cannot tell that "${clean(SITE.name)}" is yours. Pick it on "${NODE.importSteps}" and "${NODE.signSteps}" in n8n instead.`);
      await findAll();
      if (shared.is && !(await useFound(foundSet()))) useNoneFound();
    }
  }
  reportOthers();

  // The secrets made here are registered at once: from now on no output can print them by mistake.
  let formPassword: string | undefined = basic ? newPassword() : undefined;
  // A key pair: its private key goes into RPA Step Signing only, never into output (each part is registered).
  let madeKey: KeyPair | undefined = newKeyPair(keyIdFor(new Date()));
  redactor.add(formPassword);
  for (const part of privateKeyParts(madeKey.privateKey)) redactor.add(part);
  const of = (spec: { name: string }) => found.get(spec.name) ?? { others: [] };
  if (siteForm) {
    // A second form signs with the key the first one uses: this run never makes another key beside one the project has.
    const keyThere = list.items.find((c) => c?.type === SIGNING.type && (!home || ownerProject(c, 'credential') === home));
    if (!of(SIGNING).mine && keyThere) {
      throw new Stop(`A form for a Site Login signs with the RPA Step Signing key your other forms use, and this run does not use that credential (id ${clean(keyThere.id)}). In a shared project, answer y when asked, or add --reuse-project-credentials. No key or form was made.`);
    }
    if (SITE && !of(SITE).mine && !options.sampleSite) throw new Stop(`A form for the Site Login "${clean(SITE.name)}" needs that credential, and this run does not use what it found in the shared project. Answer y when asked, or add --reuse-project-credentials. Nothing was made.`);
  }

  // The form's login: only with --form-login basic. With n8n's sign-in there is nothing to make.
  let formRef: Ref | undefined;
  if (basic) {
    // A login this command did not make: n8n never shows its user name, so a new password cannot be set here.
    const login = of(FORM).mine;
    if (options.newFormPassword && login && login.name !== FORM.name) throw new Stop(`--new-form-password sets a new password only on the form login this command made, "${FORM.name}". The form uses ${nameAndId(login)}: change its password in n8n. Nothing was changed.`, 2);
    const form = await credential(client, of(FORM), projectId, FORM, () => ({ user: FORM.user, password: formPassword }),
      options.newFormPassword ? 'a new password is set below' : 'its password was made earlier and stays as it is');
    formRef = form.ref;
    if (!form.created) {
      if (options.newFormPassword) await replaceData(client, form.ref, FORM.type, { user: FORM.user, password: formPassword });
      else formPassword = undefined;
    }
  }

  const replaceKey = options.replaceSigningKey;
  const pair = madeKey;
  const signing = await credential(client, of(SIGNING), projectId, SIGNING, () => signingData(pair),
    replaceKey ? 'a new key pair is set below' : 'its key stays as it is');
  if (!signing.created && !replaceKey) madeKey = undefined;
  // RPA Step Verification: the project's own is used and never changed (n8n gives no credential's data back, so its
  // public keys cannot be added to); one is made only beside a key pair made now, holding its public key, and the 0.2
  // key given after REPLACE as its Legacy HMAC Key.
  let verifyRef: Ref | undefined;
  let verifyMade = false;
  let addPublicKey = false;
  if (verifyNotPicked) {
    say(`not picked: your project has several RPA Step Verification credentials, ${verifyNotPicked}, and without a terminal this run picks none. Pick one on "${NODE.importSteps}" in n8n.`);
  } else if (of(VERIFY).mine || madeKey) {
    const verify = await credential(client, of(VERIFY), createIn(VERIFY), VERIFY, () => ({ ...verifyData(pair), ...(legacyKey ? { legacySecretKey: legacyKey } : {}) }), 'its public keys stay as they are');
    verifyRef = verify.ref;
    verifyMade = verify.created;
    addPublicKey = madeKey !== undefined && !verify.created;
  }
  // A key replaced in place: first the Run Steps nodes that hold it get RPA Step Verification; then, from the workflows
  // listed again, no Run Steps node may hold it any more, or the run stops with the key unchanged (no workflow that runs
  // bots ever holds the new private key). Without an RPA Step Verification nothing is moved and the key stays.
  if (!signing.created && replaceKey) {
    const holding = { id: signing.ref.id, name: signing.ref.name };
    if (replacePlan?.holders.length && !verifyRef) throw new Stop(`This run has no RPA Step Verification to put on the Run Steps nodes that hold ${nameAndId(signing.ref)}: pick one at a terminal, or make one, then run this again. Nothing was moved and the key was not replaced.`);
    const moves = replacePlan?.holders.length ? await moveHolders(client, replacePlan) : undefined;
    const unwind = { signing: holding, plan: replacePlan, moves, verify: verifyRef ? { ref: verifyRef, created: verifyMade, type: VERIFY.type } : undefined, legacyKey, pairKeyId: pair.keyId };
    const now = await holdersNow(client, holding);
    if ('unread' in now || now.still.length || moves?.notMoved.size) {
      throw new Stop(await keyNotReplaced(client, unwind, 'unread' in now ? now : { still: stillHolding(now.still, replacePlan, moves) }));
    }
    try {
      await replaceData(client, signing.ref, SIGNING.type, signingData(pair));
    } catch (err) {
      if (!(err instanceof Stop) || (!verifyMade && !moves?.moved.length)) throw err;
      throw new Stop(await keyNotReplaced(client, unwind, { refused: `${err.message.replace(/ Nothing else was changed\.$/, '')}` }));
    }
  }

  // A Windows machine is tested, and reported on at the end, only when this run is given one: a Connection Line, or
  // --desktop-runner. Without either (the answer n, a browser-only setup, a retired machine) nothing is said about one.
  const testsRunner = inputs.line !== undefined || DESKTOP !== undefined || options.windows;
  let runnerRef: Ref | undefined;
  // The Connection Line the runner credential holds, when this run knows it (made or replaced now): what n8n's command
  // line way tests the machine with, as it never reads a credential's values back.
  let runnerLine: string | undefined;
  // A second Windows machine got a credential of its own in this run.
  let newMachine = false;
  const refOf = (c: any): Ref => ({ id: String(c.id), name: String(c.name) });
  if (inputs.line) {
    const line = inputs.line;
    const replaceOn = async (had: Ref, answered = false) => {
      const offered = await offerLine(inputs, had, line, createIn(RUNNER), answered);
      runnerRef = offered.ref;
      runnerLine = offered.replaced;
    };
    const forMachine = MACHINE ? of(MACHINE).mine : undefined;
    if (DESKTOP) {
      // The line is for the RPA Desktop Runner --desktop-runner names.
      const had = of(DESKTOP).mine;
      if (had) await replaceOn(refOf(had));
      else say(`not used credential "${clean(DESKTOP.name)}": this run does not use what it found in the shared project, so no RPA Desktop Runner is set and the line is not used. Pick one on "${NODE.importSteps}" in n8n.`);
    } else if (forMachine) {
      // The credential named for the line's machine: a new line for that machine.
      await replaceOn(refOf(forMachine));
    } else {
      const candidates = lineCandidates();
      if (!candidates.length) {
        runnerRef = (await credential(client, of(RUNNER), createIn(RUNNER), RUNNER, () => ({ connectionLine: line }), '')).ref;
        runnerLine = line;
      } else if (!interactive()) {
        // Never a guess: another machine, or a new line for one the project has, is the person's answer.
        say(`The line for ${new URL(parseConnectionLine('runner', line).url).host} was not used: your project has the RPA Desktop Runner${candidates.length > 1 ? 's' : ''} ${byNameAndId(candidates)}, and without a terminal this run does not ask whether the line is another Windows machine or a new line for ${candidates.length > 1 ? 'one of them' : 'it'}. Run this again at a terminal.`);
        if (candidates.length === 1) runnerRef = candidates[0];
      } else {
        const answer = await askMachine(candidates, line);
        if (answer === 'new') {
          runnerRef = (await credential(client, of(MACHINE as NonNullable<typeof MACHINE>), createIn(RUNNER), MACHINE as NonNullable<typeof MACHINE>, () => ({ connectionLine: line }), '')).ref;
          runnerLine = line;
          newMachine = true;
        } else if (answer) {
          await replaceOn(answer, true);
        } else {
          say('The line was not used: nothing was changed.');
          if (candidates.length === 1) runnerRef = candidates[0];
        }
      }
    }
  } else {
    // Picked by id and name, as n8n listed them: its values are never read.
    const pick = DESKTOP ? of(DESKTOP).mine : onlyRunner?.mine;
    if (pick) {
      runnerRef = { id: String(pick.id), name: String(pick.name) };
      detail(`picked   credential ${nameAndId(pick)}: ${DESKTOP ? 'the RPA Desktop Runner --desktop-runner names' : 'the only RPA Desktop Runner in your project. Not tested: this run tests a Windows machine only when you give its Connection Line or name it with --desktop-runner'}`);
    } else if (DESKTOP || runners.length === 1) {
      // Found in a shared project whose set this run does not use.
      say(`not used credential "${clean(DESKTOP ? DESKTOP.name : runners[0].name)}": this run does not use what it found in the shared project, so no RPA Desktop Runner is set. Pick one on "${NODE.importSteps}" in n8n.`);
    } else if (runners.length > 1) {
      detail(`not picked: your project has ${runners.length} RPA Desktop Runners, ${byNameAndId(runners)}, and this run picks one only by --desktop-runner <name>. Pick one on "${NODE.importSteps}" in n8n, so the workflow the form hands over uses it.`);
    }
  }
  let browserRef: Ref | undefined;
  if (inputs.browser) {
    const { href, token } = inputs.browser;
    const browser = await credential(client, of(BROWSER), createIn(BROWSER), BROWSER, () => browserCredentialData(href, token), 'its address and token change only when you say so at a terminal');
    browserRef = browser.ref;
    // One the project had: kept as it is, said in the normal output, and replaced only when the person says so at a
    // terminal and the new values pass the node's own test (offerBrowser).
    if (!browser.created) await offerBrowser(inputs, browser.ref, inputs.browser, createIn(BROWSER));
  } else if (of(BROWSER).mine) {
    browserRef = { id: String(of(BROWSER).mine.id), name: String(of(BROWSER).mine.name ?? BROWSER.name) };
    if (inputs.browserWithoutToken !== undefined) {
      say(`--browser-url was given without RPA_BROWSER_TOKEN: your project's RPA Browser ${nameAndId(browserRef)} is used as it is. To point it at ${inputs.browserWithoutToken}, change its Endpoint URL and Token in n8n, or set RPA_BROWSER_TOKEN and run this again.`);
    }
  }
  // --control: the RPA Control credential, made or kept, and tested.
  const control = inputs.control ? await setupControl(inputs, of(CONTROL), createIn(CONTROL)) : undefined;
  // The sample site's Site Login, with the sample values, when the project has none of its name (never rewritten). The
  // profile turns on Require Instance Policy in it, as on every secret it makes.
  if (SITE && options.sampleSite && !of(SITE).mine) {
    const made = await credential(client, of(SITE), createIn(SITE), SITE, () => ({ ...SAMPLE_SITE.data, ...(options.profile ? { requireInstancePolicy: true } : {}) }), '');
    found.set(SITE.name, { ...of(SITE), mine: { id: made.ref.id, name: SITE.name } });
  }
  // The Site Login is only picked: by id and name, never its values. In a shared project whose set was not used, it is not.
  const siteMine = SITE ? of(SITE).mine : undefined;
  const siteRef: Ref | undefined = SITE && siteMine ? { id: String(siteMine.id), name: SITE.name } : undefined;
  if (SITE && !siteRef) say(`not used credential "${clean(SITE.name)}": this run does not use what it found in the shared project, so no Site Login is set. Pick one on "${NODE.importSteps}" and "${NODE.signSteps}" in n8n.`);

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
  // The public key of a key pair this run made is shown with --show-signing-key or --replace-signing-key, when the
  // workflow it ends with signs with it. Its private key never is.
  const usesKey = String(workflow.nodes?.find((n: any) => n.name === NODE.signSteps)?.credentials?.[SIGNING.type]?.id) === signing.ref.id;
  const showKey = madeKey !== undefined && usesKey && (options.showSigningKey || options.replaceSigningKey);
  let publishedNow = false;
  if (!workflow.active || updated || filled || renamed) {
    const made = workflow;
    // A form path held by a workflow this API key cannot see: n8n refuses to publish. The form then keeps the address
    // with its webhook id, and the run says why.
    const dropPath = !reused && wantPath !== undefined && formPathOf(nodeOf(made, NODE.form)) === wantPath
      ? async (r: Awaited<ReturnType<Client['api']>>) => {
        if (!/already taken|conflict with one of the webhooks/i.test(client.reason(r))) return undefined;
        const without = made.nodes.map((n: any) => (n.name === NODE.form ? { ...n, parameters: { ...n.parameters, options: Object.fromEntries(Object.entries(n.parameters?.options ?? {}).filter(([k]) => k !== 'path')) } } : n));
        const put = await putWorkflow(client, made, made.name, without, made.connections);
        if (put.status !== 200 || !put.json?.id) return undefined;
        workflow = put.json;
        say(`The form keeps an address with an id, not /form/${wantPath}: n8n says that address is taken (${client.reason(r)}).`);
        return { versionId: put.json.versionId };
      }
      : undefined;
    await publish(client, String(made.id), made.versionId, clean(made.name, made.id), dropPath);
    workflow = workflow as Record<string, any>;
    detail(`published workflow "${clean(workflow.name, workflow.id)}"`);
    publishedNow = true;
  }

  // The form's address, and the address to open (formAddress).
  const { formUrl, shownUrl } = formAddress(nodeOf(workflow, NODE.form), inputs);
  const shownName = clean(workflow.name, workflow.id);
  // n8n registers the form a moment after it publishes the workflow; through n8n's command line, the running n8n
  // takes the publish up on its own cycle, up to about 20 s later (n8n-cli.mts PUBLISH_TAKE_UP_MS).
  if (formUrl && inputs.cli && publishedNow) detail("waiting  for the form to answer: the running n8n takes up to half a minute to notice a publish through its command line");
  const answered = formUrl ? await waitForForm(formUrl, formAuthentication(workflow) === FORM_AUTH.basic, inputs.cli ? 40 : 10) : undefined;
  if (formUrl && answered?.ready && inputs.cli && publishedNow) detail(`answered the form, after ${answered.seconds} s`);
  if (formUrl && !answered?.ready) warn(`Note: the form did not answer as expected at ${formUrl} (${answered?.status ?? 'no answer'}). ${inputs.cli ? 'Check that the n8n at this address is the one that runs here (--url), and its log. ' : ''}In n8n, open "${shownName}", then the node "${NODE.form}", for its production URL.`);
  const ready = formUrl === undefined || answered?.ready === true;
  // Through n8n's command line, a form that already answered keeps answering with its old version until the running
  // n8n takes the publish up: its answer cannot show that the changes are live. The run waits for that before its
  // closing lines (waitForTakeUp), so "ready" holds for the changes too.
  const formSays = ready ? 'The import form is ready' : 'The import form is published, but it did not answer at its address yet';
  // Last, as it may wait a minute for a machine that does not answer: the form is ready by then.
  let runnerTest = runnerRef && testsRunner ? await testRunner(inputs, runnerRef, undefined, runnerLine) : undefined;
  // A failed test, at a terminal: one chance to paste a corrected line now, instead of running the whole command again.
  if (runnerRef && runnerTest?.result === 'failed' && interactive()) {
    const corrected = await correctLine(client, runnerRef, runnerTest);
    if (corrected) runnerTest = await testRunner(inputs, runnerRef, undefined, corrected);
  }

  // The agent entry, beside the first import form (a Site Login's own form leaves it alone): made or brought up to date.
  // A problem with it never undoes the form, which is ready: the run says so and ends well.
  let entry: { id: string; name: string; needsVerify?: boolean } | undefined;
  if (!siteForm) {
    try {
      const e = await setupEntry({
        client, credentials: list.items, workflows: workflows.items, home: bots ?? home, projectId: bots ?? projectId,
        // In "RPA bots" the entry never gets the signing key: without a verify credential, a person picks one there.
        ...(bots ? {} : { signing: signing.ref }), verify: verifyRef, browser: browserRef, site: siteRef, form: workflow,
        allowPrivateNetwork: options.allowPrivateNetwork, ...(code ? { codeWorkflow: code.ref } : {}), approvedSteps: reader,
      });
      entry = e;
      if (e.tookSigning) say(`Took RPA Step Signing "${clean(e.tookSigning.name, e.tookSigning.id)}" (id ${clean(e.tookSigning.id)}) off "${ENTRY_NODE.check}" of the agent entry "${clean(e.name, e.id)}" (id ${clean(e.id)}): a workflow in "${projects?.bots.name ?? ''}" holds no key that can approve.`);
      if (e.renamedFrom) say(`Renamed the agent entry "${clean(e.renamedFrom)}" (id ${clean(e.id)}) to "${clean(e.name)}", its name from this version on.`);
      // What a person set on the entry and the rebuild kept, where it is looser than the template: one line each.
      for (const line of e.kept) say(line);
      // Several approval workflows fit and none was picked: which, and that the person picks one.
      if (e.note) say(e.note);
      // Said in the closing's first line. Made beside a form made now, it has a closing line of its own (Agent entry).
      if (e.changed) record.changed.push(`the agent entry "${e.name}" (${e.changes.join(', ')})`);
      else if (e.made && reused) record.made.push(`the agent entry "${e.name}"`);
    } catch (err) {
      warn(entryFailed(err instanceof Stop ? err.message : clean(redact((err as Error)?.message))));
    }
  }

  // --profile enterprise: the agent entry, in "RPA bots", reads approved steps through RPA: Approved steps, in "RPA
  // approvals": it goes on the reader's list of callers (approved-steps.mts letCallersIn). Never "any workflow".
  if (projects && entry) {
    try {
      const line = await letCallersIn(client, reader, [entry], workflows.items);
      if (line) say(line);
    } catch (err) {
      warn(err instanceof Stop ? err.message : clean(redact((err as Error)?.message)));
    }
  }

  const keptLogin = formRef && formRef.name !== FORM.name ? formRef : undefined;
  const codeOn = code && codeWorkflowOn(workflow) === code.ref.id ? code.ref : undefined;
  // Through n8n's command line, the running n8n serves what this run published (the form, the agent entry, RPA:
  // Approved steps) only once it takes it up on its own cycle: the closing lines wait for that, so that they hold.
  await waitForTakeUp(inputs.cli, say);
  closingLines(inputs, {
    workflow, formUrl, shownUrl, shownName, formSays, siteForm, siteRef, formPassword, madeKey, verifyRef, addPublicKey, signingRef: signing.ref, keptLogin, showKey, runnerRef, runnerTest, runners, controls, browserRef,
    newMachine, approver: !reused || made010 ? approver : undefined, codeOn, ...(entry ? { entry } : {}), ...(control ? { control } : {}),
  });
  // --profile enterprise: the instance policy, then every step outside n8n's API in one list (profile.mts).
  if (options.profile) {
    const policy = profilePolicy({ fingerprint: madeKey?.fingerprint, browserUrl: inputs.browser?.href, controlUrl: inputs.control?.data.url });
    const policyStep = await placePolicy(policy, madeKey?.fingerprint, process.env);
    // What the approval workflows use of the credentials in "RPA bots": shared with "RPA approvals" by the person.
    const share = projects ? [verifyRef, browserRef, control?.ref, runnerRef, siteRef].filter((r): r is Ref => r !== undefined) : [];
    for (const line of leftForYou({ ...(projects ? { projects } : {}), share, ...(projects && entry ? { entry, entryNeedsVerify: entry.needsVerify === true } : {}), policyStep })) say(line);
  }
  return 0;
}

/** A workflow this run made without credentials, until they are set: removed again when the run stops before that. */
let halfMade: { client: Client; id: string } | undefined;
async function removeHalfMade() {
  if (!halfMade) return;
  const { client, id } = halfMade;
  halfMade = undefined;
  const archived = await client.api('POST', `/workflows/${encodeURIComponent(id)}/archive`).catch(() => undefined);
  const removed = archived?.status === 200 ? await client.api('DELETE', `/workflows/${encodeURIComponent(id)}`).catch(() => undefined) : undefined;
  // n8n's command line cannot delete a workflow: the person does, in n8n.
  if (removed?.status !== 200) warn(`The workflow this run started (id ${id}) has no credentials and is not published: delete it in n8n.`);
}

/** Stopped by a signal (Ctrl-C while n8n is asked something): what this run started is removed first, then it exits. */
function onSignals() {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    process.once(signal, () => {
      removeSecretDirs();
      warn('Stopped.');
      Promise.allSettled([removeTrial(), removeBrowserTrial(), removeHalfMade()]).finally(() => process.exit(code));
    });
  }
}

/** Removes, in turn, what this run started and did not finish: a credential that tested new values, a half-made form. */
async function removeStarted() {
  await removeTrial();
  await removeBrowserTrial();
  await removeHalfMade();
}

/** `npx n8n-nodes-rpa setup ...`: the whole command line (cli.mts routes it here), read as it always was. */
async function setupCommand(argv: string[]): Promise<number> {
  process.title = 'n8n-nodes-rpa setup';
  onSignals();
  let options;
  try {
    options = readOptions(argv);
    if (options === 'help') {
      say(USAGE);
      return 0;
    }
    verbose.on = options.verbose;
    const inputs = await readInputs(options, process.env);
    // --alerts: only RPA: Operations. The node must be installed with its RPA Control credential type (List machines).
    if (options.alerts !== undefined) return await setupAlerts(inputs, () => (inputs.cli ? checkCli : checkN8n)(inputs, [{ type: CONTROL.type, fields: ['url', 'clientKey'] }]));
    return await run(inputs);
  } catch (err) {
    // What led to the stop, as --verbose would have shown it, before the reason.
    replayDetails();
    if (err instanceof Stop) {
      warn(err.message);
      await removeStarted();
      return err.code;
    }
    await removeStarted();
    warn(`Setup failed: ${(err as Error)?.message ?? String(err)}`);
    return 1;
  }
}

runCli(process.argv.slice(2), { setup: setupCommand }).then((code) => {
  process.exitCode = code;
});
