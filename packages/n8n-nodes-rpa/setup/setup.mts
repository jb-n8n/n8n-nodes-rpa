// `npx n8n-nodes-rpa setup`: sets an n8n up for importing a first bot, through n8n's public API. It creates the RPA
// Step Signing credential and (with a Connection Line, asked for with --windows) the RPA Desktop Runner credential,
// imports "RPA: Import and approve a bot" with those set and the approver on the allowlist, and publishes it. Without a
// line it picks the project's RPA Desktop Runner when there is exactly one (or the one --desktop-runner names), by id
// and name only. The Windows machine is tested by the node's own test: n8n runs it (POST /credentials/{id}/test, n8n
// 2.18+, scope credential:read), or on n8n's command line way this command runs the installed node's test here
// (runner.mts). A line for a machine the project has no credential for asks whether it is another machine or a new line
// (askMachine). --control makes the RPA Control credential and tests it (control.mts), --queue the RPA Queue credential
// (alone, only that: queue.mts). --sample-site makes the compose
// stack's sample Site Login. The form opens with n8n's own sign-in; with --form-login basic it gets a Basic Auth login (a
// credential made here) instead. It prints what a person acts on, the form's address last; --verbose prints every step
// (io.mts detail). Node 22+, no dependencies: scripts/build-setup.mjs bundles this file, the modules beside it (io,
// options, ownership, runner, template, n8n-cli), setup/n8n-api.mjs and the Connection Line parser of the node into
// dist/setup.mjs, the package's bin; RPA Control's protocol module stays beside it, in dist/control (control.mts). This
// file keeps what a run reads first (readInputs), the checks of n8n, and the run itself as a sequence of its phases, each
// in a module beside it (run-*.mts).
//
// Secrets: the API key and the Connection Line come from the environment or a prompt that does not echo, never from a
// flag; the browser token and RPA Queue's client key from the environment (the key also from a file). Every line printed passes through the redactor, which knows every secret (also a server error that echoes a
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
// The RPA Step Signing and the RPA Browser are found by their type, whatever their name (n8n names one made by hand
// "RPA Step Signing account"): the project's only one is reused; of several, the one --signing-key names or the person
// picks at a terminal, never a guess (ownership.mts byType). Other credentials are found by this command's names.
//
// It never rewrites what is there on its own: a credential or workflow of its project is reused as it is, and a reused
// workflow must match the template (node names and types, credentials of its project) before it is
// published. Only a flag made for it changes one: --new-form-password (the form's login) and --replace-signing-key,
// which also asks for the word REPLACE at a terminal, because every bot signed with the old key stops until it is
// approved again, unless RPA Step Verification still holds the old key pair's public key; before the new key is
// written, the Run Steps nodes that hold the old one get RPA Step Verification (replace-key.mts). That flag is for a lost
// key, or a shared key of release 0.2, which no longer signs: a key pair is rotated with the keys commands.
// n8n's API never returns a secret, so a second run cannot show a password made earlier.
import { PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConnectionLine } from '../nodes/Playwright/config.js';
import { runCli } from './cli.mjs';
import { ask, askHidden, detail, interactive, redact, redactor, replayDetails, say, Stop, verbose, warn } from './io.mjs';
import {
  clean, type Client, createClient, isLoopback, MIN_BROWSER_TOKEN_LENGTH, parseBrowserFingerprint, parseBrowserUrl, parseN8nUrl,
} from './n8n-api.mjs';
import {
  checkSameN8n, CliError, cliClient, type Clock, createCli, fileClock, findN8n, N8N_STILL_STARTING, n8nFolderOf, removeSecretDirs, type StartWait, systemClock, type Ownership,
  whileStarting,
} from './n8n-cli.mjs';
import {
  checkApprover, CONTROL, type Inputs, type Options, QUEUE, readOptions, SAMPLE_SITE, USAGE, WHERE_KEYS, WHERE_LINE,
} from './options.mjs';
import { keyClaims } from './ownership.mjs';
import type { ReplacePlan } from './replace-key.mjs';
import { removeTrial } from './runner.mjs';
import { setupAlerts } from './alerts.mjs';
import { removeBrowserTrial } from './browser.mjs';
import { readControl, readQueue } from './control.mjs';
import { setupQueue } from './queue.mjs';
import { botCredentials } from './run-bot-credentials.mjs';
import { profileSteps, reportRun } from './run-closing.mjs';
import { makeCredentials } from './run-credentials.mjs';
import { agentEntry } from './run-entry.mjs';
import { decideForm, removeHalfMade, writeForm } from './run-form.mjs';
import { findOurs } from './run-found.mjs';
import { findProject } from './run-project.mjs';
import { publishForm } from './run-publish.mjs';
import { nameAndId } from './run-shared.mjs';
import { startRun } from './run-start.mjs';

const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;
// The docs at this version's tag (guidance.ts PACKAGE_VERSION, pinned to package.json by test/error-catalogue.test.ts).
const DOCS = `https://github.com/jb-n8n/n8n-nodes-rpa/blob/v${PACKAGE_VERSION}/docs`;
const INSTALL_DOC = `${DOCS}/reference/operator.md#install-the-node`;
const LOST_KEY_DOC = `${DOCS}/reference/security.md#if-the-signing-key-is-lost-or-changed`;
const ROTATE_DOC = `${DOCS}/reference/security.md#rotate-the-signing-key`;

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
  for (const s of [env.N8N_API_KEY, env.RPA_CONNECTION_LINE, env.RPA_BROWSER_TOKEN, env.RPA_QUEUE_KEY]) redactor.add(s);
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
    // --browser-fingerprint: checked as the credential's Certificate Fingerprint is, and only for a wss:// address, where
    // the engine checks it on the TLS handshake.
    let fingerprint: string | undefined;
    if (options.browserFingerprint !== undefined) {
      if (new URL(url.href).protocol !== 'wss:') throw new Stop('--browser-fingerprint needs a wss:// --browser-url: the fingerprint is checked on the TLS handshake, and a ws:// address has none.', 2);
      const pin = parseBrowserFingerprint(options.browserFingerprint, '--browser-fingerprint');
      if (pin.problem !== undefined) throw new Stop(pin.problem, 2);
      fingerprint = pin.fingerprint;
    }
    const token = env.RPA_BROWSER_TOKEN ?? '';
    // No token: the project's RPA Browser is used as it is, when it has one (findAll stops when it has none).
    if (!token && fingerprint) throw new Stop('--browser-fingerprint goes into the RPA Browser credential with the address and the token, so it needs the token in RPA_BROWSER_TOKEN too (read -rs RPA_BROWSER_TOKEN && export RPA_BROWSER_TOKEN). Nothing was changed.', 2);
    if (!token) browserWithoutToken = url.href;
    else if (token.length < MIN_BROWSER_TOKEN_LENGTH) throw new Stop(`RPA_BROWSER_TOKEN is shorter than ${MIN_BROWSER_TOKEN_LENGTH} characters: the browser service refuses such a token.`, 2);
    else browser = { href: url.href, token, ...(fingerprint ? { fingerprint } : {}) };
  }
  // --control: RPA Control's address and the client key from its file, checked as the node checks them.
  const control = await readControl(options);
  // --queue: RPA Queue's address and the client key from RPA_QUEUE_KEY or its file, checked the same way.
  const queue = await readQueue(options, env);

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
      options, origin: n8n.origin, plaintext: false, client: cli.client, line, browser, browserWithoutToken, control, queue, userId: cli.ownership.owner.id,
      formBase: formBase(env, new URL(n8n.origin).hostname),
      cli: { ownership: cli.ownership, folder: n8nFolderOf(env, process.cwd()), lastPublish: cli.lastPublish, clock: cli.clock, startWait },
    };
  }
  const claims = keyClaims(apiKey);
  return {
    options, origin: n8n.origin, plaintext: n8n.plaintext, client: createClient({ base: n8n.base, apiKey, redact }), ...claims, line, browser, browserWithoutToken, control, queue,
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

/**
 * Says what a new signing key means (for a key the project has: the Run Steps nodes it moves first, planReplace) and
 * goes on only when the person types REPLACE at a terminal.
 */
async function confirmReplace(plan: () => Promise<{ lines: string[]; plan?: ReplacePlan }>): Promise<ReplacePlan | undefined> {
  const what = `A new signing key stops every bot signed with the old one (script_untrusted) until it is approved again, unless RPA Step Verification still holds the old key pair's public key. This option is for a lost key, or a shared key of release 0.2, which no longer signs: ${LOST_KEY_DOC} To rotate a key pair you still have, use npx n8n-nodes-rpa keys rotate instead: ${ROTATE_DOC}`;
  if (!interactive()) throw new Stop(`--replace-signing-key needs you at a terminal, to type REPLACE. ${what} Run it by hand. Nothing was changed.`, 2);
  const planned = await plan();
  say(what);
  for (const line of planned.lines) say(line);
  if ((await ask('Type REPLACE to make a new key, anything else to stop: ')) !== 'REPLACE') throw new Stop('Nothing was changed.');
  return planned.plan;
}

/**
 * The run, phase by phase (run-*.mts): what the options ask for and the check of n8n, the project and what n8n lists,
 * the form and credentials found, what to do with the form (a form left as it is ends the run here, exit 0), the
 * credentials, the form written and published, the agent entry, the closing lines, and the profile's steps.
 */
async function run(inputs: Inputs): Promise<number> {
  const start = await startRun(inputs, inputs.cli ? checkCli : checkN8n);
  const ctx = await findProject(inputs, start);
  const finds = await findOurs(ctx);
  const decided = await decideForm(ctx, finds, confirmReplace);
  if (typeof decided === 'number') return 0;
  const creds = await makeCredentials(ctx, finds, decided);
  const botCreds = await botCredentials(ctx, finds, creds);
  const written = await writeForm(ctx, finds, decided, creds, botCreds);
  const published = await publishForm(ctx, creds, botCreds, written);
  const entry = await agentEntry(ctx, creds, botCreds, written, published);
  await reportRun(ctx, finds, decided, creds, botCreds, written, published, entry);
  await profileSteps(ctx, creds, botCreds, entry);
  return 0;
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
    // --queue with no option of the form: only the RPA Queue credential, made or kept, and tested.
    if (options.queueOnly) return await setupQueue(inputs, () => (inputs.cli ? checkCli : checkN8n)(inputs, [{ type: QUEUE.type, fields: ['url', 'clientKey', 'ca'] }]));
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
