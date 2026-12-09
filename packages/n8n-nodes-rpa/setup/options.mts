// The setup command's flags: the usage text, reading and checking them, the names of what it makes, and what a run is
// given (Inputs).
import { parseArgs } from 'node:util';
import { CREDENTIALS } from '../nodes/Playwright/config.js';
import { RPA_CONTROL_CREDENTIAL, RPA_QUEUE_CREDENTIAL } from '../nodes/Playwright/control.js';
import { SHIPPED_WORKFLOWS } from '../nodes/Playwright/shipped-workflows.js';
import { STEP_VERIFY_CREDENTIAL } from '../nodes/Playwright/step-credentials.js';
import type { Client } from './n8n-api.mjs';
import type { Clock, Ownership, StartWait } from './n8n-cli.mjs';
import { redactor, Stop } from './io.mjs';

/**
 * Whether a command-line word holds a secret of RPA Control or RPA Queue (a type prefix such as rpa_ck_, then
 * base64url): a key typed where a file, an address or a name belongs.
 */
const holdsSecret = (word: string) => /rpa_[a-z]{2}_[A-Za-z0-9_-]{16}/.test(word);
const KEY_IN_FLAG = 'An RPA Control secret was given in a flag, where it stays in your shell history and the process list: make a new client key in RPA Control, revoke this one, and put the new one in a file for --control-key-file. Nothing was sent to n8n.';
const QUEUE_KEY_IN_FLAG = 'An RPA Queue secret was given in a flag, where it stays in your shell history and the process list: make a new client key in RPA Queue, revoke this one, and give the new one in RPA_QUEUE_KEY or in a file for --queue-key-file. Nothing was sent to n8n.';
/** A flag of RPA Queue's, alone or with its value after =. */
const queueFlag = (word: string | undefined) => word !== undefined && /^--queue(?:-key-file|-ca-file)?(?:=|$)/.test(word);
/**
 * The sentence for a secret in a flag: RPA Queue's when it is the value of an RPA Queue flag, or when the command line
 * names RPA Queue and not RPA Control; else RPA Control's.
 */
function keyInFlag(argv: string[], at: number): string {
  const ofQueue = queueFlag(argv[at]) || queueFlag(argv[at - 1]) || (argv.some(queueFlag) && !argv.some((w) => /^--control(?:-|=|$)/.test(w)));
  return ofQueue ? QUEUE_KEY_IN_FLAG : KEY_IN_FLAG;
}

const DEFAULT_URL = 'http://localhost:5678';
/** What a usage error ends with: where every option is described, instead of all of them. */
export const HELP_HINT = 'Add --help to see every option.';
export const WORKFLOW_NAME = SHIPPED_WORKFLOWS.importForm.name;

export const FORM = { name: 'RPA import form', type: 'httpBasicAuth', user: 'rpa' };
export const SIGNING = { name: 'RPA Step Signing', type: CREDENTIALS.signing };
/** The public keys Run steps check approvals with: made beside a key pair this command makes. It holds no private key. */
export const VERIFY = { name: 'RPA Step Verification', type: STEP_VERIFY_CREDENTIAL };
export const RUNNER = { name: 'RPA Desktop Runner', type: CREDENTIALS.desktopRunner };
export const BROWSER = { name: 'RPA Browser', type: CREDENTIALS.browser };
export const CONTROL = { name: 'RPA Control', type: RPA_CONTROL_CREDENTIAL };
/** The RPA Queue credential: what the work queue nodes and the RPA Queue Trigger read. */
export const QUEUE = { name: 'RPA Queue', type: RPA_QUEUE_CREDENTIAL };
/** A pool's name as RPA Control takes it (its protocol's name format). */
export const CONTROL_POOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
/**
 * --sample-site: the RPA Site Login of the compose stack's sample site (the sandbox), with the sample values the browser
 * guide lists: its public demo account, its two password pages and the one post its SAP pages make to show a screen. Sample
 * data, never a real secret (sandbox/portal/testing.js SANDBOX; a test pins the two). Only for the sandbox, whose name
 * `sandbox` exists only inside the compose stack: a real site's Site Login is made by a person in n8n.
 */
export const SAMPLE_SITE = {
  name: 'RPA Site Login (sample site)',
  type: CREDENTIALS.siteLogin,
  data: {
    loginUrl: 'http://sandbox:8080/acme/login',
    username: 'summit-ops',
    password: 'demo-password',
    totpSecret: 'JBSWY3DPEHPK3PXP',
    login: 'sandbox:8080/acme/login\nsandbox:8080/acme/mfa',
    readPosts: 'POST sandbox:8080/sap*/bc/gui/sap/its/webgui',
    // A Site Login this command makes lets approvers allow the requests they tick (the field is off by default).
    approversMayAllowRequests: true,
  },
};
// The names of what this command makes: --site-login names a credential it only picks, never one of these.
const OWN_NAMES = [FORM.name, SIGNING.name, VERIFY.name, RUNNER.name, BROWSER.name, CONTROL.name, QUEUE.name];
/** The prompt line that says where the Connection Line comes from (--windows at a terminal). */
export const WHERE_LINE = 'The installer offers the Connection Line at its end. Or, on the Windows machine, in an administrator PowerShell: & "C:\\Program Files\\RPA Runner\\rpa.cmd" connection -ShowTokens';

export const WHERE_KEYS = 'Make an API key in n8n: Settings → n8n API → Create API key (as the owner or an admin), with Scopes All and the shortest expiry, and revoke it when the setup is done.';
/** The stricter key: only the scopes this command uses, as n8n names them under Scopes → Custom. */
const SCOPES = 'workflow:create, workflow:read, workflow:update, workflow:delete, workflow:list, workflow:activate, credential:create, credential:read, credential:update, credential:delete, credential:list, user:read';
/** The options a run with --queue may have beside it and still do only the RPA Queue credential (setup.mts queueOnly). */
export const WITH_QUEUE_ONLY = ['queue', 'queue-key-file', 'queue-ca-file', 'url', 'api-key', 'no-api-key', 'allow-http', 'project-id', 'reuse-project-credentials', 'verbose'];
/**
 * The help's line for browser bots that work a queue, in the compose stack to come: the key queue-key prints goes into
 * RPA_QUEUE_KEY of this command's process, as the README's quick start passes RPA_BROWSER_TOKEN. The queue feeds the
 * browser service, with the stack's four browser sessions at once as its limit on runs at once.
 */
export const QUEUE_EXAMPLE = 'RPA_QUEUE_KEY="$(docker compose exec -T rpa-queue /opt/rpa-queue/entrypoint.sh queue-key invoices --feeds browser --limit 4)" docker compose exec -e RPA_QUEUE_KEY n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --queue https://rpa-queue --queue-ca-file /run/rpa-queue/ca.pem';
export const USAGE = [
  'Usage: npx n8n-nodes-rpa setup [--url <n8n address>] [--approver <email>] [options]',
  '',
  'Sets up n8n for importing a bot: the import form, which opens with your n8n sign-in, the RPA Step Signing credential',
  '(a key pair: Sign steps holds its private key) and the RPA Step Verification credential (its public key, which Run steps',
  `check approvals with), and the workflow "${WORKFLOW_NAME}", published. Run it again at any time: it reuses what is there, fills only what is`,
  'empty on the form it finds (a credential slot, Allow Private Network) and never replaces what is set, and offers to',
  "bring a form it made up to this version's template. An archived workflow is not counted.",
  '',
  "Two ways in. Where n8n runs (inside n8n's container, as n8n's user), it uses n8n's own command line and needs no API key.",
  'Anywhere else, or with --api-key, it uses n8n\'s public API and an API key.',
  '',
  'Most installs:',
  '  Examples, after the way you start this command (the README and the guides show it for each kind of install):',
  '    setup --browser-url ws://browser:3000/ --sample-site          the sample site of the compose stack',
  '    setup --url <n8n address> --browser-url <ws-url> --site-login <name>          a site of your own',
  '    setup --control <url> --control-key-file <file> --control-pool <name>          desktop bots through RPA Control',
  '  Browser bots that work a queue, in the compose stack: the key queue-key makes goes straight into the environment of',
  '  this command, never into a file or a flag:',
  `    ${QUEUE_EXAMPLE}`,
  '',
  `  --url <address>        n8n's address (default ${DEFAULT_URL}). http:// only on this machine.`,
  '  --browser-url <ws-url> the browser service for browser bots: creates the RPA Browser credential, with the token from',
  '                         RPA_BROWSER_TOKEN, and sets it on Import steps. With one your project has, it keeps that one\'s',
  '                         address and token. With an API key, it asks at a terminal whether to replace only those two:',
  '                         tested first, never printed; its mode and other settings stay.',
  '  --browser-fingerprint <sha256>  with a wss:// --browser-url: the SHA-256 fingerprint of the browser service\'s',
  '                         certificate (64 hex digits, colons optional), written to the credential\'s Certificate',
  '                         Fingerprint. n8n then trusts that certificate alone, without its name or chain. Not needed when',
  '                         n8n trusts the certificate\'s authority already.',
  '  --sample-site          for the compose stack\'s sample site: makes the RPA Site Login "RPA Site Login (sample site)" with',
  '                         the sample values of the browser guide, picks it as --site-login does, and turns on Allow Private',
  '                         Network. Only for the sample site: make a real site\'s Site Login in n8n, and give --site-login.',
  '  --site-login <name>    the RPA Site Login of the site your bots open, made in n8n before this runs: picks it by its name',
  '                         on Import steps and Sign steps. It is never made, read or changed here.',
  '                         With --new-workflow: a form of its own for that Site Login, beside the first one, which is not',
  '                         touched. Its name and title name the Site Login, its address is /form/rpa-import-<its name>, and',
  '                         it signs with the same RPA Step Signing key.',
  '  --control <url>        RPA Control, the control service that connects the Windows machines: creates the RPA Control',
  '                         credential with the client key from --control-key-file, and tests it. With one your project',
  '                         has, it keeps that one as it is. https:// with a host name; http:// only for localhost and',
  '                         127.0.0.1.',
  '  --control-key-file <file>  with --control: the file that holds the client key RPA Control made for this n8n',
  '                         (rpa_ck_…). The credential stores it with the --control address, and sends it nowhere else.',
  '                         The key itself never goes in a flag.',
  "  --control-ca-file <file>   with --control: the PEM certificate of the certificate authority that made RPA Control's",
  '                         certificate, when n8n does not trust it already. Then only that authority is trusted for it.',
  '  --control-pool <name>  with --control: the pool your client key was made for (control key create --pools). The form',
  '                         passes RPA Control on to the workflow it hands over, whose desktop bots then run on a free',
  '                         machine of this pool. Without it they still go through RPA Control, with Pool Name to fill',
  '                         in. A form that has a pool keeps it: this only fills an empty one.',
  '  --queue <url>          RPA Queue, the service that holds the work queues: creates the RPA Queue credential with the',
  '                         client key from RPA_QUEUE_KEY or --queue-key-file, and tests it. With one your project has, it',
  '                         keeps that one as it is. https:// with a host name; http:// only for localhost and 127.0.0.1.',
  '                         Beside only --url, --api-key, --no-api-key, --allow-http, --project-id, --reuse-project-credentials',
  '                         and --verbose, it does only that; with --control, --browser-url or another option, the whole setup',
  '                         runs and makes it too.',
  '  --queue-key-file <file>  with --queue, instead of RPA_QUEUE_KEY: the file that holds the client key RPA Queue made for',
  '                         this n8n (rpa_ck_…@host). The key itself never goes in a flag.',
  "  --queue-ca-file <file>   with --queue: the PEM certificate of the certificate authority that made RPA Queue's",
  '                         certificate, when n8n does not trust it already. Then only that authority is trusted for it.',
  '  --windows              connect a Windows machine: asks for its Connection Line at a terminal (not shown as you paste it),',
  '                         and tests the machine. A line for a machine your project has no credential for asks whether it',
  '                         is another machine (a credential of its own) or a new line for one it has.',
  '  --profile enterprise   a new n8n laid out so that the people who edit bots cannot approve them: the projects "RPA',
  '                         approvals" (the form and RPA Step Signing) and "RPA bots" (every other credential this run makes,',
  "                         once, and the coding agent's workflow), made or reused by name. An \"RPA approvals\" there already",
  '                         is reused only when nobody but you is in it; else it stops. Require Instance Policy on a secret it',
  '                         makes; the instance policy (the signing key trusted, approvals required: signing.required)',
  '                         written to RPA_POLICY_FILE when nothing is there yet. It ends with',
  '                         "Left for you": each step outside what n8n\'s API can do, with the value to set and where. Needs',
  '                         the API key way (scopes project:list, project:create, user:list). Without n8n\'s projects it says',
  '                         so and does the rest in your project. Not with --project-id.',
  '',
  'One-off tasks:',
  '  --alerts <email>       set up only "RPA: Operations", which mails alerts about the machines, the approved versions,',
  '                         work queue items in review and failed runs to this address, with the SMTP account of RPA: Approve',
  '                         by email, and also deletes run rows, and rejected or superseded step rows, older than 90 days by',
  '                         default, every day at 3:00 (Retention days in the workflow). Makes it or sets its address, and',
  '                         publishes it. Asks nothing else; give it with --url, --api-key, --no-api-key, --allow-http,',
  '                         --project-id and --verbose only.',
  '  --replace-signing-key  for a signing key that is lost, or a shared key of release 0.2, which no longer signs: make a',
  '                         new key pair in place of the signing key. To rotate a key pair you still have, use the keys',
  '                         commands instead (npx n8n-nodes-rpa keys --help). A bot signed with the old key pair runs only',
  '                         while RPA Step Verification still holds its public key; else approve it again. It asks you to',
  '                         type REPLACE, at a terminal only. Before the new key is written, every Run Steps node that',
  '                         holds the old one gets RPA Step Verification in its place (with an API key only).',
  '  --new-form-password    with --form-login basic: give the form a new password and print it (n8n never shows the old one again).',
  `  --new-workflow         leave a "${WORKFLOW_NAME}" that differs from the template alone and make a fresh one, with the date in its name.`,
  '                         With --site-login: a second form for that Site Login (see --site-login).',
  '',
  'More options:',
  '  --approver <email>     the n8n email address of the person who approves: it goes into the Approver Allowlist of Sign steps.',
  "                         Default: the API key owner's address, when n8n tells it; else it asks.",
  "  --form-login basic     give the form a user name and password (Basic Auth) instead of n8n's sign-in, for approvers",
  '                         without an n8n account. The approver is then the address on the allowlist.',
  '  --signing-key <name>   the RPA Step Signing credential to use when your project has several (bots signed with one key',
  '                         do not run with another). Without it, the only one your project has is used, whatever its name;',
  '                         with several it asks at a terminal, and stops elsewhere.',
  '  --show-signing-key     also print the public key of the key pair this run makes. No private key is ever printed.',
  '  --desktop-runner <name>  the RPA Desktop Runner to pick on Import steps when your project has several. Without it and',
  '                         without a Connection Line, the only one your project has is picked. It is never read. With a',
  '                         Connection Line, it asks at a terminal whether to replace that credential\'s line.',
  '  --allow-private-network  turn on Allow Private Network on Import steps, for a site on this computer or your network.',
  '  --code-workflow <name>   the One-Time Code Workflow, for a site that asks for a code at sign-in (such as "RPA: One-time sign-in',
  '                         code"): a workflow of your project, picked by its name on Import steps → Options → One-Time Code',
  '                         Workflow, so imports and the workflow the form hands over take the code from it, and on the agent',
  '                         entry\'s Try steps and Import for approval. On a form or entry that has another one, it replaces',
  '                         it and says so. Publish it first.',
  '  --api-key              use an n8n API key (asked for, or N8N_API_KEY), also where n8n\'s command line could be used.',
  "  --no-api-key           use n8n's command line only: stop, with the reason, where that is not possible.",
  '  --allow-http           allow http:// to another machine (the API key then crosses the network unencrypted).',
  '  --project-id <id>      the n8n project to work in (default: the API key owner\'s personal project). Only what that',
  '                         project owns is reused.',
  '  --reuse-project-credentials  in a shared project, use the credentials and the workflow of these names found there',
  '                         without asking (anyone in the project could have made them).',
  '  --verbose              print every step: what was found, reused, made, published and tested.',
  '',
  "Secrets never go in flags. The command asks for them, or reads them from the environment (RPA Control's client key: from",
  "the file --control-key-file names; RPA Queue's: from RPA_QUEUE_KEY or the file --queue-key-file names):",
  `  N8N_API_KEY            the n8n API key (the API key way only). ${WHERE_KEYS}`,
  `                         The stricter way, Scopes Custom with only: ${SCOPES}`,
  '  RPA_CONNECTION_LINE    the rpa-runner:// line of a Windows machine (optional, as --windows asks for it): creates the RPA',
  '                         Desktop Runner credential; with one your project has, it asks as --windows says.',
  '  RPA_BROWSER_TOKEN      the browser service token, with --browser-url.',
  '  RPA_QUEUE_KEY          the client key RPA Queue made for this n8n, with --queue (or --queue-key-file, not both).',
].join('\n');

/** The other commands' usage (setup's is USAGE above). None of them reaches n8n. */
export const STEPS_CHECK_USAGE = [
  'Usage: npx n8n-nodes-rpa steps check <file> [--start-url <url>] [--json]',
  '',
  'Checks a step document (such as bot.steps.json, browser or desktop) offline, as Import steps reads it: every problem',
  'with its step, field and level (an error stops the import; a warning is something the import changes), and how far a',
  'try runs the steps (it stops before the first step that submits a form, downloads through a form, types a secret or',
  'may set a new password). The file is only read: nothing is sent anywhere.',
  '',
  '  --start-url <url>      the address the run starts at when the document has no startUrl and does not begin with a goto',
  '                         to an absolute address, as Import steps is given one.',
  '  --json                 print one JSON object (see npx n8n-nodes-rpa help).',
  '',
  'Exit codes: 0 no errors (warnings may be listed), 1 usage, 2 errors in the document, or a file it cannot read.',
].join('\n');
export const EXPLAIN_USAGE = [
  'Usage: npx n8n-nodes-rpa explain <file | -> [--json]',
  '',
  'Explains a failed run of an RPA node, offline: its code and message, the step, what the step looked for and what the',
  'page showed instead, the fix, and who acts on it (agent or person). It reads, from the file or with - standard input:',
  "  - what the n8n MCP's get_workflow_execution returned, with includeData true and nodeNames naming the RPA node",
  '    (truncateData 1 is enough), or the n8n REST API\'s execution read with includeData=true;',
  '  - or the run log rows of playwright_runs that get_data_table_rows returned: it explains the newest failure.',
  "It reads only the RPA node's error fields, never the other fields of an item: those of a bot with many logins hold",
  "each account's password.",
  '',
  '  --json                 print one JSON object (see npx n8n-nodes-rpa help): the explanation is its data.',
  '',
  'Exit codes: 4 a failed run explained, 1 usage, 2 nothing to explain: no RPA node failed, only the status was read (it',
  'prints the call that reads the data), or a file it cannot read.',
].join('\n');
export const GUIDE_USAGE = [
  'Usage: npx n8n-nodes-rpa guide [--skill | --steps | --schema] [--json]',
  '',
  'Prints the guide for coding agents that build RPA bots (AGENTS.md, which the package also ships). Offline.',
  '',
  '  --skill                print the builder skill instead (skills/rpa-bot-builder/SKILL.md in the package).',
  '  --steps                print the step reference instead: every verb, field and rule of a step document',
  '                         (docs/reference/steps.md in the repository).',
  '  --schema               print the step document\'s JSON Schema instead (dist/schema/steps.schema.json in the package).',
  '  --json                 print one JSON object: data.file names the file, data.text holds it.',
].join('\n');
export const HELP_USAGE = ['Usage: npx n8n-nodes-rpa help [<command>] [--json]', '', 'Lists the commands, or prints the usage of one.'].join('\n');
export const WORKFLOW_NEW_USAGE = [
  'Usage: npx n8n-nodes-rpa workflow new --pattern <name> --bot <name> [--format code|json] [--out <file>] [--json]',
  '',
  "Writes a ready-to-fill workflow that runs an approved bot: Workflow SDK code for the n8n MCP's create_workflow_from_code",
  "(the default), or JSON for n8n's Import from File. It runs only approved steps, signs nothing, and holds no secret: each",
  'credential is a placeholder to bind by its id. What is left to fill is listed (data.fill with --json). Nothing is sent.',
  '',
  '  --pattern <name>       one of:',
  '                           one-bot-schedule         one browser bot on a schedule, with a run log',
  '                           many-logins-code-export  one browser bot for many logins in turn, with the One-Time Code',
  '                                                    Workflow, optional exports and each file written to disk',
  '                           desktop-bot              one Windows desktop bot on a schedule',
  '                           bot-with-repair          one browser bot that repairs itself with AI, for approval',
  '                           desktop-bot-with-repair  one Windows desktop bot that repairs itself with AI, for approval',
  '                           queue-add-items          adds one RPA Queue item per row of work, never twice for',
  '                                                    the same reference',
  '                           queue-submit-and-status  takes a request on a webhook, adds it to the queue and answers',
  '                                                    at once; a second webhook answers its status',
  '                           queue-work-items         one desktop bot that works the queue item by item, completes',
  '                                                    each one (done, a business failure or a system failure) and',
  '                                                    tells the requester once it is final',
  '                           queue-work-items-browser one browser bot that works the queue item by item, completes',
  '                                                    each one (done, a business failure or a system failure) and',
  '                                                    tells the requester once it is final',
  "  --bot <name>           the name the bot's steps were imported under (letters and digits of any script, spaces and _ . -).",
  '  --format code|json     Workflow SDK code (the default) or workflow JSON.',
  '  --out <file>           write it to this new file (never over one) instead of printing it.',
  '  --json                 print one JSON object: data.code or data.workflow, and data.fill (see npx n8n-nodes-rpa help).',
].join('\n');
export const WORKFLOW_COPY_ENTRY_USAGE = [
  'Usage: npx n8n-nodes-rpa workflow copy-entry <file | -> --name <name> --site-login-id <id> --site-login-name <name>',
  '                                             [--out <file>] [--json]',
  '',
  "Turns RPA: Coding agent access, as the n8n MCP's get_workflow_details returned it (the file, or - for standard input), into",
  "Workflow SDK code for a copy on another RPA Site Login, for create_workflow_from_code. The copy has every node of the",
  "entry; only its name, the address of Agent request and the Site Login on Try steps, Import for approval and Check the",
  'active version differ. Offline: nothing is sent. It refuses an entry whose Sign Steps node signs.',
  '',
  "  --name <name>          the copy's name, such as \"RPA: Coding agent access (<site>)\".",
  "  --site-login-id <id>   the other site's RPA Site Login, by its id (list_credentials).",
  '  --site-login-name <n>  its name, as list_credentials gives it.',
  '  --out <file>           write the code to this new file (never over one) instead of printing it.',
  '  --json                 print one JSON object: data.code, data.nodes and data.nodeNames (see npx n8n-nodes-rpa help).',
].join('\n');
export const CONTROL_USAGE = [
  'Usage: npx n8n-nodes-rpa control <command> [--admin-url <url>] [--ca-file <file>] [--tls-name <name>]',
  '                                  (--admin-key-file <file> | --admin-key-stdin) [--json]',
  '',
  "An admin's commands, through the admin API of RPA Control, or of RPA Queue for work queues. A person runs them, with",
  "that service's admin key. Each service refuses the other's commands in one sentence.",
  '',
  '  control token --pool <pool> [--uses <n>] [--hours <n>]',
  '                         makes an enrollment token for a pool: 1 to 500 uses (default 1), valid 1 to 168 hours',
  '                         (default 24). It is shown this once.',
  '  control token list     lists the enrollment tokens: id, pool, uses left, expiry, and whether each is active or ended.',
  '                         All that can still be used are listed, then the newest ended ones. It never shows a token.',
  '  control token revoke <id>  ends a token at once (the id is in control token list): no machine can enroll with it.',
  '  control machines       lists the machines: name, pool, status, and whether each is connected; and whether new',
  '                         machines wait for approval.',
  '  control pools          lists each pool with a machine or a waiting run: its active machines, those online and free',
  '                         now, the runs waiting for one of its machines (and how many for one machine), and the',
  '                         longest wait. Where a pool is short of machines.',
  '  control approve <name> lets a pending machine in.',
  '  control release <name> frees the name of a machine (it must enroll again) and drops its connection.',
  '  control revoke <name>  refuses a machine and its key from now on, and drops its connection.',
  '  control key create [--pools <p,…>] [--queues <q,…>] [--name <name>] [--expires <time>]',
  '                         makes a client key for n8n, reaching those pools and queues, at least one of the two (name',
  '                         default n8n; --expires an RFC 3339 time or a date). It is shown this once, as',
  '                         rpa_ck_…@<host>: the Client Key of the RPA Control credential, or the key file of setup --control.',
  '  control key create --audit [--name <name>] [--expires <time>]',
  "                         makes an audit key (name default n8n-audit): it only posts the RPA node's audit events to",
  "                         RPA Control and reaches no pool or queue. Shown once, for the instance policy's",
  '                         audit.clientKeyFile.',
  '  control key create --read-only --pools <p,…> [--name <name>] [--expires <time>]',
  '                         makes a read-only key (name default read-only): it only reads the machines and the',
  '                         capacity of those pools (GET /v1/machines, GET /v1/pools), for a tool that powers machines',
  '                         on and off, and names no queue. Shown once.',
  '  control key list       lists the client keys: id, name, what each reaches, and whether it is active, expired or',
  '                         revoked; for a key with two values, each value with its open connections. It never shows',
  '                         a key.',
  '  control key rotate <id> [--expires <time>]',
  '                         makes a second value of a client key, shown this once. Both values work until you end the',
  '                         old one, so the RPA Control credential in n8n can be changed with no downtime. The new',
  '                         value ends when the key does, unless --expires is given.',
  '  control key revoke <id> [--value <value id>]',
  '                         turns a client key off at once (the id is in control key list): workers that use it are',
  '                         refused, and its connections on the replica that answers are ended. With --value, only that',
  '                         value (as control key rotate and control key list show it) and the connections it opened.',
  '  control queue create <name> --feeds browser|pool:<name> [--limit <n>]',
  '                         makes a work queue in RPA Queue (--admin-url: its admin listener). It feeds the browser',
  '                         service or one Windows pool; the first queue that feeds a thing gives its --limit, the most',
  '                         runs at once (1 to 10000). A client key reaches it once it names it: control key create --queues.',
  '  control feeds list     lists what the queues in RPA Queue feed: each with its most runs at once, its runs in progress,',
  '                         its items ready, its queues, what may run now and, for a Windows pool RPA Queue follows, its',
  '                         machines online.',
  '  control feeds set <browser|pool:name> --limit <n>',
  '                         changes the most runs at once of what the queues feed (1 to 10000). A lower limit stops no',
  '                         run: claims hand out nothing more until fewer are in progress.',
  '  control item resolve <id> --to new|done|failed',
  '                         decides an item in review (the id is in the review mail and List Review Items): new runs it',
  '                         again, so a write that went out may be made twice; done and failed end it.',
  '  control audit          shows the audit outbox: where events are delivered (the host), how many wait and since when,',
  '                         how many were abandoned, and the last delivery and the last delivery error.',
  '',
  '  --admin-url <url>      the admin listener of RPA Control (default http://127.0.0.1:8081). https, or http only to',
  '                         this computer.',
  '  --ca-file <file>       with https: a PEM file trusted for this call instead of the system\'s CAs (a CA, or the',
  '                         certificate the admin listener serves).',
  '  --tls-name <name>      with https: the name the certificate must carry (default the host of --admin-url), such as',
  '                         the public host through a port forward to https://127.0.0.1:<port>.',
  '  --admin-key-file <f>   a file holding the admin key (rpa_ak_…); while the key is changed, two keys on two lines.',
  '  --admin-key-stdin      read the admin key from standard input instead.',
  '  --json                 print one JSON object (see npx n8n-nodes-rpa help).',
  '',
  'A machine, pool, queue or key name is 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit.',
  'A key or token on the command line is refused: give it in a file or on standard input.',
].join('\n');
export const SITE_LOGIN_SHEET_USAGE = [
  'Usage: npx n8n-nodes-rpa site-login sheet [--from <try-result.json>] [--json]',
  '',
  'Prints every field of an RPA Site Login, by the name n8n shows, with what to fill in, for the person who makes it in',
  'n8n. Secrets are only named: the person types them. The file is only read: nothing is sent anywhere.',
  '',
  "  --from <file>          a try's answer from RPA: Coding agent access (its envelope, or the envelope's data): the lines the",
  '                         try found the Site Login needs are added to Pages Where the Password May Be Typed, Sites the',
  '                         Browser May Open and Forms It May Submit. Nothing else in the file is read.',
  '  --json                 print one JSON object: data.fields, each with field, key, secret, value or add, and how.',
].join('\n');

export const MACHINES_USAGE = [
  'Usage: npx n8n-nodes-rpa machines migrate [--apply] --control <url> --control-key-file <file> [--machine "<runner>=<machine>"]… [options]',
  '',
  'Moves workflows that reach a Windows machine directly, with the RPA Desktop Runner credential, to RPA Control: every Run',
  'Steps node that uses the runner directly is switched to Desktop Connection: Through RPA Control, Machine or Pool: One',
  "Machine, with the machine's name, through n8n's API. Without --apply it only lists what it would do.",
  '',
  '  --machine "<runner>=<machine>"  the enrolled machine a runner credential is: the credential\'s name (or id) in n8n, then the',
  "                         machine's name in RPA Control (control machines shows them). Once per credential. A name RPA",
  '                         Control does not list is reported and left alone: it is never guessed.',
  '  --apply                make the switch. A published workflow is published again.',
  '  --control <url>        the address of RPA Control.',
  '  --control-key-file <f> a file holding a client key (rpa_ck_…) of the pools the machines are in: it is only used to read',
  '                         the list of machines, as the node\'s List Machines does. The admin key is never needed.',
  '  --control-ca-file <f>  the PEM certificate of the authority that made RPA Control\'s certificate, if it is your own.',
  '  --control-credential <name>  which RPA Control credential in n8n, by name, when a workflow\'s project has several. Only a credential the',
  '                         workflow\'s project owns or has shared in is used; none is ever shared or moved by this command.',
  `  --url <address>        n8n's address (default ${DEFAULT_URL}). http:// only on this machine.`,
  '  --json                 print one JSON object: data.uses, each with workflow, node, credential, machine and result.',
  '',
  'Exit codes: 0 when every use was switched or none is left (a second --apply with nothing to do is 0 and does not say it',
  'switched), 2 with --apply when a use was not switched (no machine named, NOT ENROLLED, NOT SWITCHED, left alone, FAILED, or',
  'saved but not published), 1 for a usage error. A dry run exits 0.',
  '',
  'The n8n API key (owner or admin; scopes workflow:list, workflow:read, workflow:update, workflow:activate, credential:list;',
  'with --apply also credential:read, to test the credential) goes in N8N_API_KEY. A key or token on the command line is refused. Only Run Steps nodes are changed, and on them only',
  'Desktop Connection, Machine or Pool, Machine Name and the credential; Import Steps nodes, which only pass the runner on, are left.',
].join('\n');

export const KEYS_USAGE = [
  'Usage: npx n8n-nodes-rpa keys <command> [--json]',
  '',
  "The approval keys: a key pair's private key is in RPA Step Signing (on the approval workflows only), its public key in",
  'RPA Step Verification (on every Run Steps). These commands work on files only: nothing is sent to n8n, which never',
  'gives a key back. Each says what it changed and what is still to do by hand in n8n.',
  '',
  '  keys rotate --out <file> [--policy-file <file>]',
  '                         makes a new key pair. Its private key goes only into the new file (readable by this user',
  '                         only, never over a file): paste it into RPA Step Signing, then delete the file. Prints the',
  '                         Key ID, the fingerprint and the public key to add to RPA Step Verification. The policy file',
  '                         is only read, for its audit key.',
  '  keys trust <fingerprint> [--policy-file <file>]',
  '                         adds a key to signing.trustedKeys of the instance policy. To a policy that lists none it adds',
  '                         the first: from then on only the listed keys approve. It also fixes a policy that has',
  '                         signing.required and no trusted key, which is not valid.',
  '  keys retire <fingerprint> [--policy-file <file>]',
  '                         takes an old key out of signing.trustedKeys, once its bots are approved again with the new',
  '                         key: bots still approved only with it stop.',
  '  keys revoke <fingerprint> [--policy-file <file>]',
  '                         takes a key that is no longer secret out of signing.trustedKeys now: every bot approved',
  '                         with it stops until approved again.',
  '',
  '  --policy-file <file>   the instance policy file n8n reads (default: RPA_POLICY_FILE). It is checked before and after,',
  '                         and written again as formatted JSON in one step; n8n reads it again on the next run.',
  '  --json                 print one JSON object (see npx n8n-nodes-rpa help).',
  '',
  "With the policy's audit key, each change is an audit event (key.rotate, key.trust, key.retire, key.revoke) sent to its",
  'receiver, signed with the key in audit.hmacKeyFile, after the change is made. The command waits up to 5 s and says',
  'whether it was audited; it never refuses a change for it.',
  '',
  'A private key is never printed, and never taken on the command line. The last trusted key is never taken out.',
].join('\n');

export const CHECK_LAYOUT_USAGE = [
  'Usage: npx n8n-nodes-rpa check layout [--url <n8n address>] [--fix] [--json]',
  '',
  'Says whether this n8n is laid out so that the people who edit bots cannot approve them, and whether each bot can get',
  'its approved steps: each finding in one sentence,',
  'with what is wrong, where (the workflow, node, credential, project or person, by name) and the one thing to do. It reads',
  "through n8n's API and changes nothing. What n8n's API does not show is listed apart, under Could not check, with what to",
  'look at by hand. It never prints a key, a secret or a credential\'s data: it reads none.',
  '',
  'Findings: a Run Steps node that still holds RPA Step Signing; an approval workflow and bot workflows in one project;',
  'RPA Step Signing in or shared with a project of bots; a person in the approvals project who edits bots; the coding',
  "agent's workflow where it reaches the signing key; an RPA Site Login or RPA Secret Variables with Require Instance",
  'Policy off while an instance policy is in force (read here from RPA_POLICY_FILE or RPA_POLICY, as the node reads it);',
  'an n8n without projects; a copy of RPA: Approved steps outside the approvals project; RPA: Approved steps callable',
  'by any workflow; a workflow that calls RPA: Approved steps and',
  'is not let in (it cannot run); a workflow outside the approvals project, other than the shipped ones, that uses',
  'playwright_steps itself; and an Import Steps node of the import form or the agent entry with no Approved Steps Workflow.',
  '',
  '  --fix                  lists every change, asks once, at a terminal (type CHANGE), then makes them, each read again',
  '                         just before and read back after: on every Run Steps node that holds RPA Step Signing, the RPA',
  "                         Step Verification of the workflow's project in its place (refused when the project has no or",
  "                         several RPA Step Verification, or it does not hold the signing key pair's public key as a",
  '                         This Instance key);',
  '                         and each workflow that calls RPA: Approved steps and is not let in, on its list of callers',
  '                         (This workflow can be called by: the workflows in a list, with every workflow that calls it and',
  '                         was let in before). It never chooses any workflow, never takes a caller off, adds only',
  "                         workflows that call it and never writes a copy's list. A published workflow gets a new",
  '                         version and is published again, as Publish in n8n does.',
  `  --url <address>        n8n's address (default ${DEFAULT_URL}). http:// only on this machine.`,
  '  --json                 print one JSON object: data.findings (code, sentence and where), data.couldNotCheck, data.notes',
  '                         and, with --fix, data.fix.',
  '',
  'Exit codes: 0 no finding, 1 findings (or, with --fix, a listed change that was not made), 2 it could not look (no API',
  'key, n8n refused it or would not list what it reads, a usage error).',
  '',
  'The n8n API key (owner or admin) goes in N8N_API_KEY; scopes workflow:list, workflow:read, credential:list, project:list,',
  "user:list, and credential:read for n8n's own test of the Site Login and Secret Variables credentials; with --fix also",
  'workflow:update and workflow:activate. A key on the command line is refused.',
].join('\n');

/** The commands, in the order help lists them: the name, what it does in one line, and its usage text. */
export const COMMANDS = [
  { name: 'setup', summary: 'sets up n8n for importing a bot (npx n8n-nodes-rpa setup --help for its options).', help: USAGE },
  { name: 'steps check', summary: 'checks a step document offline: every problem with its step, and how far a try runs it.', help: STEPS_CHECK_USAGE },
  { name: 'explain', summary: 'explains a failed run: the RPA error as data, its fix, and who acts on it.', help: EXPLAIN_USAGE },
  { name: 'guide', summary: 'prints the guide for coding agents that build RPA bots, the step reference or the step schema.', help: GUIDE_USAGE },
  { name: 'workflow new', summary: 'writes a ready-to-fill workflow that runs an approved bot, as SDK code or JSON.', help: WORKFLOW_NEW_USAGE },
  { name: 'workflow copy-entry', summary: 'turns the agent entry into SDK code for a copy on another Site Login.', help: WORKFLOW_COPY_ENTRY_USAGE },
  { name: 'site-login sheet', summary: 'prints every RPA Site Login field with what to fill in, from a try result.', help: SITE_LOGIN_SHEET_USAGE },
  { name: 'control', summary: "The admin commands of RPA Control and RPA Queue: enrollment tokens (make, list, revoke), machines, pools, client keys (create, list, rotate, revoke), work queues (create, in RPA Queue) and their limits on runs at once (list, set), items in review (resolve), the audit outbox.", help: CONTROL_USAGE },
  { name: 'machines migrate', summary: 'switches the nodes that use a direct RPA Desktop Runner to RPA Control, by machine name (--apply).', help: MACHINES_USAGE },
  { name: 'keys', summary: 'approval keys: make a key pair (rotate), trust, retire or revoke a key in the instance policy.', help: KEYS_USAGE },
  { name: 'check layout', summary: 'says whether people who edit bots can approve them here and whether each bot can get its approved steps; --fix fixes what it can.', help: CHECK_LAYOUT_USAGE },
  { name: 'help', summary: 'lists the commands, or prints the usage of one.', help: HELP_USAGE },
] as const;

export const CLI_USAGE = [
  'Usage: npx n8n-nodes-rpa <command> [options]',
  '',
  'Commands:',
  ...COMMANDS.map((c) => `  ${c.name.padEnd(21)}  ${c.summary}`),
  '',
  'With --json (every command but setup) it prints one JSON object: {"ok": true, "command": "<name>", "data": {...}}, or',
  '{"ok": false, "command": "<name>", "error": {"code", "message", "fix", "decidedBy": "agent" | "person"}}; a fix decided',
  'by a person is one to ask them for. Exit codes (every command except setup, which keeps its own): 0 ok,',
  '1 usage, 2 problems in the input, 4 a failed run explained (explain). check layout has its own: 0 no finding, 1 findings,',
  '2 it could not look.',
].join('\n');

export interface Options {
  url: string;
  approver?: string;
  /** How the form signs people in: n8n's own sign-in (the default), or a Basic Auth credential made here. */
  formLogin: 'n8n' | 'basic';
  allowHttp: boolean;
  showSigningKey: boolean;
  replaceSigningKey: boolean;
  /** The name of the project's RPA Step Signing credential to use, when it has several. */
  signingKey?: string;
  newFormPassword: boolean;
  browserUrl?: string;
  /** --browser-fingerprint: the SHA-256 fingerprint of the browser service's certificate, with a wss:// --browser-url. */
  browserFingerprint?: string;
  /** --control: RPA Control's address, for the RPA Control credential. */
  control?: string;
  /** --control-key-file: the file that holds RPA Control's client key (never the key itself). */
  controlKeyFile?: string;
  /** --control-ca-file: the PEM certificate of the authority that made RPA Control's certificate. */
  controlCaFile?: string;
  /** --control-pool: the pool the form's handed-over desktop bots go to Through RPA Control. */
  controlPool?: string;
  /** --queue: RPA Queue's address, for the RPA Queue credential. */
  queue?: string;
  /** --queue-key-file: the file that holds RPA Queue's client key, when it is not in RPA_QUEUE_KEY (never the key itself). */
  queueKeyFile?: string;
  /** --queue-ca-file: the PEM certificate of the authority that made RPA Queue's certificate. */
  queueCaFile?: string;
  /** --queue with only the options of WITH_QUEUE_ONLY: the run makes only the RPA Queue credential and tests it (queue.mts). */
  queueOnly: boolean;
  /** The name of an RPA Site Login of the project, picked on Import steps and Sign steps. */
  siteLogin?: string;
  /** --sample-site: the sample site's Site Login is made (or reused) and picked; Allow Private Network is on. */
  sampleSite: boolean;
  /** --windows: a Windows setup: the Connection Line is asked for at a terminal, and the machine tested. */
  windows: boolean;
  /** --verbose: every progress line, not only what a person acts on. */
  verbose: boolean;
  /** The name of an RPA Desktop Runner of the project, picked on Import steps. */
  desktopRunner?: string;
  allowPrivateNetwork: boolean;
  /** --code-workflow: the name of the project's One-Time Code Workflow, picked on Import steps. */
  codeWorkflow?: string;
  projectId?: string;
  newWorkflow: boolean;
  reuseProject: boolean;
  /** --api-key: the API key way, also where n8n's command line could be used. */
  apiKey: boolean;
  /** --no-api-key: n8n's command line only. */
  noApiKey: boolean;
  /** --profile enterprise (profile.mts). */
  profile?: 'enterprise';
  /** --alerts: the address RPA: Operations mails; the run then sets up only that workflow (alerts.mts). */
  alerts?: string;
}

/** The options --alerts runs with: how to reach n8n and in which project, and nothing else. */
const WITH_ALERTS = ['alerts', 'url', 'api-key', 'no-api-key', 'allow-http', 'project-id', 'verbose'];

export function readOptions(argv: string[]): Options | 'help' {
  // Every word, before parsing: a flag given twice keeps only its last value, and a positional is no flag at all.
  const at = argv.findIndex(holdsSecret);
  if (at >= 0) {
    redactor.add(argv[at]);
    throw new Stop(keyInFlag(argv, at), 2);
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        url: { type: 'string' }, approver: { type: 'string' }, 'form-login': { type: 'string' }, 'allow-http': { type: 'boolean' }, 'show-signing-key': { type: 'boolean' },
        'replace-signing-key': { type: 'boolean' }, 'signing-key': { type: 'string' },
        'new-form-password': { type: 'boolean' }, 'browser-url': { type: 'string' }, 'browser-fingerprint': { type: 'string' },
        control: { type: 'string' }, 'control-key-file': { type: 'string' }, 'control-ca-file': { type: 'string' }, 'control-pool': { type: 'string' }, 'project-id': { type: 'string' },
        queue: { type: 'string' }, 'queue-key-file': { type: 'string' }, 'queue-ca-file': { type: 'string' },
        'site-login': { type: 'string' }, 'desktop-runner': { type: 'string' }, 'allow-private-network': { type: 'boolean' }, 'code-workflow': { type: 'string' },
        'new-workflow': { type: 'boolean' }, 'reuse-project-credentials': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
        'api-key': { type: 'boolean' }, 'no-api-key': { type: 'boolean' }, 'sample-site': { type: 'boolean' }, windows: { type: 'boolean' }, verbose: { type: 'boolean' },
        profile: { type: 'string' }, alerts: { type: 'string' },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    // Never echo the arguments: someone may have typed a secret as a flag (--api-key ..., --token ...). Only the flag's
    // name is said, and only when it is one this command knows or looks like a flag; one line, then where help is.
    const text = String((err as Error).message);
    const flag = /'(--?[A-Za-z0-9-]+)/.exec(text)?.[1];
    const what = !flag ? 'Unexpected argument.'
      : /does not take an argument/.test(text) ? `${flag} takes no value.`
      : /argument missing|argument is ambiguous/.test(text) ? `${flag} needs a value.`
      : `Unknown option ${flag}.`;
    throw new Stop(`${what} Secrets go in the environment or the prompts, never in flags. ${HELP_HINT}`, 2);
  }
  const { values, positionals } = parsed;
  if (values.help || positionals[0] === 'help') return 'help';
  if (positionals.length !== 1 || positionals[0] !== 'setup') {
    // Never echoed: --api-key is a switch, and a key typed after it is a positional.
    const keyAfter = values['api-key'] && positionals.length > 1 ? ' --api-key takes no value: the key goes in N8N_API_KEY or the prompt, never in flags.' : '';
    throw new Stop(`${positionals.length ? 'Unknown command.' : 'Say what to do: setup.'}${keyAfter} ${HELP_HINT}`, 2);
  }
  if (values['api-key'] && values['no-api-key']) throw new Stop('Give --api-key or --no-api-key, not both.', 2);
  if (values.alerts !== undefined) {
    if (!EMAIL.test(values.alerts)) throw new Stop('--alerts must be one email address, such as ops@example.com: the alerts of RPA: Operations go there.', 2);
    if (Object.keys(values).some((k) => !WITH_ALERTS.includes(k))) {
      throw new Stop('--alerts runs alone: give it with --url, --api-key, --no-api-key, --allow-http, --project-id and --verbose only.', 2);
    }
  }
  const profile = values.profile;
  if (profile !== undefined && profile !== 'enterprise') throw new Stop('--profile takes one value: enterprise.', 2);
  // The projects are made through n8n's API: its command line cannot make them.
  if (profile && values['no-api-key']) throw new Stop("--profile enterprise makes n8n projects, which only n8n's API can do: leave out --no-api-key.", 2);
  if (profile && values['project-id'] !== undefined) throw new Stop('Give --profile enterprise or --project-id, not both: the profile works in its own projects, "RPA approvals" and "RPA bots".', 2);
  const formLogin = values['form-login'] ?? 'n8n';
  if (formLogin !== 'n8n' && formLogin !== 'basic') throw new Stop("--form-login must be n8n (the default: n8n's own sign-in) or basic (a user name and password).", 2);
  if (values['new-form-password'] && formLogin !== 'basic') throw new Stop("--new-form-password applies only with --form-login basic: with n8n's sign-in the form has no password.", 2);
  const sampleSite = values['sample-site'] === true;
  if (sampleSite && values['site-login'] !== undefined) throw new Stop('Give --sample-site or --site-login, not both: --sample-site picks the sample site\'s own Site Login.', 2);
  const siteLogin = sampleSite ? SAMPLE_SITE.name : values['site-login'];
  // n8n's credential names are 3 to 128 characters. A control character could change what a printed line looks like.
  const badName = (name: string) => !name.trim() || name.length > 128 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name);
  if (siteLogin !== undefined && badName(siteLogin)) {
    throw new Stop('--site-login must be the name of an RPA Site Login as n8n shows it, such as "RPA Site Login account".', 2);
  }
  if (!sampleSite && siteLogin !== undefined && OWN_NAMES.includes(siteLogin)) throw new Stop(`--site-login names a credential this command makes ("${siteLogin}"): give the name of your RPA Site Login.`, 2);
  const desktopRunner = values['desktop-runner'];
  // "RPA Desktop Runner" is allowed: the one an earlier run made from a Connection Line.
  if (desktopRunner !== undefined && (badName(desktopRunner) || (desktopRunner !== RUNNER.name && OWN_NAMES.includes(desktopRunner)))) {
    throw new Stop('--desktop-runner must be the name of an RPA Desktop Runner credential as n8n shows it, such as "RPA Desktop Runner account".', 2);
  }
  const codeWorkflow = values['code-workflow'];
  // A workflow's name, picked as written: never an expression (Import steps refuses one there).
  if (codeWorkflow !== undefined && (badName(codeWorkflow) || codeWorkflow.includes('{{'))) {
    throw new Stop('--code-workflow must be the name of a workflow as n8n shows it, such as "RPA: One-time sign-in code".', 2);
  }
  const signingKey = values['signing-key'];
  // "RPA Step Signing" is allowed: the one an earlier run made.
  if (signingKey !== undefined && (badName(signingKey) || (signingKey !== SIGNING.name && OWN_NAMES.includes(signingKey)))) {
    throw new Stop('--signing-key must be the name of an RPA Step Signing credential as n8n shows it, such as "RPA Step Signing account".', 2);
  }
  // Each needs the other: RPA Control without a key cannot be tested, a key without RPA Control has nowhere to go. The
  // values are never echoed: someone may have typed the key where a file belongs.
  if (values.control !== undefined && values['control-key-file'] === undefined) {
    throw new Stop('--control needs --control-key-file: the file that holds the client key RPA Control made for this n8n.', 2);
  }
  if (values['browser-fingerprint'] !== undefined && values['browser-url'] === undefined) {
    throw new Stop("--browser-fingerprint applies only with --browser-url, the browser service's address.", 2);
  }
  for (const flag of ['control-key-file', 'control-ca-file', 'control-pool'] as const) {
    if (values[flag] !== undefined && values.control === undefined) throw new Stop(`--${flag} applies only with --control, RPA Control's address.`, 2);
  }
  // RPA Queue's key comes from RPA_QUEUE_KEY or from --queue-key-file: which one, and that it is there, is checked where the
  // environment is read (control.mts readQueue).
  for (const flag of ['queue-key-file', 'queue-ca-file'] as const) {
    if (values[flag] !== undefined && values.queue === undefined) throw new Stop(`--${flag} applies only with --queue, RPA Queue's address.`, 2);
  }
  const controlPool = values['control-pool']?.trim();
  // A pool's name as RPA Control takes it: typed into the form as it is, never an expression.
  if (controlPool !== undefined && !CONTROL_POOL.test(controlPool)) {
    throw new Stop('--control-pool must be a pool\'s name as RPA Control names it, such as erp: 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit.', 2);
  }
  return {
    url: values.url ?? DEFAULT_URL,
    approver: values.approver,
    formLogin,
    allowHttp: values['allow-http'] === true,
    showSigningKey: values['show-signing-key'] === true,
    replaceSigningKey: values['replace-signing-key'] === true,
    signingKey,
    newFormPassword: values['new-form-password'] === true,
    browserUrl: values['browser-url'],
    ...(values['browser-fingerprint'] !== undefined ? { browserFingerprint: values['browser-fingerprint'] } : {}),
    control: values.control,
    controlKeyFile: values['control-key-file'],
    controlCaFile: values['control-ca-file'],
    ...(controlPool !== undefined ? { controlPool } : {}),
    ...(values.queue !== undefined ? { queue: values.queue } : {}),
    ...(values['queue-key-file'] !== undefined ? { queueKeyFile: values['queue-key-file'] } : {}),
    ...(values['queue-ca-file'] !== undefined ? { queueCaFile: values['queue-ca-file'] } : {}),
    // Without an option of the form beside it, --queue does only the RPA Queue credential.
    queueOnly: values.queue !== undefined && Object.keys(values).every((k) => WITH_QUEUE_ONLY.includes(k)),
    siteLogin,
    desktopRunner,
    // The sample site is on the stack's own network: --sample-site turns it on, as the guide's command did.
    allowPrivateNetwork: values['allow-private-network'] === true || sampleSite,
    codeWorkflow,
    sampleSite,
    windows: values.windows === true,
    verbose: values.verbose === true,
    projectId: values['project-id'],
    newWorkflow: values['new-workflow'] === true,
    reuseProject: values['reuse-project-credentials'] === true,
    apiKey: values['api-key'] === true || profile !== undefined,
    noApiKey: values['no-api-key'] === true,
    ...(profile ? { profile } : {}),
    ...(values.alerts !== undefined ? { alerts: values.alerts } : {}),
  };
}

export const EMAIL = /^[^\s@,;<>"'{}=]+@[^\s@,;<>"'{}]+\.[^\s@,;<>"'{}]+$/;
export function checkApprover(value: string): string {
  if (!EMAIL.test(value)) throw new Stop('--approver must be one email address, such as you@example.com: it is recorded as the approver of each bot.', 2);
  return value;
}

export interface Inputs {
  options: Options;
  origin: string;
  plaintext: boolean;
  client: Client;
  /** The API key owner's user id, from the key itself; undefined when the key does not say. */
  userId?: string;
  /** When the API key expires (seconds since 1970), from the key itself: null when it never does, undefined when the key does not say. */
  keyExpires?: number | null;
  line?: string;
  browser?: { href: string; token: string; fingerprint?: string };
  /** --browser-url without RPA_BROWSER_TOKEN: the address given. The project's RPA Browser is then used as it is. */
  browserWithoutToken?: string;
  /**
   * --control: the RPA Control credential's fields, checked, RPA Control's address as the closing lines name it, and
   * where the key came from (the words a kept credential's line says it was not used).
   */
  control?: { data: { url: string; clientKey: string; ca?: string }; origin: string; keyFrom: string };
  /** --queue: the RPA Queue credential's fields, checked, and the same as control's. */
  queue?: { data: { url: string; clientKey: string; ca?: string }; origin: string; keyFrom: string };
  /** n8n's own address for its forms, when n8n's environment gives it here (formBase); undefined otherwise. */
  formBase?: string;
  /**
   * The way through n8n's command line: set when this run takes it. lastPublish: when this run last published through
   * it (clock.now()), undefined before its first publish (n8n-cli.mts waitForTakeUp). startWait: the run's wait for an
   * n8n that is still starting (n8n-cli.mts whileStarting), which checkCli shares.
   */
  cli?: { ownership: Ownership; folder: string; lastPublish(): number | undefined; clock: Clock; startWait: StartWait };
  /** --profile enterprise with n8n's projects: the project "RPA bots", where the credentials other than the signing key are. */
  profileBots?: string;
}
