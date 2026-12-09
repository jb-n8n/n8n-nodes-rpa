// The README, the guides and the reference pages quote the product: these tests keep the quotes true, the facts on the
// page where a reader looks for them, and every relative link working.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONTROL_ERRORS, CONTROL_QUEUE_ITEM_STATUSES, DESKTOP_VERBS, STEP_VERBS, USE_CASE_WORDS } from 'n8n-rpa-engine';
import {
  BROWSER_CERT_NOT_TRUSTED, BROWSER_CERT_NOT_TRUSTED_CDP, BROWSER_FINGERPRINT_INVALID, browserPolicyRequired, BROWSER_FINGERPRINT_MISMATCH, BROWSER_FINGERPRINT_NEEDS_WSS,
  IMPORT_EMPTY, IMPORT_NEEDS_SITE_LOGIN, IMPORT_NOT_ADOPTABLE, IMPORT_PROOF_FAILED, IMPORT_REFUSES_WRITES, IMPORT_UNSUPPORTED_TARGET,
} from 'n8n-rpa-engine';
import { SANDBOX } from 'n8n-rpa-sandbox/testing.js';
import { RpaControlApi } from '../credentials/RpaControlApi.credentials.js';
import { CONTROL_MACHINE_FIELDS } from '../nodes/Playwright/control.js';
import { desktopConnectionProperties } from '../nodes/Playwright/description/runSteps.js';
import { OPERATION_OPTIONS } from '../nodes/Playwright/description/index.js';
import { GUIDANCE } from '../nodes/Playwright/errors.js';
import { COMPLETE_EVERY_ITEM, PAYLOAD_HINT, QUEUE_OPERATION_OPTIONS, SUBMITTED_DEFAULT, SUBMITTED_RULE } from '../nodes/Playwright/description/queues.js';
import { NOT_REPLAYED_EVIDENCE_LINE } from '../nodes/Playwright/format.js';
import { LIST_MACHINES_NEEDS_CONTROL_CREDENTIAL } from '../nodes/Playwright/operations/listMachines.js';
import { MISSING_VARIABLE_HINT } from '../nodes/Playwright/operations/runStepsParams.js';
import { RUN_TABLE_COLUMNS, STEPS_TABLE_COLUMNS } from '../nodes/Playwright/rows.js';
import { MACHINES_USAGE, readOptions } from '../setup/options.mjs';

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

const PAGES = {
  readme: 'README.md',
  // What left the README: the full requirements and install, and every limitation.
  install: 'docs/install/README.md',
  limitations: 'docs/reference/limitations.md',
  browserBot: 'docs/guides/browser-bot.md',
  desktopBot: 'docs/guides/desktop-bot.md',
  recordBot: 'docs/guides/record-a-bot.md',
  moveBot: 'docs/guides/move-a-bot.md',
  longWork: 'docs/guides/long-work.md',
  scaling: 'docs/guides/scaling.md',
  windows: 'docs/install/windows.md',
  rpaQueue: 'docs/install/rpa-queue.md',
  rpaControl: 'docs/install/rpa-control.md',
  rpaControlKubernetes: 'docs/install/rpa-control-kubernetes.md',
  fleet: 'docs/install/windows-fleet.md',
  operations: 'docs/reference/operations.md',
  steps: 'docs/reference/steps.md',
  errors: 'docs/reference/errors.md',
  security: 'docs/reference/security.md',
  operator: 'docs/reference/operator.md',
  instancePolicy: 'docs/reference/instance-policy.md',
  compatibility: 'docs/reference/compatibility.md',
  templates: 'docs/reference/templates.md',
  npm: 'packages/n8n-nodes-rpa/README.md',
} as const;
type Page = keyof typeof PAGES;
const doc = Object.fromEntries(Object.entries(PAGES).map(([k, p]) => [k, read(p)])) as Record<Page, string>;

/** The text under a heading (`## X` or `### X`), up to the next heading of the same or a higher level. */
function section(text: string, heading: string): string {
  const start = text.indexOf(`\n${heading}\n`);
  expect(start, `${heading} exists`).toBeGreaterThan(-1);
  const level = heading.indexOf(' ');
  const rest = text.slice(start + heading.length + 2);
  const end = rest.search(new RegExp(`\\n#{1,${level}} `));
  return end === -1 ? rest : rest.slice(0, end);
}

/** The text outside fenced code blocks. */
const prose = (text: string) => text.replace(/^```[\s\S]*?^```/gm, '');

// Hard-coded (not imported): the docs must say exactly what the node says.
const GOLDEN_MESSAGES = [
  'Could not connect to the browser server at ws://browser:3000/. Is it running? With the compose stack: docker compose up -d browser; on a Windows machine, run & "C:\\Program Files\\RPA Runner\\rpa.cmd" status there in an administrator PowerShell (README: Where the browser runs).',
  'The browser server is version X but this node needs Y. Use image mcr.microsoft.com/playwright:vY.',
  'Chromium not found. Run: npx playwright install chromium',
  'URL must start with http:// or https:// (got "file:").',
  'Blocked: intranet.example resolves to a private network address. Turn on Options → Allow Private Network if this site is on your own network.',
  'Blocked: the page tried to open cdn.other.com, which is not allowed. This run only visits example.com. Add it under Options → Also Allow These Sites if this is expected.',
  'No element found for Visible Text "Sign In" on https://example.com/account after 30 s. Check the spelling or try Find by: Role and Name.',
  'Visible Text "Submit" matches 3 elements. Use a more specific locator; it must match exactly one.',
  'The steps are not signed, or the signature is not valid, and Require Signed Steps is on. To sign a bot again, for example after the signing key changed, open the import form, leave Bot file empty and type the bot\'s name. Its steps may also have been changed in the Data Table after they were approved: read every step on the form before you approve. Steps used without the form: sign them with Sign Steps first.',
  'Expected 120 rows (the page says "120 results") but found 117. Nothing was marked successful.',
  'A previous login of this account on example.com failed (the site refused its username, password or code from its TOTP Secret, or locked it), so no login was tried.',
];
/** The browser guide's setup command: run in the compose stack's n8n container, where the image installs the package. */
const SETUP_IN_STACK = 'RPA_BROWSER_TOKEN="$(sed -n \'s/^BROWSER_TOKEN=//p\' .env)" docker compose exec -e RPA_BROWSER_TOKEN n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --browser-url ws://browser:3000/';
const TOKEN_REFUSED = 'The browser server at ws://browser:3000/ refused the token. Check the Token in the RPA Browser credential.';

describe('the README', () => {
  it('is the way in: what it is and an example first, then its sections in order, at most 280 lines', () => {
    expect(doc.readme.match(/^## .+$/gm)).toEqual([
      'What you can do', 'Quick start', 'How it works', 'Requirements and install', 'Documentation', 'Limitations', 'Security', 'Contributing',
    ].map((h) => `## ${h}`));
    // A landing page: the rest is in the docs pages it links. The Documentation tables, one page a row, are most of it.
    expect(doc.readme.split('\n').length).toBeLessThanOrEqual(280);
    // Before the first section: what it is, in words an outside reader knows, and one steps document as an example.
    const top = doc.readme.slice(0, doc.readme.indexOf('\n## '));
    expect(top).toContain('robotic process automation');
    expect(top).toContain('not an official n8n product');
    expect(top).toContain('```json');
    // Documentation is one table for each reader, in this order, and nothing in the README is joined with a semicolon.
    expect(section(doc.readme, '## Documentation').match(/^### .+$/gm)).toEqual([
      'Build a bot', 'Run the Windows machines', 'Run the platform', 'Review security', 'Reference',
    ].map((h) => `### ${h}`));
    expect(doc.readme).not.toContain(';');
    // The ways in are guides: the first table links each, and AGENTS.md for coding agents.
    const build = section(doc.readme, '### Build a bot');
    for (const way of ['(docs/guides/browser-bot.md)', '(docs/guides/desktop-bot.md)', '(docs/guides/move-a-bot.md)', '(AGENTS.md)']) expect(build, way).toContain(way);
    // The pages that hold what left the README are in its Documentation tables.
    for (const page of ['(docs/install/README.md)', '(docs/reference/limitations.md)']) expect(section(doc.readme, '## Documentation'), page).toContain(page);
    expect(doc.readme).toContain('(AGENTS.md)');
    for (const guide of ['browser-bot', 'desktop-bot', 'move-a-bot', 'record-a-bot', 'long-work', 'scaling']) expect(doc.readme).toContain(`(docs/guides/${guide}.md)`);
    // The front pages name no other RPA product and no agent product: the move-a-bot guide maps Power Automate Desktop.
    for (const [name, text] of [['readme', doc.readme], ['npm', doc.npm], ['architecture', read('docs/architecture.md')]] as const) {
      expect(text.match(/Power Automate|Claude Code|Codex/g) ?? [], name).toEqual([]);
    }
  });

  it('the desktop guide walks the way through RPA Control in short, with the field names n8n shows', () => {
    const way = section(doc.desktopBot, '## In short');
    expect(way).toContain('Get-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile');
    const names = desktopConnectionProperties.flatMap((p) => [p.displayName, ...((p.options ?? []) as { name: string }[]).map((o) => o.name)]);
    for (const text of ['Desktop Connection', 'Through RPA Control', 'Machine or Pool', 'A Pool', 'Pool Name']) {
      expect(names, text).toContain(text);
      expect(way, text).toContain(`**${text}**`);
    }
  });

  it('the npm README lists every operation and credential the node has, the trigger, and the fields of Through RPA Control', () => {
    const operations = section(doc.npm, '## Operations');
    for (const o of OPERATION_OPTIONS) expect(operations, o.name).toContain(`| **${o.name}** |`);
    expect(operations).toContain('**RPA Queue Trigger**');
    const credentials = readdirSync(new URL('packages/n8n-nodes-rpa/credentials/', root)).filter((f) => f.endsWith('.credentials.ts'))
      .map((f) => /displayName = '([^']+)';/.exec(read(`packages/n8n-nodes-rpa/credentials/${f}`))?.[1] ?? f);
    expect(credentials).toHaveLength(9);
    for (const c of credentials) expect(section(doc.npm, '## Credentials'), c).toContain(`| **${c}** |`);
    const control = section(doc.npm, '## Through RPA Control');
    for (const p of desktopConnectionProperties.filter((x) => x.name !== 'oneSessionForAllItems')) {
      expect(control, p.displayName).toContain(`**${p.displayName}**`);
      for (const o of (p.options ?? []) as { name: string }[]) expect(control, o.name).toContain(`**${o.name}**`);
    }
  });

  it('keeps "Where the browser runs", which the node\'s messages name: the README links it, the install page holds it', () => {
    expect(section(doc.readme, '## Requirements and install')).toContain('[Where the browser runs](docs/install/README.md#where-the-browser-runs)');
    const s = section(doc.install, '## Where the browser runs');
    for (const text of ['docker compose up -d browser', 'rpa status', '(../reference/operator.md#where-the-browser-runs)']) expect(s, text).toContain(text);
    expect(section(doc.operator, '## Where the browser runs')).toContain('**If n8n cannot connect**, start the compose stack\'s browser with `docker compose up -d browser`');
    expect(doc.errors).toContain('([Where the browser runs](../install/README.md#where-the-browser-runs))');
  });

  it('names the release of each part, and the setup command at the node\'s version', () => {
    // The README's version note names the release of each part; the install page installs each.
    const note = doc.readme.slice(0, doc.readme.indexOf('\n## '));
    for (const text of ['**Version 0.4.0**', '`n8n-nodes-rpa`', 'ghcr.io/jb-n8n/rpa-browser:0.4.0', 'ghcr.io/jb-n8n/rpa-queue:0.4.0', 'ghcr.io/jb-n8n/rpa-control:0.4.0', '`desktop-v0.4.0`']) expect(note, text).toContain(text);
    expect(section(doc.readme, '## Requirements and install')).toContain('[Install](docs/install/README.md)');
    const install = section(doc.install, '## Install the parts');
    for (const text of ['`n8n-nodes-rpa`', 'npx n8n-nodes-rpa@0.4.0 setup --url <n8n address>', '/home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup',
      'ghcr.io/jb-n8n/rpa-browser:0.4.0', '`browser-v0.4.0`', '`desktop-v0.4.0`', 'Get-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile', 'gh attestation verify',
      'ghcr.io/jb-n8n/rpa-control:0.4.0', 'docker compose --profile control up --build -d', '(windows.md#6-connect-n8n)']) expect(install, text).toContain(text);
    for (const text of ['npx n8n-nodes-rpa@0.4.0', 'ghcr.io/jb-n8n/rpa-browser:0.4.0', '`browser-v0.4.0`', '`desktop-v0.4.0`']) expect(doc.npm, text).toContain(text);
    // The Quick start is ./quickstart.sh, which runs the browser guide's setup command as written there, with the token
    // from the last BROWSER_TOKEN line of .env, the one Compose reads.
    expect(section(doc.readme, '## Quick start')).toContain('```bash\ngit clone https://github.com/jb-n8n/n8n-nodes-rpa && cd n8n-nodes-rpa\n./quickstart.sh\n```');
    expect(read('quickstart.sh')).toContain(`RPA_BROWSER_TOKEN="$(env_value BROWSER_TOKEN)"${SETUP_IN_STACK.slice(SETUP_IN_STACK.indexOf(' docker compose exec '))} --sample-site`);
    expect(doc.readme).toContain('[security reference](docs/reference/security.md)');
  });

  it('counts the operations the node has, as the operations reference does', () => {
    expect(OPERATION_OPTIONS).toHaveLength(17);
    expect(doc.readme).toContain('nine credentials, seventeen operations and the RPA Queue Trigger');
    expect(doc.operations).toContain('The **RPA** node has seventeen operations.');
  });
  it('counts nine credentials', () => {
    expect(doc.readme).toContain('nine credentials');
    expect(readdirSync(new URL('packages/n8n-nodes-rpa/credentials/', root)).filter((f) => f.endsWith('.credentials.ts'))).toHaveLength(9);
  });

  it('says that approval is a default and what makes it a rule, and names no shared-key approval, which no longer runs', () => {
    const top = doc.readme.slice(0, doc.readme.indexOf('\n## Quick start'));
    // Not "a bot runs only approved steps": a workflow editor can turn the check off unless the instance policy requires it.
    expect(top).toContain('That check is on by default, and an [instance policy](docs/reference/instance-policy.md) can require');
    expect(top).not.toMatch(/runs only steps that a person/);
    const short = section(doc.readme, '## Limitations');
    expect(short).toContain('`signing.required`');
    expect(short).toContain('(docs/reference/instance-policy.md#the-keys)');
    expect(short).toContain('[All limitations](docs/reference/limitations.md)');
    // The four an evaluator needs first stay in the README; the limitations page holds all eleven.
    for (const text of ['**Self-hosted n8n', '**Approval is a default, and a policy makes it a rule.**', '**Windows apps:**', '**The Windows package is not code-signed.**']) {
      expect(short, text).toContain(text);
    }
    const limits = doc.limitations;
    expect(limits.match(/^- \*\*/gm)).toHaveLength(11);
    expect(limits).toContain('`signing.required`');
    expect(limits).toContain('(instance-policy.md#the-keys)');
    // Only key-pair approvals run (the engine refuses every other signature), so no page gives shared-key approvals a last day.
    expect(read('packages/engine/src/lane/trust.ts')).not.toContain('ACCEPT_HMAC_UNTIL');
    expect(limits).not.toMatch(/HMAC|2027-06-30/);
    // The agent limit names what it takes, as the security reference does: another member and a project that member cannot open.
    expect(limits).toContain('keep the signing key and the\n  approval workflows in a project that member cannot open');
  });

  it('uses no use-case words, nor do the pages that hold what left it', () => {
    // `sandbox/portal` and `THIRD-PARTY-NOTICES.md` are names of files in the repo, not UI text.
    for (const name of ['readme', 'install', 'limitations'] as const) {
      expect(doc[name].replaceAll('sandbox/portal', 'sandbox/site').replaceAll('THIRD-PARTY-NOTICES.md', 'THIRD-PARTY.md').match(new RegExp(USE_CASE_WORDS.source, 'gi')) ?? [], name).toEqual([]);
    }
  });
});

describe('every page', () => {
  it('names Playwright only where it means Playwright itself', () => {
    const keep = ['playwright_steps', 'playwright_runs', 'toema/n8n-playwright', 'mcr.microsoft.com/playwright:v', 'npx playwright install chromium', 'npx playwright codegen',
      'npx playwright@1.63.0', 'playwright@1.63.0', 'playwright-core', 'playwright run-server', 'playwrightGuard', 'Playwright code', 'Playwright Code', 'Playwright recorder',
      'Playwright protocol', 'Playwright server', 'Playwright version', 'Playwright 1.63', 'Playwright trace', 'Playwright\'s', 'Recorder or Playwright'];
    for (const name of ['readme', 'install', 'limitations', 'browserBot', 'desktopBot', 'recordBot', 'moveBot', 'longWork', 'scaling', 'windows', 'rpaQueue', 'rpaControl', 'rpaControlKubernetes', 'npm'] as const) {
      let rest = doc[name];
      for (const k of keep) rest = rest.replaceAll(k, '');
      expect(rest.match(/^.*playwright.*$/gim) ?? [], name).toEqual([]);
    }
  });

  it('follows the plain-words rules: no em dash, none of the banned words, no promises', () => {
    for (const name of Object.keys(PAGES) as Page[]) {
      const text = prose(doc[name]);
      expect(text, `${name}: em dash`).not.toContain('—');
      expect(text.match(/\b(simply|just|easy|seamless(ly)?|robust|leverage|guarantees?|ensures?)\b/gi) ?? [], name).toEqual([]);
      expect(text, name).not.toMatch(/proposal/i);
      // 0.2.0 is published: no page says a part is still to come.
      expect(text, name).not.toMatch(/not released yet|until 0\.2\.0|not published yet/i);
    }
  });

  it('names only repository files that exist', () => {
    const paths = new Set<string>();
    for (const text of Object.values(doc)) {
      for (const m of text.matchAll(/`((?:packages|docker|sandbox|docs|deploy|images|desktop)\/[A-Za-z0-9_./-]+|docker-compose(?:\.dev|\.queue)?\.yml|\.env\.example)`/g)) paths.add(m[1]);
    }
    expect(paths.size).toBeGreaterThan(10);
    for (const p of paths) expect(existsSync(new URL(p, root)), p).toBe(true);
  });

  it('every relative link resolves, to a file and to a heading', () => {
    const files = ['README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md', 'desktop/README.md', 'packages/n8n-nodes-rpa/README.md',
      ...['docs', 'docs/guides', 'docs/reference', 'docs/install', 'docs/deploy', 'docs/onboarding']
        .flatMap((d) => readdirSync(new URL(`${d}/`, root)).filter((f) => f.endsWith('.md')).map((f) => `${d}/${f}`))];
    // GitHub's heading anchors: lower case, punctuation removed, spaces as hyphens, a repeat gets -1, -2.
    const anchors = (path: string) => {
      const seen = new Map<string, number>();
      return prose(read(path)).split('\n').filter((l) => /^#{1,6} /.test(l)).map((l) => {
        const base = l.replace(/^#+ /, '').trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        return n ? `${base}-${n}` : base;
      });
    };
    let checked = 0;
    for (const file of files) {
      for (const m of prose(read(file)).matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = m[1];
        if (/^(https?:|mailto:)/.test(target)) continue;
        const [path, anchor] = target.split('#');
        const resolved = path ? new URL(path, new URL(file, root)) : new URL(file, root);
        expect(existsSync(resolved), `${file}: ${target}`).toBe(true);
        if (anchor && resolved.pathname.endsWith('.md')) {
          expect(anchors(decodeURIComponent(resolved.pathname.slice(new URL(root).pathname.length))), `${file}: ${target}`).toContain(anchor);
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });
});

describe('the browser bot guide', () => {
  it('gets a person to a first bot through the import form: one-command start, the setup command, the sample, approve, run', () => {
    for (const text of [
      'openssl rand -hex 32', 'BROWSER_TOKEN', 'docker compose up --build -d', 'docker compose up -d browser', 'http://localhost:5678', 'http://localhost:8025',
      `${SETUP_IN_STACK} --sample-site`, 'The import form is ready.', "no API key", 'Update this form to this version? (y/N)',
      '+ → New credential → RPA Site Login', '--new-workflow --site-login "RPA Site Login account"', 'Private network: on.', 'docs/samples/sandbox-line-items.steps.json', '**Allow access**',
      'Approved and signed: sandbox-line-items version 1 is now the version that runs under that name.', 'sandbox-line-items.workflow.json',
      'packages/n8n-nodes-rpa/templates/example-hello-world.json', 'docker-compose.dev.yml', 'SKU-1001', 'Private Network Endpoint', TOKEN_REFUSED, 'Mismatching encryption keys',
      './quickstart.sh', 'n8n-owner-login.txt', 'RPA_OWNER_EMAIL',
    ]) expect(doc.browserBot, text).toContain(text);
  });

  it('starts with ./quickstart.sh, keeps the way by hand, and writes the browser token alone: n8n makes its own encryption key', () => {
    // The README's Quick start: the script, and what it makes, in words.
    const quick = section(doc.readme, '## Quick start');
    for (const text of ['./quickstart.sh', 'one random value, the browser token', '`n8n-owner-login.txt`', 'runs the setup command']) {
      expect(quick, text).toContain(text);
    }
    // The guides keep the way by hand: one line for the browser token, with its own openssl rand, under umask 077 and
    // mode 600. The browser guide says where n8n keeps its own key and that setting one is optional.
    const byHand = `grep -qs '^BROWSER_TOKEN=.' .env || (umask 077 && echo "BROWSER_TOKEN=$(openssl rand -hex 32)" >> .env && chmod 600 .env)`;
    for (const name of ['browserBot', 'rpaControl'] as const) expect(doc[name], name).toContain(`\n${byHand}\n`);
    const start = section(doc.browserBot, '## 1. Start n8n and the browser');
    expect(start).toContain('```bash\n./quickstart.sh\n```');
    expect(start).toContain('docker compose up --build -d');
    for (const text of ['n8n makes its own on its first start', 'keeps it in the `n8n_data` volume', 'as sensitive as the\nkey', 'is optional', 'Queue mode (`docker-compose.queue.yml`) needs']) {
      expect(start, text).toContain(text);
    }
    expect(start).not.toContain('started before `N8N_ENCRYPTION_KEY` existed');
    // No quick-start command in a Markdown file writes the encryption key, and the one-liner that wrote both values with
    // one printf is in none.
    const pages = execFileSync('git', ['ls-files', '*.md'], { cwd: fileURLToPath(root), encoding: 'utf8' }).split('\n').filter(Boolean);
    expect(pages.length).toBeGreaterThan(30);
    for (const page of pages) {
      expect(read(page), page).not.toContain("printf 'BROWSER_TOKEN=%s");
      expect(read(page), page).not.toMatch(/N8N_ENCRYPTION_KEY=(\$\(|%s)/);
    }
    // The script: the browser token from its own openssl call, and no other; it never names the encryption key; the
    // owner's password made in n8n's container (randomBytes) and created through n8n's first-run endpoint; no tracing
    // that would print it; nothing on the host but docker and openssl.
    const script = read('quickstart.sh');
    expect(script).toMatch(/^ {2}put BROWSER_TOKEN "\$\(openssl rand -hex 32\)"$/m);
    expect(script.split('\n').filter((l) => !/^\s*#/.test(l) && l.includes('$(openssl rand'))).toHaveLength(1);
    expect(script).not.toContain('N8N_ENCRYPTION_KEY');
    for (const text of ['umask 077', 'chmod 600 .env', '/rest/owner/setup', 'showSetupOnFirstLoad', 'randomBytes(48)', "'browser-id': 'quickstart'", 'login=n8n-owner-login.txt', 'mktemp "$login.XXXXXX"']) {
      expect(script, text).toContain(text);
    }
    expect(script).not.toMatch(/set -x|set -o xtrace|\bcurl\b|\bjq\b/);
    expect(execFileSync('git', ['ls-files', '-s', 'quickstart.sh'], { cwd: fileURLToPath(root), encoding: 'utf8' })).toMatch(/^100755 /);
    // The login file never enters git or a build context (the n8n image builds with the repository root as its context).
    for (const file of ['.gitignore', '.dockerignore']) expect(read(file).split('\n'), file).toEqual(expect.arrayContaining(['n8n-owner-login.txt', 'n8n-owner-login.txt.*']));
  });

  it('runs the setup command with no API key; the API key way is one section of the operator reference', () => {
    expect(doc.browserBot).not.toContain('Settings → n8n API');
    expect(doc.browserBot).not.toContain('n8n API key (not shown)');
    // Under "## The setup command", which the guides and the deploy runbooks link (#no-shell-on-n8ns-machine-with-an-api-key).
    expect(section(doc.operator, '## The setup command')).toContain('### No shell on n8n\'s machine: with an API key');
    expect(section(doc.operator, '### No shell on n8n\'s machine: with an API key')).toContain('**Settings → n8n API → Create API key**');
    expect(read('README.md')).not.toContain('It asks for an n8n API key');
  });

  it('the setup command makes the sample site\'s Site Login (--sample-site): no step makes one by hand, asks about Windows, or opens the import workflow', () => {
    const headings = doc.browserBot.match(/^## \d+\. .+$/gm) ?? [];
    expect(headings.slice(0, 5)).toEqual([
      '## 1. Start n8n and the browser', '## 2. Set up the import form with one command',
      '## 3. Import the sample bot and approve it', '## 4. Run it', '## 5. Run it on a schedule',
    ]);
    const setup = section(doc.browserBot, '## 2. Set up the import form with one command');
    for (const text of ['--sample-site', '**RPA Site Login (sample site)**', 'Made "RPA Step Signing", "RPA Step Verification", "RPA Browser", "RPA Site Login (sample site)" and the form "RPA: Import and approve a bot".']) expect(setup, text).toContain(text);
    // The output block ends with the address, alone on its line.
    const block = /```text\n([\s\S]*?)```/.exec(setup)?.[1] ?? '';
    expect(block.trimEnd().split('\n').at(-1)).toBe('  Address:    http://localhost:5678/form/rpa-import');
    // Ten lines, and the one that says it waits for the running n8n (test/setup-first-run.test.ts, the guide's command).
    expect(block.split('\n').filter(Boolean).length).toBeLessThanOrEqual(11);
    expect(doc.browserBot).not.toContain('Connect a Windows machine');
    // A real site's Site Login is made by a person, under Your own site.
    expect(doc.browserBot).toContain('n8n names it **RPA Site Login account**');
    expect(doc.browserBot).not.toContain('## 4. Give the import form the Site Login');
    expect(doc.browserBot).not.toContain('Open the workflow **RPA: Import and approve a bot**');
  });

  it("runs the setup command where the n8n image installs it, and the first bot needs no chat model and no email server", () => {
    // The guides run the setup command from n8n's nodes folder, where Settings → Community nodes installs the package and
    // where docker/n8n.Dockerfile and its entrypoint put it too: one command for the compose stack and any other n8n.
    expect(read('docker/n8n.Dockerfile')).toContain('npm install --ignore-scripts --omit=dev --omit=peer --no-audit --no-fund /packs/n8n-nodes-rpa-*.tgz');
    expect(read('docker/n8n.Dockerfile')).toContain('/opt/n8n-rpa/node_modules /home/node/.n8n/nodes/node_modules');
    expect(read('docker/n8n-entrypoint.sh')).toContain('NODES=/home/node/.n8n/nodes/node_modules');
    for (const name of Object.keys(PAGES) as Page[]) expect(doc[name], name).not.toContain('/opt/n8n-rpa/node_modules/.bin');
    expect(JSON.parse(read('packages/n8n-nodes-rpa/package.json')).bin).toEqual({ 'n8n-nodes-rpa': 'dist/setup.mjs' });
    const part1 = doc.browserBot.slice(0, doc.browserBot.indexOf('\n## Part 2: Let it repair itself\n'));
    expect(part1.length).toBeGreaterThan(1000);
    for (const text of ['SMTP', 'Anthropic', 'mailpit', 'example-scheduled-bot.json', 'approve-by-email.json']) expect(part1, text).not.toContain(text);
  });

  it("the sandbox's Site Login lists the request the sample's SAP pages post to read", () => {
    const reads = SANDBOX.erp.readPosts('sandbox:8080').map((r) => `\`POST ${r.host}${r.path}\``);
    expect(reads[0]).toBe('`POST sandbox:8080/sap*/bc/gui/sap/its/webgui`');
    expect(doc.browserBot).toContain(`Requests That Only Read ${reads[0]}`);
    expect(doc.browserBot).toContain('Login Page URL `http://sandbox:8080/acme/login`');
    // The proof the review page shows: the file the sample's download step checks for.
    const sample = JSON.parse(read('docs/samples/sandbox-line-items.steps.json')) as { name: string; steps: { download?: { check: { name: string } } }[] };
    expect(sample.name).toBe('sandbox-line-items');
    expect('LINEITEMS_1000_2026-09-01_2026-09-30.csv').toMatch(new RegExp(sample.steps.at(-1)?.download?.check.name ?? '^$'));
    expect(doc.browserBot).toContain('`LINEITEMS_1000_2026-09-01_2026-09-30.csv`');
  });

  it('sets up the self-repair part as the templates ship it: approval by email published first, then the scheduled bot', () => {
    const s = section(doc.browserBot, '## 7. Import the two workflows');
    expect(s.indexOf('approve-by-email.json')).toBeLessThan(s.indexOf('example-scheduled-bot.json'));
    for (const text of ['**Publish**', 'Allow Private Network', '**RPA: Approve by email** in **Approve steps**']) expect(s, text).toContain(text);
    expect(doc.browserBot).toContain('`lane: "script"`, `version: 1` and `llmCalls: 0`');
  });
});

describe('the desktop bot guide and the Windows guide', () => {
  it('teaches the short path: one command, one line, record, approve on the form, run', () => {
    for (const text of ['.\\Get-Rpa.ps1 -AllowFrom <n8n\'s IP address>', 'Set-Location $env:USERPROFILE\\Downloads', '& "C:\\Program Files\\RPA Runner\\rpa.cmd" connection -ShowTokens', '**Connection Line**',
      'Which of these change from run to run?', '**Allow this app…**', 'packages/n8n-nodes-rpa/templates/import-and-approve-a-bot.json', '**Approve and sign**',
      'Approved and signed: erp-line-items version 1 is now the version that runs under that name.', '**RPA Secret Variables**',
      // The setup command asks for the line only on a Windows setup, tests the machine, and asks about a second machine.
      'n8n-nodes-rpa/dist/setup.mjs setup --windows', 'Paste the Connection Line, which starts', 'The Windows machine is connected.', 'another Windows machine (a)', '`RPA Desktop Runner (<address>)`']) {
      expect(doc.desktopBot, text).toContain(text);
    }
  });

  it('keeps the section numbers the installer, the credentials and the licensing note name', () => {
    const headings = doc.windows.match(/^## .+$/gm) ?? [];
    for (const h of ['## 4. Signing in', '## 6. Connect n8n', '## 10. Changing the tokens and the certificates']) expect(headings).toContain(h);
    expect(doc.windows.split('\n').length).toBeLessThanOrEqual(512); // 0.2.0: the script check (supply chain) and the system32 note (getting started) both added lines; 0.3.0: the web view note under the policy; 0.5: the Remote Desktop note, the allowed-app rule and the token forms
    for (const text of ['rpa connection', 'rpa status', 'rpa policy apply', '-Unattended', '-AutoSignIn', 'No sign-in mode was given, so this install is unattended']) {
      expect(doc.windows, text).toContain(text);
    }
  });
});

describe('the fleet guide (the MSI)', () => {
  const wxs = read('desktop/installer/msi/Rpa.wxs');
  const build = read('desktop/installer/msi/RpaMsi.Version.ps1');

  it('lists exactly the public properties the MSI takes, the hidden ones as hidden', () => {
    const declared = [...wxs.matchAll(/<Property Id="([A-Z_]+)" Secure="yes"( Hidden="yes")? \/>/g)];
    // Declared hidden only so that no log shows a value given to one: the MSI refuses them and takes each secret from a file.
    const refused = ['ENROLLMENT_TOKEN', 'PROXYUSER', 'PROXYPASSWORD', 'BOTPASSWORD'];
    expect(declared.map((m) => m[1])).toEqual(['CONTROL_URL', 'MACHINENAME', 'BOTUSER', 'SIGNINMODE', 'WITHBROWSER', 'CONTROL_CA', 'ENROLLMENT_TOKEN_FILE', 'PROXY_CREDENTIAL_FILE', 'BOTPASSWORD_FILE', 'PROXY', ...refused]);
    const taken = declared.filter((m) => !refused.includes(m[1]));
    const rows = [...doc.fleet.matchAll(/^\| `([A-Z_]+)` \| (.+) \|$/gm)];
    expect(rows.map((m) => m[1]).sort()).toEqual(taken.map((m) => m[1]).sort());
    for (const m of taken) expect(rows.find((r) => r[1] === m[1])![2].includes('Hidden'), m[1]).toBe(Boolean(m[2]));
    for (const name of refused) {
      expect(declared.find((m) => m[1] === name)![2], name).toBeTruthy();
      expect(doc.fleet, name).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
  });

  it('gives the push command, the exit codes and the version rule the build uses', () => {
    // Every secret from a file, so that none is on a command line.
    expect(doc.fleet).toContain('msiexec /i rpa-windows-x64.msi /qn /norestart /l*v C:\\rpa-setup\\rpa-msi.log CONTROL_URL=https://rpa.example.com ENROLLMENT_TOKEN_FILE=C:\\rpa-setup\\enrollment-token.txt');
    expect(doc.fleet).toContain('The MSI takes no secret on its command line');
    expect(doc.fleet).toContain('here into the folder only administrators and SYSTEM can open,\nnot a shared one such as `C:\\Windows\\Temp`, so no other user can read it or put a file in its place');
    expect(doc.fleet).toContain('remove it after the install');
    for (const text of ['**0**', '**3010**', '1603', 'A release `X.Y.Z`\nis MSI version `X.Y.Z`: `0.4.0` is `0.4.0`']) expect(doc.fleet, text).toContain(text);
    expect(doc.fleet).not.toMatch(/beta/i);
    expect(build).toContain('0.3.0-beta.1 is 0.2.9001');
    expect(wxs).toContain('<MajorUpgrade AllowSameVersionUpgrades="yes"');
    // A repair runs no installer: the page says so, and the MSI runs it on an install or an upgrade only.
    expect(doc.fleet).toContain('a repair (`msiexec /f`) changes nothing and runs no installer');
    expect(wxs).toContain('<Custom Action="RpaInstall" Before="InstallFinalize" Condition="NOT Installed" />');
  });

  it("states RPA Control's token limits and commands as they are", () => {
    const limits = JSON.parse(read('images/control/protocol/fixtures/constants.json')) as Record<string, Record<string, number>>;
    const found = Object.values(limits).find((v) => v && typeof v === 'object' && 'enrollmentTokenMaxUses' in v)!;
    expect(doc.fleet).toContain(`at most ${found.enrollmentTokenMaxUses}\nmachines and ${found.enrollmentTokenMaxHours} hours`);
    const usage = read('images/control/src/admin-cli.mjs');
    for (const text of ['token list | token revoke <id>', 'approve | release | revoke <machine name>']) expect(usage, text).toContain(text);
    expect(read('images/control/src/config.mjs')).toContain('RPA_CONTROL_APPROVE_NEW_MACHINES');
    for (const text of ['RPA_CONTROL_APPROVE_NEW_MACHINES=1', 'control token revoke <id>', 'control approve <name>', 'control release <name>']) expect(doc.fleet, text).toContain(text);
  });

  it('covers Intune, Configuration Manager, application control, imaging, upgrades, the proxy and the certificate', () => {
    for (const h of ['## 2. Intune: a Win32 app', '## 3. Configuration Manager: an application', '## 4. Enrollment tokens', '## 5. Enroll at first boot, never image an enrolled machine',
      '## 6. Upgrade', '## 7. Network: the proxy and RPA Control\'s certificate', '## 8. Application control and checking the package', '## 9. Uninstall']) expect(doc.fleet, h).toContain(`\n${h}\n`);
    for (const text of ['Detection rule', 'Supersedence', 'AppLocker', 'WDAC', 'bypass list', 'CONTROL_CA']) expect(doc.fleet, text).toContain(text);
    // What a security team asks before a rollout: no exclusion, what was measured, and what RPA does that a product may flag.
    for (const text of ['RPA needs no exclusion from scanning', 'Microsoft Defender Antivirus', 'gave no detection', 'try your own\nbefore a rollout', 'L$RpaRunnerBotPassword', 'Remote Desktop connection from the machine to itself', '`-ExecutionPolicy Bypass`']) expect(doc.fleet, text).toContain(text);
    expect(doc.windows).toContain('### Running with nobody signed in');
    expect(doc.windows).toContain('LSA secret `L$RpaRunnerBotPassword`');
    expect(doc.windows).toContain('[the MSI](windows-fleet.md)');
  });
});

const adminCli = read('images/control/src/admin-cli.mjs');
/** The admin command line's commands, from its usage text: token, machines, approve, ..., key create, key list, key revoke, queue create. */
const commands = (/^export const USAGE = `([^`]*)`/m.exec(adminCli)?.[1] ?? '').split('\n').slice(1)
  .map((l) => /^ {2}([a-z][a-z |]*?)(?= <| --| \[| {2}|$)/.exec(l)?.[1]).filter((c): c is string => c !== undefined).flatMap((c) => c.split(' | '));
const flags = [...(/const FLAGS = new Set\(\[([^\]]*)\]\)/.exec(adminCli)?.[1] ?? '').matchAll(/'(--[a-z]+)'/g)].map((m) => m[1]);
/** Every `control <command> --option ...` a page runs is one the image has. */
function expectControlCommands(page: string, atLeast: number) {
  const used = [...page.matchAll(/(?:entrypoint\.sh |`)control ((?:key |token |queue |item |feeds )?[a-z]+)((?: --[a-z]+ [^ `]+)*)/g)];
  expect(used.length).toBeGreaterThanOrEqual(atLeast);
  for (const [text, command, options] of used) {
    expect(commands, text).toContain(command);
    for (const [, flag] of options.matchAll(/ (--[a-z]+)/g)) expect(flags, text).toContain(flag);
  }
}

describe('the RPA Control install page', () => {
  const page = doc.rpaControl;
  /** What .env can set and the image reads: the compose files, .env.example and RPA Control's own settings. */
  const settingsText = ['docker-compose.yml', 'docker-compose.queue.yml', '.env.example', 'images/control/src/config.mjs'].map(read).join('\n');
  const compose = read('docker-compose.yml');

  it('goes from nothing to a run, in the order an operator works, with the one address rule first', () => {
    const order = ['**One address.**', '## 1. What you need', 'control-secrets/database_password', 'docker compose --profile control up --build -d',
      'docker compose logs control control-db', 'RPA_CONTROL_ADMIN_KEY_FILE=', 'control token --pool erp', 'control key create --pools erp',
      '**+ → New credential → RPA Control**', 'Get-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile', '## 9. See it online',
      '**Through RPA Control**', '**Turn the admin key off**', '`control revoke <name>`', '`control release <name>`', '`control key revoke <id>`'];
    const at = order.map((text) => page.indexOf(text));
    for (const [i, text] of order.entries()) expect(at[i], text).toBeGreaterThan(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // Step 9 lists the machine (step 5 runs the same command to check the approval switch).
    expect(page.slice(at[order.indexOf('## 9. See it online')], at[order.indexOf('**Through RPA Control**')])).toContain('entrypoint.sh control machines');
    const top = page.slice(0, page.indexOf('\n## 1. '));
    for (const who of ['`-ControlUrl`', '`RPA_CONTROL_PUBLIC_HOSTS`', '**RPA Control URL**']) expect(top, who).toContain(who);
  });

  it('names only control commands and options the image has', () => {
    expect(commands).toEqual(expect.arrayContaining(['token', 'machines', 'release', 'revoke', 'key create', 'key list', 'key revoke']));
    expectControlCommands(page, 8);
  });

  it('names only settings and secret files that exist, and every setting the control profile reads from .env', () => {
    const named = new Set([...page.matchAll(/\bRPA_CONTROL_[A-Z_]+/g)].map((m) => m[0]));
    for (const name of named) expect(settingsText, name).toMatch(new RegExp(`\\b${name}\\b`));
    const control = /^ {2}control:\n(?: {4}.*\n|\n)+/m.exec(compose)?.[0] ?? '';
    const read_ = new Set([...control.matchAll(/\$\{(RPA_CONTROL_[A-Z_]+)/g)].map((m) => m[1]));
    expect(read_.size).toBeGreaterThan(2);
    for (const name of read_) expect(named, name).toContain(name);
    for (const [, file] of page.matchAll(/control-secrets\/([a-z_.]+)/g)) expect(`${compose}\n${read('.env.example')}`, file).toContain(file);
  });

  it('runs the setup command and the installer with options they take', () => {
    const line = page.split('\n').find((l) => l.includes('dist/setup.mjs setup ')) ?? '';
    const options = readOptions(line.slice(line.indexOf('setup ')).split(' '));
    expect(options).toMatchObject({ control: 'https://rpa.example.com', controlKeyFile: '/tmp/rpa-control.key', controlCaFile: '/tmp/rpa-ca.pem' });
    const params = /^param\(\n([\s\S]*?)^\)/m.exec(read('desktop/installer/Get-Rpa.ps1'))?.[1] ?? '';
    const install = page.split('\n').find((l) => l.includes('Get-Rpa.ps1 -ControlUrl')) ?? '';
    const given = [...install.matchAll(/ -([A-Za-z]+)/g)].map((m) => m[1]);
    expect(given).toEqual(['ControlUrl', 'EnrollmentTokenFile', 'ControlCa']);
    for (const p of given) expect(params, p).toMatch(new RegExp(`\\]\\$${p}\\b`));
  });

  it('pins your own authority with -ControlCa instead of the trusted roots, and quotes what the installer says', () => {
    const step = section(page, '## 8. Install the Windows machine');
    // No CA in Windows' trusted roots, and no check by hand that a pinned machine would fail: the installer checks.
    for (const gone of ['Import-Certificate', 'LocalMachine\\Root', 'Invoke-WebRequest', '/healthz', 'curl.exe']) expect(step, gone).not.toContain(gone);
    expect(step).toContain("`Add-Content -Path C:\\Windows\\System32\\drivers\\etc\\hosts -Value '192.0.2.10 rpa.example.com'`");
    expect(step).toContain('-EnrollmentTokenFile .\\token.txt -ControlCa .\\rpa-ca.cer\n');
    const flat = step.replace(/\s+/g, ' ');
    expect(flat).toContain('RPA then accepts RPA Control\'s certificate only from this authority, and Windows itself does not come to trust it.');
    // What the page quotes, as the installer and the RPA Supervisor print it: [the page's text, the code's, its file].
    const said: [string, string, string][] = [
      ['`RPA Control could not be reached at https://rpa.example.com (', 'RPA Control could not be reached at {0} ({1})', 'desktop/installer/RpaInstall.Plan.ps1'],
      ['`Nothing was changed.`', "Write-Host 'Nothing was changed.'", 'desktop/installer/Install-Rpa.ps1'],
      ['`Starting <folder>\\Install-Rpa.ps1 ', "Write-Host ('Starting {0} {1}'", 'desktop/installer/Get-Rpa.ps1'],
      ['`exists already. To install from it, run ', "'{0} exists already. To install from it, run {1} with", 'desktop/installer/Get-Rpa.ps1'],
      ['`This machine is enrolled with RPA Control as <name> in pool erp (machine id <id>).`', 'This machine is enrolled with RPA Control as {answer.Name} in pool {answer.Pool} (machine id {answer.MachineId}).', 'desktop/runner/src/Rpa.Supervisor/Program.cs'],
      ['must chain to the CA pinned for this machine (SHA-256 <fingerprint>); the Windows trust store is not used.`', 'must chain to the CA pinned for this machine (SHA-256 {Ca.Fingerprints}); the Windows trust store is not used', 'desktop/runner/src/Rpa.Supervisor.Core/Control/ControlHttp.cs'],
    ];
    for (const [shown, code, file] of said) {
      expect(read(file), `${code} in ${file}`).toContain(code);
      expect(flat, shown).toContain(shown);
    }
    // A machine that has RPA already enrolls with the same pin, by parameters rpa.ps1 takes.
    const rpaParams = /^param\(\n([\s\S]*?)^\)/m.exec(read('desktop/installer/scripts/rpa.ps1'))?.[1] ?? '';
    const enroll = /rpa\.cmd" enroll([^`]*)`/.exec(step)?.[1] ?? '';
    const enrollGiven = [...enroll.matchAll(/ -([A-Za-z]+)/g)].map((m) => m[1]);
    expect(enrollGiven).toEqual(['ControlUrl', 'ControlCa']);
    for (const p of enrollGiven) expect(rpaParams, p).toMatch(new RegExp(`\\]\\$${p}\\b`));
    // The desktop bot guide installs the same way, and the Windows guide's row for the refusal points at the pin.
    expect(doc.desktopBot).toContain('-EnrollmentTokenFile .\\token.txt -ControlCa .\\rpa-ca.cer\n');
    expect(doc.desktopBot).not.toMatch(/items 1 and 2 of|trust the\s+certificate/);
    expect(doc.windows).not.toContain('Check the authority in the trusted roots');
  });

  it('says who trusts RPA Control\'s certificate the way step 8 and the credential set it up', () => {
    const need = section(page, '## 1. What you need');
    expect(need).not.toContain('trusted root certificates');
    for (const text of ['`-ControlCa`', '**CA Certificate**']) expect(need, text).toContain(text);
  });

  it('sets the fields of Run Steps and of the RPA Control credential by the names n8n shows', () => {
    const shown = (name: string) => desktopConnectionProperties.find((p) => p.name === name);
    const option = (name: string, value: string) => (shown(name)?.options as { name: string; value: string }[] | undefined)?.find((o) => o.value === value)?.name;
    const run = section(page, '## 10. Run a bot through it');
    for (const text of [shown('desktopConnection')?.displayName, option('desktopConnection', 'control'), shown('controlTarget')?.displayName, option('controlTarget', 'pool'), shown('pool')?.displayName]) {
      expect(text).toBeTruthy();
      expect(run, text).toContain(`**${text}**`);
    }
    const fields = new RpaControlApi().properties.filter((p) => p.type !== 'notice').map((p) => p.displayName);
    expect([...section(page, '## 7. The RPA Control credential in n8n').matchAll(/^- \*\*(.+?)\*\*:/gm)].map((m) => m[1])).toEqual(fields);
    // Any other bold name the page sets is a field, an option, the sample's node, or n8n's own words.
    const sample = JSON.parse(read('docs/install/samples/erp-demo.workflow.json')) as { nodes: { name: string }[] };
    const known = new Set([...desktopConnectionProperties.flatMap((p) => [p.displayName, ...((p.options ?? []) as { name: string }[]).map((o) => o.name)]),
      ...fields, ...sample.nodes.map((n) => n.name), 'Execute workflow', 'Approve and sign', 'Import steps', 'For:', 'What:', '⋯ → Import → From File', `+ → New credential → ${new RpaControlApi().displayName}`]);
    const inline = [...prose(page).matchAll(/(?<!^\s*(?:-|\d+\.) )\*\*([^*\n]+)\*\*/gm)].map((m) => m[1]).filter((b) => !b.endsWith('.'));
    for (const b of inline) expect(known, b).toContain(b);
  });
});

describe('List Machines and machines migrate in the docs', () => {
  it('the operations page names the fields the operation outputs, and the install page links the move', () => {
    const s = section(doc.operations, '## List Machines');
    const fields = [...s.matchAll(/^\| (`[^|]+`) \|/gm)].flatMap((m) => [...m[1].matchAll(/`([A-Za-z]+)`/g)].map((x) => x[1]));
    expect(fields).toEqual([...CONTROL_MACHINE_FIELDS]);
    expect(s).toContain('never the admin key');
    expect(doc.rpaControl).toContain('(../reference/operations.md#moving-from-a-direct-runner)');
    expect(doc.rpaControl).toContain('(../reference/operations.md#list-machines)');
  });

  it('the move names the command and only options it has, and says what it never does', () => {
    const s = section(doc.operations, '### Moving from a direct runner');
    expect(s).toContain('npx n8n-nodes-rpa machines migrate');
    for (const flag of new Set([...s.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((m) => m[0]))) expect(MACHINES_USAGE, flag).toContain(flag);
    for (const text of ['NOT ENROLLED', 'never replaced by a similar one', '`--apply`', 'published again']) expect(s, text).toContain(text);
  });

  it('the errors reference has the messages List Machines gives, as the code says them', () => {
    const s = section(doc.errors, '### List Machines');
    for (const text of [LIST_MACHINES_NEEDS_CONTROL_CREDENTIAL, 'refused the client key (unauthorized)', 'has no machine list (not_found)', 'did not answer as RPA Control']) expect(s, text).toContain(text);
  });
});

describe('the RPA Control page for Kubernetes and Amazon ECS', () => {
  const page = doc.rpaControlKubernetes;
  const schema = JSON.parse(read('deploy/helm/rpa-browser/values.schema.json')) as SchemaNode;
  type SchemaNode = { properties?: Record<string, SchemaNode> };
  /** A chart value exists: each key is in the schema, down to a map the schema leaves open (labels, annotations). */
  const chartValue = (path: string[]) => {
    let node: SchemaNode | undefined = schema;
    for (const key of path) {
      if (node.properties === undefined) return true;
      node = node.properties[key];
      if (node === undefined) return false;
    }
    return true;
  };
  /** The value paths a YAML block sets: its keys, except those inside a list item (NetworkPolicy peers). */
  const yamlPaths = (yaml: string) => {
    const paths: string[][] = [];
    const stack: { indent: number; key: string }[] = [];
    let listAt = Infinity;
    for (const line of yaml.split('\n')) {
      const m = /^( *)(- )?([A-Za-z][A-Za-z0-9]*):/.exec(line);
      if (!m) continue;
      const indent = m[1].length;
      if (indent > listAt) continue;
      listAt = Infinity;
      while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
      if (m[2]) {
        listAt = indent;
        continue;
      }
      stack.push({ indent, key: m[3] });
      paths.push(stack.map((s) => s.key));
    }
    return paths;
  };
  const blocks = (lang: string, text = page) => [...text.matchAll(new RegExp(`^\`\`\`${lang}\\n([\\s\\S]*?)^\`\`\``, 'gm'))].map((m) => m[1]);

  it('is linked from the compose install page, the chart and the two Terraform modules', () => {
    expect(doc.rpaControl).toContain('(rpa-control-kubernetes.md)');
    expect(read('deploy/helm/rpa-browser/README.md')).toContain('(../../../docs/install/rpa-control-kubernetes.md)');
    expect(read('deploy/terraform/modules/k8s-browser/README.md')).toContain('(../../../../docs/install/rpa-control-kubernetes.md)');
    expect(read('deploy/terraform/modules/aws-ecs-control/README.md')).toContain('(../../../../docs/install/rpa-control-kubernetes.md#amazon-ecs)');
  });

  it('goes in the order an operator works, with the one address rule first and what is missing last', () => {
    expect(page.match(/^## .+$/gm)).toEqual(['1. What you need', '2. The database', '3. The secrets', '4. The values', '5. Install', '6. Admin commands',
      '7. Upgrade and roll back', '8. Two replicas', '9. What is not there yet', 'Amazon ECS'].map((h) => `## ${h}`));
    const top = page.slice(0, page.indexOf('\n## 1. '));
    for (const text of ['**One address.**', '`-ControlUrl`', '`control.publicHosts`', '**RPA Control URL**']) expect(top, text).toContain(text);
    for (const text of ['### TLS in the pod', '### TLS at the ingress']) expect(section(page, '## 4. The values'), text).toContain(text);
    expect(section(page, '## 9. What is not there yet')).toContain('`control.replicas`');
  });

  it('says how two replicas run: the one value, the balancer, the clients, the failover times of the lease, the upgrade order and what an operator sees', () => {
    // No word on replicas of an earlier release: a release is installed new, so both replicas always run the same one.
    const two = section(page, '## 8. Two replicas');
    for (const text of ['`control.replicas: 2`', '`desired_count = 2`', '`networkPolicy.enabled`', 'round robin', 'never by least connections',
      '`not_leader`', 'its own high availability', '**Upgrade order.**', 'one pod at a time', '`leading`', '`stopped leading`',
      '`rpa_control_leader`', '`"event": "control.failover"`']) expect(two, text).toContain(text);
    // The times are the lease's constants, not measurements: the page states the numbers images/control/src/leader.mjs has.
    const lease = /export const LEASE = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(read('images/control/src/leader.mjs'))?.[1] ?? '';
    const ms = (name: string) => Number(new RegExp(`${name}: ([0-9_]+)`).exec(lease)?.[1].replaceAll('_', ''));
    for (const name of ['renewMs', 'fenceMs', 'takeoverMs']) expect(ms(name), name).toBeGreaterThan(0);
    for (const [name, text] of [['renewMs', 'renews its lease every'], ['fenceMs', 'has not renewed within'], ['takeoverMs', 'takes the lease']] as const) {
      expect(two, name).toMatch(new RegExp(`${text} ${ms(name) / 1000} s`));
    }
    expect(two).toContain('`LEASE` in `images/control/src/leader.mjs`');
    expect(section(page, '## Amazon ECS')).toContain('`desired_count = 2`');
    expect(doc.rpaControl).toContain('(rpa-control-kubernetes.md#8-two-replicas)');
  });

  it('says that a trusted range holds only the load balancer or the ingress, on Kubernetes and on ECS', () => {
    expect(section(page, '### TLS at the ingress')).toContain('The trusted ranges must hold only the load balancer or ingress');
    expect(section(page, '## Amazon ECS')).toContain('The trusted ranges must hold only the load balancer');
    expect(page).not.toMatch(/^ *- 10\.244\.0\.0\/16$/m);
  });

  it('makes every secret from a file, never from a value on the command line', () => {
    expect(page).not.toMatch(/--from-literal|--set[^\n]*(?:password|admin-?key|token)=/i);
    for (const [, kind] of page.matchAll(/kubectl -n \S+ create (secret \S+|configmap) /g)) expect(['secret generic', 'secret tls', 'configmap']).toContain(kind);
    expect(page.match(/--from-file=/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it('names only chart values that exist', () => {
    const named = [
      ...[...page.matchAll(/`(control(?:\.[A-Za-z][A-Za-z0-9]*)+)`/g)].map((m) => m[1].split('.')),
      ...[...page.matchAll(/--set(?:-file)? '?((?:[A-Za-z][A-Za-z0-9]*\.)*[A-Za-z][A-Za-z0-9]*)=/g)].map((m) => m[1].split('.')),
      ...blocks('yaml').flatMap(yamlPaths),
    ];
    expect(named.length).toBeGreaterThan(30);
    for (const path of named) expect(chartValue(path), path.join('.')).toBe(true);
  });

  it('names only settings RPA Control reads and admin commands the image has', () => {
    const config = read('images/control/src/config.mjs');
    for (const [name] of page.matchAll(/\bRPA_CONTROL_[A-Z_]+/g)) expect(config, name).toMatch(new RegExp(`\\b${name}\\b`));
    expectControlCommands(page, 5);
    expect(section(page, '## 6. Admin commands')).toContain('kubectl -n rpa exec deploy/rpa-browser-control -- /opt/rpa-control/entrypoint.sh control machines');
  });

  it('names only inputs the Terraform modules take', () => {
    const inputs = ['deploy/terraform/modules/k8s-browser/variables.tf', 'deploy/terraform/modules/aws-ecs-control/variables.tf'].map(read).join('\n');
    const keys = blocks('hcl').flatMap((b) => [...b.matchAll(/^ +([a-z][a-z0-9_]*) += /gm)].map((m) => m[1]));
    expect(keys.length).toBeGreaterThan(10);
    for (const key of keys.filter((k) => k !== 'source')) expect(inputs, key).toMatch(new RegExp(`(?:variable "${key}"|^ +${key} += )`, 'm'));
  });
});

describe('the RPA Control codes in the Windows guide and the errors reference', () => {
  it('the Windows guide splits a refused enrollment by RPA Control\'s code, as the machine prints it', () => {
    const rows = section(doc.windows, '## 11. When something fails');
    for (const code of ['token_invalid', 'proof_invalid', 'name_taken'] as const) {
      expect(rows, code).toContain(`refused the enrollment as <name>: HTTP ${CONTROL_ERRORS[code].http} ${code}\``);
    }
  });

  it('the errors reference explains every code RPA Control answers a run with', () => {
    const codes = [...new Set([...read('images/control/src/worker-leg.mjs').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]))].filter((c) => Object.hasOwn(CONTROL_ERRORS, c));
    expect(codes).toEqual(expect.arrayContaining(['no_free_machine', 'machine_revoked', 'forbidden', 'unauthorized']));
    const s = section(doc.errors, '## Through RPA Control');
    for (const code of codes) expect(s, code).toContain(`(${code}`);
    expect(s).toContain('so its outcome is unknown');
  });
});

describe('the recorder guide', () => {
  it('quotes the bar as the recorder says it', () => {
    const source = ['BarText.cs', 'NextSteps.cs', 'Notices.cs', 'DialogText.cs', 'ValuesPage.cs', 'SaveNames.cs', 'StepRows.cs']
      .map((f) => read(`desktop/recorder/src/Rpa.Recorder.Core/${f}`)).join('\n');
    for (const text of ['Start an app…', 'Use an open app…', 'Start recording', 'Finish', 'Delete step', 'Make secret…',
      'Which of these change from run to run?', 'Continue', 'Change folder…', 'Allow this app…', 'Show the file', 'Open the import form', 'Change address…', 'Record another',
      'Point at a value in the app and press F9 to read it on every run.', 'Input in other programs is not recorded.', 'Check the steps, then name the recording and save it.',
      'Your clicks and what you type in that app become steps, listed here as plain sentences.', 'RPA recordings',
      'Almost done · ', 'Finished · ', 'Saved · ', 'Upload it in n8n\'s Import a bot form.']) {
      expect(doc.recordBot, text).toContain(text);
      expect(source, text).toContain(text);
    }
    // Variables are made on the values page only.
    expect(doc.recordBot).not.toContain('Make variable');
    expect((doc.recordBot.match(/<!-- screenshot: [a-z0-9-]+\.png -->/g) ?? []).length).toBeLessThanOrEqual(4);
  });
});

describe('the move-a-bot guide', () => {
  it('says there is no Power Automate Desktop importer and maps its actions', () => {
    expect(doc.moveBot).toContain('There is no importer for **Power Automate Desktop**');
    expect(section(doc.moveBot, '## From Power Automate Desktop')).toContain('| UI automation (click, populate text field, select, check) |');
  });

  it('maps toema/n8n-playwright verbs to operations and says why there is no JavaScript step', () => {
    const s = section(doc.moveBot, '## From toema/n8n-playwright');
    for (const text of ['Navigate', 'Screenshot', 'Get Text', 'Click, Fill', 'Custom Script', 'Run Steps', 'JavaScript', 'signed']) expect(s, text).toContain(text);
  });

  it('quotes the import messages it names', () => {
    for (const m of [IMPORT_NEEDS_SITE_LOGIN, IMPORT_UNSUPPORTED_TARGET, IMPORT_NOT_ADOPTABLE]) expect(doc.moveBot, m).toContain(`\`${m}\``);
  });
});

describe('the operations reference', () => {
  it('names every operation with its action text, in order', () => {
    const names = ['Screenshot', 'Get Page', 'Save as PDF', 'Extract Data', 'Fill and Submit Form', 'Download File', 'Run Steps', 'Sign Steps', 'Import Steps', 'List Machines'];
    const at = names.map((n) => doc.operations.indexOf(`| **${n}** |`));
    expect(at.every((i) => i > -1)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const text of ['Take a screenshot of a page', 'Get the text, HTML or title of a page', 'Save a page as PDF', 'Extract a table or list from a page',
      'Fill in and submit a form', 'Download a file from a page', 'Run a list of browser or desktop steps', 'Sign a repaired step list',
      'Import steps from a recording, code or a UiPath bot', 'List the Windows machines of RPA Control']) expect(doc.operations).toContain(text);
    for (const n of names) expect(doc.operations, n).toMatch(new RegExp(`^##+ ${n}$`, 'm'));
  });

  it('states the quick-operation rules', () => {
    for (const text of ['URL must not contain {{ }} templates', 'Put Output in Field must not be "trace"', '`screenshot.png`', '`pdf.pdf`', '`status` is `null`']) {
      expect(doc.operations, text).toContain(text);
    }
    expect(section(doc.operations, '### Extract Data')).toMatch(/`confirmed`\s+is `true` only when/);
    const fill = section(doc.operations, '### Fill and Submit Form');
    for (const text of ['Debug Trace', 'Never', 'sensitive form data', 'echo', '`submitted: false`', 'Text fields only', 'selects and checkboxes',
      'does not run unchanged in Run Steps', '**Options → Variables**', 'a `submit`']) expect(fill, text).toContain(text);
  });

  it('documents Import Steps: sources, limits, what is never imported, no writes, both outputs, every message', () => {
    const s = section(doc.operations, '## Import Steps').replace(/\s+/g, ' ');
    for (const text of [
      '**Work It Out From the File**', '**Chrome Recorder (JSON)**', '**Playwright Code (JavaScript or TypeScript)**', '**UiPath Project (ZIP or XAML)**', '**Step Document (JSON)**',
      '**RPA Recording**', '**Input Binary Field**', '**Recording or Code**', 'The file is larger than 20 MiB, so it was not read.', '`<name>-1`', 'starting with `=` is refused',
      'is never imported', 'one `signIn` step', 'refused before the browser opens', 'no rows or files from these runs are delivered', 'about twice **Max Seconds** per step list',
      '**TOTP Secret** or **Options → One-Time Code Workflow**', 'at most 10 step lists', 'A `signature` and `approvedBy` beside the steps are not imported',
      'also when a higher version was active', '{ report, drafts: [{ name, steps, adopted, code?, reason?, traceRef?, secretVariables?, mayBeTypedInto? }], workflowName? }', '`adopted: false`',
      'never on Repaired Steps', '`<name>.workflow.json`', '`leftOut`', NOT_REPLAYED_EVIDENCE_LINE,
    ]) expect(s, text).toContain(text);
    for (const m of [IMPORT_NEEDS_SITE_LOGIN, IMPORT_REFUSES_WRITES, IMPORT_NOT_ADOPTABLE, IMPORT_UNSUPPORTED_TARGET, IMPORT_EMPTY, IMPORT_PROOF_FAILED]) {
      expect(s, m).toContain(`\`${m}\``);
    }
  });

  it('documents Sign Steps: the allowlist, Approved By, Write Steps, and how hand-written steps get signed', () => {
    const s = section(doc.operations, '## Sign Steps').replace(/\s+/g, ' ');
    for (const text of ['**Approver Allowlist**', 'Leave it empty when the allowlist holds exactly one address', '**Write Steps**', '`Signed as writes: none`',
      'Steps you wrote yourself get a Repaired steps item, and so approval and a signature, through [Import Steps](#import-steps) with **Source** **Step Document (JSON)**']) {
      expect(s, text).toContain(text);
    }
    expect(doc.operations.replace(/\s+/g, ' ')).toContain('**RPA Redis** (optional, needed in queue mode with a Site Login)');
  });
});

describe('the work queues in the docs', () => {
  const flat = (text: string) => text.replace(/\s+/g, ' ');

  it('the operations page names each queue operation with its action text, in menu order after List Machines, and the trigger', () => {
    const names = ['List Machines', ...QUEUE_OPERATION_OPTIONS.map((o) => o.name)];
    const at = names.map((n) => doc.operations.indexOf(`| **${n}** |`));
    expect(at.every((i) => i > -1)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const o of QUEUE_OPERATION_OPTIONS) {
      expect(doc.operations, o.name).toContain(`| **${o.name}** | ${o.action} | RPA Queue |`);
      expect(doc.operations, o.name).toMatch(new RegExp(`^### ${o.name}$`, 'm'));
    }
    expect(doc.operations).toMatch(/^## RPA Queue Trigger$/m);
    expect(doc.operations).toContain('The **RPA** node has seventeen operations.');
  });

  it('says every item must reach Complete Queue Item, on the queue operations and on the trigger, as the node says it', () => {
    expect(flat(section(doc.operations, '## Work queues'))).toContain(COMPLETE_EVERY_ITEM);
    expect(flat(section(doc.operations, '## RPA Queue Trigger'))).toContain(COMPLETE_EVERY_ITEM);
  });

  it('states the rule and the default of A Write May Have Gone Out, the lock, the cap per key, the reference and the peek', () => {
    const complete = flat(section(doc.operations, '### Complete Queue Item'));
    expect(complete).toContain(SUBMITTED_RULE);
    expect(complete).toContain(`\`${SUBMITTED_DEFAULT.replace(/^=/, '')}\``);
    expect(complete).toContain('`details.nothingWritten: true`');
    const all = flat(section(doc.operations, '## Work queues'));
    expect(all).toContain('Never put a secret in a payload.');
    expect(PAYLOAD_HINT).toMatch(/^Never put a secret/);
    for (const text of ['**900** by default', '**Use a reference.**', '`outcome_unknown`', '`added: false`', '`control key create --queues']) expect(all, text).toContain(text);
    const trigger = flat(section(doc.operations, '## RPA Queue Trigger'));
    for (const text of ['**About 100 published triggers per client key.**', '**A test run claims nothing.**', '`peeked: true`', 'never follows a redirect', 'before any request, and again before each request']) {
      expect(trigger, text).toContain(text);
    }
  });

  it('the long work guide names the three ways, the session switch and the queue operations as the node has them', () => {
    const g = flat(doc.longWork);
    for (const h of ['Which to use', 'A plain loop of items', 'One Session for All Items', 'Work queues', 'What the audit trail records', 'What RPA does not do']) {
      expect(doc.longWork, h).toMatch(new RegExp(`^## ${h}$`, 'm'));
    }
    expect(g).toContain(`**${desktopConnectionProperties.find((p) => p.name === 'oneSessionForAllItems')?.displayName}**`);
    for (const { name } of QUEUE_OPERATION_OPTIONS) expect(g, name).toContain(`**${name}**`);
    expect(g).toContain(`\`${SUBMITTED_DEFAULT.replace(/^=/, '')}\``);
    expect(g).toContain('`details.nothingWritten: true`');
    for (const code of ['not_started', 'outcome_unknown', 'lock_lost', 'forbidden']) expect(g, code).toContain(`\`${code}\``);
    for (const page of [doc.operations, doc.operator, doc.desktopBot, doc.readme]) expect(page).toMatch(/\((?:\.\.\/guides\/|docs\/guides\/)?long-work\.md\)/);
  });

  it('the patterns keep the item locked in Run steps: the guide says what happens when a worker or RPA Queue is lost, and no page names Extend lock', () => {
    const g = flat(doc.longWork);
    expect(g).toContain('**Run Steps keeps the item locked.** With **Keep Queue Item Locked** on, Run Steps sets the item\'s lock to 2 minutes from now as it starts');
    for (const text of [
      '**A worker lost while Run steps works.**', '**A worker lost before Run steps starts.**', '900 seconds unless you change it', '**The nodes between Run steps and Complete.**',
      '**RPA Queue unreachable for more than 2 minutes while runs are in progress.**',
    ]) expect(g, text).toContain(text);
    for (const page of [doc.longWork, doc.operations, doc.readme]) expect(page).not.toContain('Extend lock');
    const run = flat(section(doc.operations, '## Run Steps'));
    expect(run).toContain('| **Keep Queue Item Locked**, **Item ID**, **Lock Token** | Off by default, typed in.');
    expect(flat(section(doc.operations, '### Extend Queue Item Lock'))).toContain('Run Steps with **Keep Queue Item Locked** on extends the lock by itself while it runs');
  });

  it('the operations page says what to do about a feed that hands out nothing while items wait, with the admin commands as RPA Queue has them', () => {
    const s = flat(section(doc.operations, '### A feed that hands out nothing while items wait'));
    for (const text of ['`control feeds list`', '`control items <queue> --status in_progress`', '`control feeds set <feed> --limit <n>`', '`control item resolve <id> --to new|done|failed`']) {
      expect(s, text).toContain(text);
    }
    const cli = read('images/control/src/admin-cli.mjs');
    for (const usage of ['feeds list | feeds set <browser|pool:name> --limit <n>', 'items <queue> [--status <status>]', "'RUNS AT ONCE', 'IN PROGRESS', 'READY'", "'SINCE'"]) {
      expect(cli, usage).toContain(usage);
    }
  });

  it('the errors page explains lock_lost and the other queue codes, and the Run Steps field nothingWritten', () => {
    const s = section(doc.errors, '## Work queues');
    for (const code of ['lock_lost', 'outcome_unknown', 'forbidden', 'unauthorized', 'rate_limited', 'not_leader', 'invalid_message', 'not_found', 'not_rpa_control', 'unreachable']) {
      expect(s, code).toContain(`\`${code}\``);
    }
    expect(flat(s)).toContain('Do not run the item\'s work again');
    expect(flat(doc.errors)).toContain('`nothingWritten` (Run Steps: `true` only when the node knows nothing was written');
  });
});

describe('the steps reference', () => {
  it('references every browser and desktop verb', () => {
    const browser = section(doc.steps, '## Browser steps');
    for (const verb of STEP_VERBS) expect(browser, verb).toContain(`\`${verb}\``);
    const desktop = section(doc.steps, '## Desktop steps');
    for (const verb of DESKTOP_VERBS) expect(desktop, verb).toContain(`\`${verb}\``);
    for (const text of ['Require Signed Steps', 'Variables', '{{var.name}}', 'AI Repair', 'Allow Unsigned Writes']) expect(doc.steps, text).toContain(text);
  });

  it('documents the select row with the multi-select limits, and the signIn row', () => {
    expect(doc.steps).toContain('| `fill`, `select` | `{ field: <locator>, value }`. `value` may be `{{var.name}}`. `fill` also takes `secret: true` (see **Typing a secret into a password field**). '
      + 'For `select` on a multi-select, `value` may be an array of strings, `["north", "{{var.region}}"]`: exactly those options end up selected and the others are cleared '
      + '(a single string still selects one option). The array holds at most 50 values, of at most 4096 characters over all values together |');
    expect(doc.steps).toContain('| `signIn` | `{ username, next?, password, submit, totp?, changePassword? }` needs a Site Login. `totp` is `{ field, submit, source?, via?, check? }`. '
      + '`changePassword` is `{ detect, via?, current?, new, submit, value, signInAgain? }` (see **When a site forces a new password**) |');
  });

  it('lists the Data fields, and states the AI Repair rules and messages word for word', () => {
    expect(doc.steps).toContain('{ url, title, status, name, version, hash, lane, confirmed, llmCalls, durationMs, llmTokens, log, rows?, files?, blockedRequests?, submitted?, passwordChanged?, skippedGroups?, repairOff?, account? }');
    const s = section(doc.steps, '## AI Repair');
    const flat = s.replace(/\s+/g, ' ');
    for (const text of ['screenshot, PDF, read and table steps', '`submit`', '`download.via`', 'after a write', 'one repair per workflow execution', 'every Run Steps node',
      'AI repair already ran in this execution', 'A sub-workflow call is its own execution, with its own repair.',
      'AI repair does not run on these steps: it repairs a download only in steps with exactly one download step, outside paginate, and no extract step',
      'AI repair of a download needs a check on the download step that names the file or its columns (check.name or check.columns).',
      'AI repair works only on steps that extract rows or download one file: remove screenshot, PDF, read and table steps, or turn AI Repair off',
      'A first run needs either an ID Pattern (to read rows) or an Expected File with a file name pattern or required columns (to download a file), not both.',
      'the repaired steps did not pass the proof, so the downloaded file was not delivered',
      'the repaired steps did not pass the proof, so the rows were not delivered (turn on Options → Deliver Unconfirmed Rows to receive them)',
      '**Deliver Unconfirmed Rows** never releases a file', 'the Repaired steps item has file evidence that does not match its steps']) expect(flat, text).toContain(text);
    const first = s.slice(s.indexOf('**Known limits.**')).split('\n')[1];
    expect(first).toBe('- AI-built and AI-repaired steps extract IDs only. Rows from those steps carry `id` and no other fields. When you need record content, write the extract step yourself (Extract Data or Run Steps fields). Repair then refuses to rewrite field extraction.');
  });

  it('documents file checks, locators, ID Pattern, the sign-in and the step schema', () => {
    const flat = (heading: string) => section(doc.steps, heading).replace(/\s+/g, ' ');
    for (const text of ['`check.name`', '`check.minBytes`', '`check.columns`', '`check.minRows`', 'download check failed:', 'no date-range check']) expect(flat('## File checks'), text).toContain(text);
    for (const text of ['Visible Text', 'Form Label', 'Role and Name', 'Test ID', 'CSS Selector', 'Exact Match', 'exactly one', 'Inspect', 'Copy selector']) {
      expect(flat('## Locators'), text).toContain(text);
    }
    for (const text of ['INV-\\d{4}-\\d{5}', '[A-Z]{2}\\d{6}', '\\d+', '.+', 'regex101.com']) expect(flat('## ID Pattern'), text).toContain(text);
    for (const text of ['`signIn.next` is the button between them', 'only when the password field shows on a listed login page', 'a rejected username stops the run before the password is typed',
      'an ordinary `click` step with `when`', '"next": { "role": "button", "name": "Next" }', '`"source": "workflow"`', '**Execute Workflow Trigger**', '`{ requestedAt, account }`', 'RPA: One-time sign-in code',
      'exactly one item whose `code` is 6 to 10 digits', 'Publish that workflow first', '"Workflow is not active and cannot be executed"', 'turn off saving successful executions',
      '`password_change_failed`', '`passwordChanged: true`']) expect(flat('## Sign-in'), text).toContain(text);
    for (const text of ['`packages/engine/schema/steps.schema.json`', 'draft-07', '`json.schemas`', '`$schema` key', 'refuses keys it does not know', 'nine rules', 'compiles',
      '`detect.require`', 'absolute `goto`', 'parses as a URL', 'stricter than Run Steps', '`http:host`', 'UTF-16', '`{{$...}}`',
      'no `when` tests a variable that a secret `fill` types']) expect(flat('## Step schema'), text).toContain(text);
    expect(doc.steps).toContain('missing input "<name>"');
  });
});

describe('the errors reference', () => {
  it('explains every error code and prints every golden message', () => {
    for (const code of Object.keys(GUIDANCE)) expect(doc.errors, code).toContain(`| \`${code}\` |`);
    expect(Object.keys(GUIDANCE)).toHaveLength(15);
    for (const m of GOLDEN_MESSAGES) expect(doc.errors, m).toContain(m);
    for (const text of ['configError: true', 'details', 'output 2', '`llmTokens`', MISSING_VARIABLE_HINT]) expect(doc.errors, text).toContain(text);
  });

  it('quotes the certificate messages of the RPA Browser credential as the engine says them', () => {
    const messages = [BROWSER_CERT_NOT_TRUSTED, BROWSER_CERT_NOT_TRUSTED_CDP, BROWSER_FINGERPRINT_MISMATCH, BROWSER_FINGERPRINT_INVALID, BROWSER_FINGERPRINT_NEEDS_WSS];
    expect(messages.every((m) => typeof m === 'string' && m.length > 20)).toBe(true);
    for (const m of messages) expect(doc.errors, m).toContain(`\`browser_unavailable\`: \`${m}\``);
    expect(doc.errors.match(/When the certificate is that of the configured address itself, no request and no token was sent\./g)).toHaveLength(2);
  });
});

describe('requiring an instance policy', () => {
  const SECRET_REFUSED =
    'policy_invalid: The RPA Site Login credential has Require Instance Policy on, so it requires an instance policy, and this n8n process has none (RPA_POLICY_FILE and RPA_POLICY are not set). Nothing ran.';
  const flat = (heading: string) => section(doc.instancePolicy, heading).replace(/\s+/g, ' ');

  it('the instance policy page says what the secret switch covers and what it does not, with the message the node gives', () => {
    const s = section(doc.instancePolicy, '## Secrets that require a policy');
    expect(s).toContain(SECRET_REFUSED);
    for (const text of ['**Require Instance Policy**', '**RPA Site Login**', '**RPA Secret Variables**', 'off by default', 'every credential saved before the switch existed',
      'goes through this one check', 'with AI Repair', 'Import Steps and its try', 'Sign Steps', '**Check Only** never reads the Site Login', '`details.code` `policy_invalid`',
      'n8n hands a node a credential as a whole, decrypted', 'no value of it is used']) expect(flat('## Secrets that require a policy'), text).toContain(text);
  });

  it('the instance policy page names both service switches and says what a policy hash proves and what it does not', () => {
    const s = section(doc.instancePolicy, '## Services that require a policy');
    expect(s).toContain(browserPolicyRequired('ws://browser:3000/'));
    for (const text of ['`X-RPA-Policy-Hash`', '`BROWSER_GATE_REQUIRE_POLICY=1`', '`RPA_CONTROL_REQUIRE_POLICY=1`', 'Helm: `requirePolicy: true`', 'Terraform: `require_policy = true`',
      'Helm: `control.requirePolicy: true`', 'after the token check', 'Both are off by default', 'some policy, and which one', 'do not verify it', 'It is not a secret',
      'it is not authentication', 'The browser token and the RPA Control client key decide who may connect, and TLS protects them', 'the gate logs neither']) {
      expect(flat('## Services that require a policy'), text).toContain(text);
    }
  });

  it('the errors reference and the operator guide name them, as the code says them', () => {
    expect(doc.errors).toContain(`\`browser_unavailable\`: \`${browserPolicyRequired('ws://browser:3000/')}\``);
    expect(doc.errors.replace(/\s+/g, ' ')).toContain('**Require Instance Policy** on, on an n8n process without a policy');
    expect(section(doc.operator, '## Where the browser runs').replace(/\s+/g, ' ')).toContain('`BROWSER_GATE_REQUIRE_POLICY=1` makes the gate refuse (`403`)');
    const gate = read('images/browser/gate/gate.mjs');
    expect(gate).toContain("process.env.BROWSER_GATE_REQUIRE_POLICY");
    expect(read('deploy/helm/rpa-browser/templates/deployment.yaml')).toContain('- name: BROWSER_GATE_REQUIRE_POLICY');
    expect(read('deploy/terraform/modules/aws-ecs-browser/main.tf')).toContain('{ name = "BROWSER_GATE_REQUIRE_POLICY", value = var.require_policy ? "1" : "0" }');
    expect(read('deploy/terraform/modules/k8s-browser/main.tf')).toContain('requirePolicy      = var.require_policy');
  });
});

describe('the security reference', () => {
  it('has a table for every operation group, the settings that must be typed, and the accepted risks', () => {
    const s = section(doc.security, '## Browser runs');
    for (const text of ['| Screenshot, Get Page, Save as PDF, Extract Data, Download File |', '| Fill and Submit Form |', '| Run Steps, unsigned, no Site Login |',
      '| Run Steps, signed, no Site Login |', '| Run Steps with a Site Login |', '| Sign Steps |', '| Import Steps |', 'blockedRequests']) expect(s, text).toContain(text);
    const row = (start: string) => s.split('\n').find((l) => l.startsWith(start)) ?? '';
    expect(row('| Run Steps, unsigned, no Site Login |')).toContain('may come from any public site when **Also Allow These Sites** is empty');
    for (const text of ['what they send is not checked', '(with `next`, both of its pages)']) expect(row('| Run Steps with a Site Login |'), text).toContain(text);
    // The two writes that pass outside a step's window (browser/session.ts checkRequest): a POST to a login page, and,
    // unless the no-write policy of repair, proof and import is on (policy/derive.ts), frame host to frame host.
    for (const text of ['a POST to a page under **Pages Where the Password May Be Typed**', 'except in AI repair, its proof and Import Steps',
      'a sub-frame on a site under **Sites Allowed in Embedded Frames** sends to a site under that field']) expect(row('| Run Steps with a Site Login |'), text).toContain(text);
    expect(read('packages/engine/src/browser/session.ts')).toContain("if (frameHosts.includes(frameHost) && frameHosts.includes(u.host) && (policy.frameHostWrites !== false || isLogin)) return null;");
    expect(read('packages/engine/src/policy/derive.ts')).toContain("frameHostWrites: false");
    for (const text of ['With a Site Login, two more kinds of write pass at any moment of the run', '**Pages Where the Password May Be Typed**',
      '**Sites Allowed in Embedded Frames**']) expect(read('SECURITY.md'), text).toContain(text);
    for (const text of ['refused before the browser opens', 'goes to approval as written', 'never delivered', 'never imported']) expect(row('| Import Steps |'), text).toContain(text);
    const typed = section(doc.security, '## Settings you must type').replace(/\s+/g, ' ');
    for (const text of ['Fifteen settings must be set directly', "**AI Repair Reset Key**", "Import Steps' **Try Only**, **Sign-Ins Per Hour**, **Approved Steps Workflow** and **Pool Name for the Workflow File**", '**One Session for All Items**', "**Re-Sign an Approval** takes no expression either",'**Show the Model Screenshots**', 'They hold for browser and desktop steps alike', '**Require Signed Steps**', '**Allow Private Network**', '**Allow Unsigned Writes**', '**Deliver Unconfirmed Rows**',
      "Run Steps' **Login Breaker Reset Key**", '**One-Time Code Workflow**', "Sign Steps' **Approver Allowlist** and **Approval Form Page**"]) expect(typed, text).toContain(text);
    for (const text of ['An agent connected as the owner can sign', 'GET side effects', 'images or canvas', 'Closed shadow roots']) expect(section(doc.security, '## Accepted risks'), text).toContain(text);
    expect(section(doc.security, '## Accepted risks')).not.toMatch(/shared key|HMAC|Legacy/);
  });

  it('the SAP guidance says what listing an endpoint gives up, what * matches, and what the evidence shows', () => {
    const s = section(doc.security, '### Sites that post to read').replace(/\s+/g, ' ');
    for (const text of ['On SAP these endpoints also carry saves', 'Save and Post included', '`$batch` change sets', 'no write protection for it', 'display-only authorizations',
      '`POST sap.example.com/sap/opu/odata/sap/ZLINEITEMS_SRV/$batch`', 'covers every OData service on the host', 'letters, digits and `_ . ( ) = ~ -`', '`%3D`', '`ZSRV;v=0002`',
      'exact host/path the browser shows', 'per-session `/sap(…)/` path cannot be listed', 'Check this on your own SAP system',
      'The approval evidence lists the read-only entries the proof run used', 'Sign Steps checks them against the RPA Site Login']) expect(s, text).toContain(text);
    expect(s).not.toContain('POST sap.example.com/sap/opu/odata/sap/*/$batch');
  });

  it('two-page sign-ins list both pages; single-page identity providers post the username on Next', () => {
    const s = section(doc.security, '### Two-page sign-ins').replace(/\s+/g, ' ');
    for (const text of ['list both the username page and the password page in **Pages Where the Password May Be Typed**', 'the username is a secret too',
      'stops before the password is typed if that page is not listed', '"Stay signed in?" answer', 'or the POST fails `policy_violation`',
      'The address bar does not show where a form posts: if a run stops with "signIn refused: the username field\'s form posts to <host/path> ...", add that host/path to the list.',
      'may also POST the username in the background when **Next** is clicked', '`GetCredentialType`',
      'declare that path as a login page too (or in **Requests That Only Read**), or the run fails `policy_violation`']) expect(s, text).toContain(text);
  });

  it('says who may hold secret variables, and what a lost or changed signing key does and how to sign again', () => {
    const secret = section(doc.security, '## Secret variables').replace(/\s+/g, ' ');
    for (const text of ['The credential is not tied to the steps that were approved.', '**May Be Typed Into**', 'refused before the app starts',
      'refused before it types', 'Empty, the field limits nothing', 'What it does not do:']) expect(secret, text).toContain(text);
    const key = section(doc.security, '## If the signing key is lost or changed');
    for (const text of ['`script_untrusted`', '(#rotate-the-signing-key)', '`--replace-signing-key` is for two other cases only']) expect(key, text).toContain(text);
  });

  it('writes the one way to rotate the signing key once, as numbered steps with the keys commands, and the other pages point to it', () => {
    const rotate = section(doc.security, '## Rotate the signing key');
    const flat = rotate.replace(/\s+/g, ' ');
    // The keys commands in their order, the form's way to approve again, and what the form cannot do.
    const order = ['keys rotate --out', 'RPA Step Verification** → **Public Keys**', 'keys trust <new fingerprint>', '**RPA Step Signing**: the new **Key ID**',
      '**Sign the approved steps again, unchanged**', 'keys retire <old fingerprint>', 'remove the old key from **RPA Step Verification**'];
    const at = order.map((text) => flat.indexOf(text));
    for (const [i, text] of order.entries()) expect(at[i], text).toBeGreaterThan(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(rotate.match(/^\d+\. /gm)?.length).toBe(7);
    for (const text of ['**Step document**', '`active`', 'tick them again', 'does not move approvals to a new key', '`keys revoke <old fingerprint>`']) expect(flat, text).toContain(text);
    for (const page of [doc.operator, read('docs/reference/backup-and-restore.md')]) expect(page).toContain('(security.md#rotate-the-signing-key)');
  });

  it('names every key that reaches a Windows machine, with what the code limits it to', () => {
    const s = section(doc.security, '## Desktop runs').replace(/\s+/g, ' ');
    for (const text of ['**The RPA Desktop Runner credential**', "**The RPA Control credential's client key** (`rpa_ck_…`)", '**The machine key**', '**The enrollment token** (`rpa_et_…`)',
      'a key with queues only reaches no machine', 'only posts the RPA node\'s audit events (`POST /v1/audit`)',
      'it opens no run, reaches no queue and only reads the machines and the capacity of its pools', 'not exportable and usable by SYSTEM only',
      'It has 1 to 500 uses (1 by default) and lasts 1 to 168 hours (24 by default)', '`RPA_CONTROL_APPROVE_NEW_MACHINES=1`']) expect(s, text).toContain(text);
    // The code behind each: an audit key is alone (migration 0010), a pool or queue key is refused on /v1/audit, the
    // machines route gives a queues-only key no machine, a read-only key reaches no pool or queue (migration 0015), the
    // token's limits, and the machine key's export policy.
    expect(read('images/control/migrations/0010_audit_keys.sql')).toContain('CHECK (NOT audit OR (cardinality(pools) = 0 AND cardinality(queues) = 0))');
    expect(read('images/control/src/audit-intake.mjs')).toMatch(/if \(!key\.audit\) return ctx\.error\(403, 'forbidden'/);
    expect(read('images/control/src/machines-route.mjs').replace(/\s*\n\/\/ /g, ' ')).toContain('A key with queues alone gets empty lists');
    expect(read('images/control/migrations/0015_read_only_keys.sql')).toContain('ADD CONSTRAINT client_keys_read_only_alone CHECK (');
    expect(read('images/control/src/tokens.mjs')).toContain('TOKEN_DEFAULTS = Object.freeze({ uses: 1, hours: 24 })');
    expect(read('images/control/protocol/limits.mjs')).toMatch(/enrollmentTokenMaxUses: 500,\s+enrollmentTokenMaxHours: 168,/);
    expect(read('desktop/runner/src/Rpa.Supervisor/MachineKey.cs')).toContain('ExportPolicy = CngExportPolicies.None,');
  });

  it('the onboarding runbook keeps its sign-in facts', () => {
    const runbook = read('docs/onboarding/sap-lookalike.md');
    for (const text of ['may also POST the username in the background when Next is clicked', '`GetCredentialType`', 'The dev compose file passes `IDP_KMSI`',
      'The step then fails with `login_failed` (the login breaker trips) and the password is never typed.',
      "A password field that doesn't show within 15 s fails as drift with `signIn: after Next the password field did not appear`.",
      'an inline error on the same page times out as drift (and AI repair is not attempted once the username was typed)']) expect(runbook, text).toContain(text);
    expect(runbook).not.toContain('the username may have been rejected');
    expect(read('docker-compose.dev.yml')).toContain('IDP_KMSI: ${IDP_KMSI:-on}');
  });

  it('the onboarding runbook is a contributor rehearsal of web pages, not SAP GUI for Windows, and names the tests that run it', () => {
    const runbook = read('docs/onboarding/sap-lookalike.md');
    expect(runbook.split('\n')[0]).toBe("# Contributor rehearsal: the sample site's SAP-style web pages");
    expect(runbook).toContain('This is not SAP GUI for Windows, which 0.4.0 does not support.');
    for (const test of ['e2e-sap-realistic', 'e2e-sap-sso', 'e2e-sap-sso2', 'e2e-sap-ui5']) {
      const path = `packages/engine/test/${test}.browser.test.ts`;
      expect(runbook, path).toContain(`\`${path}\``);
      expect(existsSync(new URL(path, root)), path).toBe(true);
    }
    expect(runbook).not.toMatch(/Microsoft Entra|RPA Corp|data feed templates/);
  });
});

describe('the compatibility page', () => {
  it('states one minimum n8n everywhere: the docs, the peer range, the CI job and the deploy example', () => {
    const minimum = /^\*\*n8n (\d+\.\d+) or later, in the 2\.x line\*\*/m.exec(doc.compatibility)?.[1] ?? '';
    expect(minimum, 'the compatibility page states the minimum').toMatch(/^2\.\d+$/);
    // The CI job tests the oldest supported n8n, a release of that minor version, and the page's table names it.
    const oldest = /^ {2}N8N_OLDEST: (\d+\.\d+\.\d+)$/m.exec(read('.github/workflows/n8n-compat.yml'))?.[1];
    expect(oldest?.startsWith(`${minimum}.`), `N8N_OLDEST ${oldest}`).toBe(true);
    expect(doc.compatibility).toContain(`| ${oldest} | Oldest supported |`);
    const pkg = JSON.parse(read('packages/n8n-nodes-rpa/package.json'));
    expect(pkg.peerDependencies).toEqual({ 'n8n-workflow': `>=${minimum}.0 <3.0.0` });
    expect(section(doc.readme, '## Requirements and install')).toContain(`n8n** ${minimum} or later ([Compatibility](docs/reference/compatibility.md))`);
    expect(section(doc.install, '## Requirements')).toContain(`n8n** ${minimum} or later ([Compatibility](../reference/compatibility.md))`);
    expect(section(doc.readme, '## Limitations')).toContain(`n8n ${minimum} or later`);
    expect(doc.limitations).toContain(`n8n ${minimum} or later`);
    // The npm README links the repository only at the version's tag (error-catalogue.test.ts), so it names no new page.
    expect(doc.npm).toContain(`n8n** ${minimum} or later, in the 2.x line,`);
    for (const runbook of ['docs/deploy/kubernetes.md', 'docs/deploy/aws-ecs.md']) {
      const text = read(runbook);
      expect(text, runbook).toContain(`**n8n ${minimum} or later ([Compatibility](../reference/compatibility.md))`);
      expect(text, runbook).toContain(`Keep n8n at ${minimum} or later`);
    }
    for (const example of ['eks-managed-terraform-aws-n8n', 'aks-managed-terraform-azurerm-n8n']) {
      expect(read(`deploy/terraform/examples/${example}/variables.tf`), example).toMatch(new RegExp(`default {5}= "${minimum.replace('.', '\\.')}\\.\\d+"`));
    }
    // No page, runbook or message states another minimum.
    const files = ['README.md', 'AGENTS.md', 'packages/n8n-nodes-rpa/README.md', 'deploy/terraform/examples/eks-managed-terraform-aws-n8n/README.md',
      'deploy/terraform/examples/aks-managed-terraform-azurerm-n8n/README.md',
      'packages/n8n-nodes-rpa/setup/setup.mts',
      ...['docs', 'docs/guides', 'docs/reference', 'docs/install', 'docs/deploy']
        .flatMap((d) => readdirSync(new URL(`${d}/`, root)).filter((f) => f.endsWith('.md')).map((f) => `${d}/${f}`))];
    for (const file of files) {
      for (const m of read(file).matchAll(/\bn8n\**:? (\d+\.\d+)(?:\.\d+)? or later/g)) expect(m[1], `${file}: ${m[0]}`).toBe(minimum);
    }
  });

  it('names the browser image, its Playwright and the runner protocol the code has', () => {
    const node = JSON.parse(read('packages/n8n-nodes-rpa/package.json'));
    const version = node.version;
    expect(doc.compatibility).toContain(`| ${version} | \`ghcr.io/jb-n8n/rpa-browser:${version}\` (tag \`browser-v${version}\`) | ${node.dependencies['playwright-core']} |`);
    const protocol = /export const PROTOCOL_VERSION = (\d+);/.exec(read('packages/engine/src/desktop/protocol.ts'))?.[1];
    expect(read('desktop/runner/src/Rpa.Runner.Core/RunnerService.cs')).toContain(`public const int Protocol = ${protocol};`);
    expect(doc.compatibility).toContain(`| ${version} | \`desktop-v${version}\` | ${protocol} |`);
    expect(doc.compatibility).toContain(`this node needs the Windows package ${version} or later`);
    expect(section(doc.compatibility, '## RPA Control')).toContain(`| ${version} | \`ghcr.io/jb-n8n/rpa-control:${version}\` | \`ghcr.io/jb-n8n/rpa-queue:${version}\` |`);
    expect(doc.compatibility).toContain('Node.js 22.12 or later');
    expect(node.engines.node).toBe('>=22.12');
  });

  it('says what CI tests of RPA Control, and marks the rest untested', () => {
    const s = section(doc.compatibility, '## RPA Control').replace(/\s+/g, ' ');
    const ci = read('.github/workflows/ci.yml');
    const majors = [...ci.matchAll(/^ {10}- postgres: (\d+)$/gm)].map((m) => Number(m[1])).sort((a, b) => a - b);
    expect(majors).toEqual([16, 17, 18]);
    expect(s).toContain(`${majors.slice(0, -1).join(', ')} and ${majors.at(-1)}: the job \`control-db\``);
    expect(read('images/control/migrations/0001_init.sql')).toContain('PostgreSQL 13 or later; no extension is needed');
    expect(s).toContain('| 13 to 15. The schema needs PostgreSQL 13 or later and no extension');
    const desktop = read('.github/workflows/desktop.yml');
    expect(desktop).toMatch(/\n {2}msi:\n(?: {4}.*\n)*? {4}runs-on: windows-latest\n/);
    expect(s).toContain("on GitHub's `windows-latest` runner image");
    // Unattended (Windows Server only) and no browser for a machine that dials out: the installer's own refusals.
    const plan = read('desktop/installer/RpaInstall.Plan.ps1');
    expect(plan).toContain("A machine that dials out to RPA Control runs unattended (-Unattended, Windows Server 2019 or later)");
    expect(plan).toContain('-WithBrowser is for a machine n8n connects to');
    // At most two replicas, in the chart and in the ECS module.
    expect(read('deploy/helm/rpa-browser/values.schema.json')).toMatch(/"replicas": \{ "type": "integer", "minimum": 1, "maximum": 2,/);
    expect(read('deploy/terraform/modules/aws-ecs-control/variables.tf')).toContain('contains([1, 2], var.desired_count)');
    expect(s).toContain('More than two is refused');
    expect(s).not.toMatch(/CNSA|conform/i);
  });
});

describe('the operator guide', () => {
  it('explains where the browser runs: compose, docker run, hosted, local, version matching, ws rules, TLS and certificates', () => {
    const s = section(doc.operator, '## Where the browser runs').replace(/\s+/g, ' ');
    for (const text of ['docker compose up -d browser', 'BROWSER_TOKEN', 'Private Network Endpoint', 'docker run', 'Browserless', 'Local Browser', 'npx playwright install chromium',
      'mcr.microsoft.com/playwright:v1.63.0', 'wss://', '.env.example', 'docker-compose.dev.yml', 'images/browser/gate', 'ws://browser:3000/', 'Playwright protocol',
      'show-trace', TOKEN_REFUSED, '(over CDP or a Browser Server, a live view attached to the page can also show the running step)',
      '`BROWSER_GATE_TOKEN_FILE`', '`BROWSER_GATE_TLS_KEY_FILE`', '`BROWSER_GATE_TLS_CERT_FILE`', '`BROWSER_GATE_HOST`', '`BROWSER_GATE_METRICS_HOST`',
      'gets no HTTP answer', 'closed 10 s after it opened', '10 s after its handshake', 'at most 256 connections', 'no limit per address', 'a new connection for each check',
      'both work in TLS mode too', '`BROWSER_GATE_HEALTH_TOKEN_FILE`', '`BROWSER_GATE_METRICS_TOKEN_FILE`', 'node /opt/rpa-browser/gate/healthcheck.mjs',
      'Without the file the gate opens no metrics port', "n8n's Node.js process trusts", '`NODE_EXTRA_CA_CERTS`', "not one from the operating system's certificate store",
      'which Node.js does not read by default', 'one whose name does not match the address', 'such as a certificate that is not yet valid', BROWSER_CERT_NOT_TRUSTED]) {
      expect(s, text).toContain(text);
    }
    expect(s).not.toContain('--use-system-ca');
    // No browser server without the gate, and no unauthenticated /healthz or /metrics.
    for (const gone of ['run-server --port', 'answers `200 ok`', '`0` turns them off']) expect(s, gone).not.toContain(gone);
  });

  it('prints the browser service from the real docker-compose.yml', () => {
    const compose = read('docker-compose.yml');
    const yaml = /```yaml\n([\s\S]*?)```/.exec(section(doc.operator, '## Where the browser runs'))?.[1];
    expect(yaml, 'a yaml block').toBeDefined();
    const lines = (yaml ?? '').split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
    const service = /^ {2}browser:\n(?:(?: {4}.*)?\n)+/m.exec(compose)?.[0] ?? '';
    expect(lines).toEqual(service.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')));
  });

  it('points to deploy/ for the browser service at scale', () => {
    const s = section(doc.operator, '## Where the browser runs');
    const at = s.slice(s.indexOf('**Deploy at scale.**')).replace(/\s+/g, ' ');
    for (const text of ['`deploy/`', '`deploy/helm/rpa-browser`', '`deploy/terraform/modules/k8s-browser`', '`deploy/terraform/modules/aws-ecs-browser`', '`deploy/terraform/examples/`',
      'the setup command', '`--browser-url`', 'N8N_API_KEY', 'RPA_BROWSER_TOKEN', '`example-connection-check.json`', 'queue mode', '`deploy/test/kind-e2e.sh`',
      '[`docs/deploy/kubernetes.md`](../deploy/kubernetes.md)', '[`docs/deploy/aws-ecs.md`](../deploy/aws-ecs.md)',
      'scales on session use (ECS, or Kubernetes with KEDA and Prometheus) or on CPU']) expect(at, text).toContain(text);
  });

  it('says where address checks run, and covers queue mode, the breaker, shutdown and installing', () => {
    const flat = (heading: string) => section(doc.operator, heading).replace(/\s+/g, ' ');
    for (const text of ['proxy', 'DNS', 'c-ares', '/etc/hosts', 'split-DNS', 'fail closed', 'Allowed Hosts']) expect(flat('### Address checks run in n8n'), text).toContain(text);
    for (const text of ['`EXECUTIONS_MODE=queue` on every n8n process', '~playwrightGuard:*', '+get +set +del +eval +select +ping +quit', 'allkeys-', 'Redis Cluster', 'fails closed',
      'at most one more login']) expect(flat('## Queue mode'), text).toContain(text);
    for (const text of ['Login Breaker Reset Key', 'manual executions', "Adding, replacing or removing the Site Login's TOTP Secret also counts as a changed login and gets one try",
      'The RPA Site Login credential has no id. Save the credential, then select it again on this node.']) expect(flat('## Login breaker and run lock'), text).toContain(text);
    for (const text of ['N8N_GRACEFUL_SHUTDOWN_TIMEOUT', 'Sites It May Load Files From', 'Sites Allowed in Embedded Frames', '`playwright_steps`', 'earlier approved version',
      'copy of **RPA: Approve by email**']) expect(flat('## Other settings'), text).toContain(text);
    expect(section(doc.operator, '## Install the node')).toContain('docker/n8n.Dockerfile');
  });

  it('explains the setup command once: its three ways, with the lines the command prints', () => {
    const s = section(doc.operator, '## The setup command').replace(/\s+/g, ' ');
    const control = read('packages/n8n-nodes-rpa/setup/control.mts');
    // One function says these lines for RPA Control and for RPA Queue, with the service's name filled in: each pair is
    // the text in the source and the line on the page. setup-credentials.test.ts runs the command and pins what it prints.
    for (const [source, said] of [
      [' is connected (credential ', 'RPA Control is connected (credential "RPA Control" (id …)). The test said: …'],
      [' is connected (credential ', 'RPA Queue is connected (credential "RPA Queue" (id …)). The test said: …'],
      [': it was kept as it is, so ', 'credential "<its name>" (id …): it was kept as it is, so <address> and '],
      ["'the key in --control-key-file'", ' and the key in --control-key-file were not used. To use them, change its RPA Control URL and Client Key in n8n.'],
      [' were not used. To use them, change its ', 'A credential your project has is kept as it is, and the command says so, as for RPA Control.'],
      [' URL and Client Key in n8n.', 'change its RPA Control URL and Client Key in n8n.'],
    ]) {
      expect(control, source).toContain(source);
      expect(s, said).toContain(said.trim());
    }
    for (const text of ['`setup --control <url> --control-key-file <file>`', '`--control-ca-file <file>`', 'The Windows machine is connected.', '`RPA Desktop Runner (<address>)`',
      '`--browser-url <ws-url>`', 'RPA_BROWSER_TOKEN', '(templates.md#rpa-import-and-approve-a-bot)',
      // The import form passes RPA Control on: the slot and the option by the names the node shows, and the flag.
      '`--control-pool <name>`', 'only passed on to the workflow file', '**Options → Pool Name for the Workflow File**', '**Through RPA Control**']) expect(s, text).toContain(text);
    // The setup command takes each flag named there.
    expect(readOptions(['setup', '--control', 'https://rpa.example.com', '--control-key-file', 'key.txt', '--control-ca-file', 'ca.pem', '--control-pool', 'erp', '--windows']))
      .toMatchObject({ windows: true, controlCaFile: 'ca.pem', controlPool: 'erp' });
  });
});

describe('the templates reference', () => {
  it('lists every template in the folder by file name and workflow name, and no other', () => {
    const files = readdirSync(new URL('packages/n8n-nodes-rpa/templates/', root)).filter((f) => f.endsWith('.json')).sort();
    const listed = [...doc.templates.matchAll(/^\| `([^`]+\.json)` \| `([^`]+)` \|/gm)];
    expect(listed.map((m) => m[1]).sort()).toEqual(files);
    for (const [, file, name] of listed) expect((JSON.parse(read(`packages/n8n-nodes-rpa/templates/${file}`)) as { name: string }).name, file).toBe(name);
    expect(doc.templates).toContain('packages/n8n-nodes-rpa/templates/');
  });

  it('documents both Data Tables column by column, and the data feed as the templates ship it', () => {
    for (const c of [...STEPS_TABLE_COLUMNS, ...RUN_TABLE_COLUMNS]) expect(doc.templates, c.name).toContain(`| \`${c.name}\` |`);
    for (const t of ['playwright_steps', 'playwright_runs']) expect(doc.templates).toContain(t);
    for (const status of ['pending', 'active', 'rejected', 'expired']) expect(doc.templates).toContain(`\`${status}\``);
    const flat = doc.templates.replace(/\s+/g, ' ');
    for (const text of ['Showing \\d+-\\d+ of (\\d+)', 'every host, form submission, download and pop-up handler', 'not their intents', 'look-alikes for `<`, `>` and `&`', 'an invisible space in each address', 'safety flags first',
      'Rejected Repaired steps can come back unchanged if the next repair produces the same steps as the same version. They reuse their row.']) expect(flat, text).toContain(text);
  });

  it('says the import form hands over a desktop bot through RPA Control when it passes RPA Control on, and on the direct connection otherwise', () => {
    const flat = doc.templates.replace(/\s+/g, ' ');
    const start = flat.indexOf('**A desktop bot, through RPA Control or direct.**');
    expect(start).toBeGreaterThan(0);
    const bullet = flat.slice(start, flat.indexOf('**Review and approve**', start));
    // With RPA Control passed on, the workflow file sets a desktop Run steps to a pool Through RPA Control; without it
    // the file sets no Desktop Connection, whose default is Direct.
    const builder = read('packages/n8n-nodes-rpa/nodes/Playwright/import/workflow.ts');
    expect(builder).toContain("this.viaControl ? { desktopConnection: 'control', controlTarget: 'pool', pool: this.controlPool ?? '' } : {}");
    expect(desktopConnectionProperties.find((p) => p.name === 'desktopConnection')?.default).toBe('direct');
    for (const name of ['desktopConnection', 'pool', 'waitForMachine']) {
      const field = desktopConnectionProperties.find((p) => p.name === name);
      expect(bullet, name).toContain(`**${field?.displayName}**`);
    }
    // The option by the name Import Steps shows.
    expect(read('packages/n8n-nodes-rpa/nodes/Playwright/description/options.ts')).toContain("displayName: 'Pool Name for the Workflow File'");
    for (const text of ['**Through RPA Control**', '**A Pool**', '**Options → Pool Name for the Workflow File**', '"only passed on to the workflow file"', 'no RPA Desktop Runner',
      '**Direct**', '**One Machine**', 'is 300 to start', 'machines migrate']) expect(bullet, text).toContain(text);
  });
});

describe('the architecture page', () => {
  it("says what the code does: the gate's default session limit, and a Windows package that is attested, not code-signed", () => {
    const architecture = read('docs/architecture.md');
    const gate = read('images/browser/gate/gate.mjs');
    const sessions = /intEnv\('BROWSER_GATE_MAX_SESSIONS', (\d+),/.exec(gate)?.[1];
    expect(sessions).toBe('4');
    expect(architecture).toContain('serves up to four sessions at a time (`BROWSER_GATE_MAX_SESSIONS`');
    expect(architecture).toContain(`token check, up to ${sessions} sessions`);
    expect(architecture).not.toMatch(/one session at a time|signed package/);
    expect(architecture).toContain('The Windows package is not code-signed');
  });

  it('draws every work queue status the protocol has, and no other', () => {
    const architecture = read('docs/architecture.md');
    const diagram = /^```mermaid\nstateDiagram-v2\n([\s\S]*?)^```/m.exec(architecture)?.[1] ?? '';
    const states = new Set([...diagram.matchAll(/^ *(\S+) --> (\S+?):/gm)].flatMap((m) => [m[1], m[2]]).filter((s) => s !== '[*]'));
    expect([...states].sort()).toEqual([...CONTROL_QUEUE_ITEM_STATUSES].sort());
  });
});
