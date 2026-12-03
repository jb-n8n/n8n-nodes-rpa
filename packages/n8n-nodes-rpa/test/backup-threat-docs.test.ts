// The backup-and-restore page and the threat model state facts about the code: these tests keep them reachable, their
// links working, their numbers the code's, and their words within the naming and plain-words rules.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { USE_CASE_WORDS } from 'n8n-rpa-engine';
import { DIRECT_DELIVERY } from '../nodes/Playwright/audit/direct.js';
import { BREAKER_KEY } from '../nodes/Playwright/guard.js';
import { REDIS_KEY_PREFIX } from '../nodes/Playwright/redis-store.js';

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

const PAGES = {
  backup: 'docs/reference/backup-and-restore.md',
  threats: 'docs/reference/threat-model.md',
} as const;
type Page = keyof typeof PAGES;
const doc = Object.fromEntries(Object.entries(PAGES).map(([k, p]) => [k, read(p)])) as Record<Page, string>;

/** The text outside fenced code blocks. */
const prose = (text: string) => text.replace(/^```[\s\S]*?^```/gm, '');
/** The text with line breaks as spaces, so a phrase wrapped over two lines is found. */
const flat = (text: string) => text.replace(/\s+/g, ' ');

/** GitHub's heading anchors of a page: lower case, punctuation removed, spaces as hyphens, a repeat gets -1, -2. */
function anchors(path: string): string[] {
  const seen = new Map<string, number>();
  return prose(read(path)).split('\n').filter((l) => /^#{1,6} /.test(l)).map((l) => {
    const base = l.replace(/^#+ /, '').trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n ? `${base}-${n}` : base;
  });
}

/** A number of a constant in a source file, read by its name: `name: 10_000` or `name = 30 * 60 * 1000`. */
function constant(path: string, name: string): number {
  const m = new RegExp(`\\b${name}\\s*[:=]\\s*([0-9_ *]+)[,;]`).exec(read(path));
  expect(m, `${name} in ${path}`).not.toBeNull();
  return m![1].split('*').map((f) => Number(f.trim().replaceAll('_', ''))).reduce((a, b) => a * b, 1);
}

describe('the backup and threat model pages', () => {
  it('exist, and the security reference links both', () => {
    for (const path of Object.values(PAGES)) expect(existsSync(new URL(path, root)), path).toBe(true);
    const security = read('docs/reference/security.md');
    expect(security).toContain('(backup-and-restore.md)');
    expect(security).toContain('(threat-model.md)');
  });

  it('every relative link resolves, to a file and to a heading', () => {
    let checked = 0;
    for (const path of Object.values(PAGES)) {
      for (const m of prose(read(path)).matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = m[1];
        if (/^(https?:|mailto:)/.test(target)) continue;
        const [file, anchor] = target.split('#');
        const resolved = file ? new URL(file, new URL(path, root)) : new URL(path, root);
        expect(existsSync(resolved), `${path}: ${target}`).toBe(true);
        if (anchor && resolved.pathname.endsWith('.md')) {
          expect(anchors(decodeURIComponent(resolved.pathname.slice(new URL(root).pathname.length))), `${path}: ${target}`).toContain(anchor);
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(40);
  });

  it('names only repository files that exist', () => {
    const paths = new Set<string>();
    for (const text of Object.values(doc)) {
      for (const m of text.matchAll(/`((?:packages|docker|sandbox|docs|deploy|images|desktop)\/[A-Za-z0-9_./-]+|docker-compose(?:\.dev|\.queue)?\.yml)`/g)) paths.add(m[1]);
    }
    expect(paths.size).toBeGreaterThan(10);
    for (const p of paths) expect(existsSync(new URL(p, root)), p).toBe(true);
  });

  it('name no feature that is not shipped', () => {
    for (const [name, text] of Object.entries(doc)) {
      // n8n's own queue mode is n8n's; RPA Control's work queues are not described here.
      expect(text.replaceAll('queue mode', 'scaling mode').match(/\bqueues?\b/gi) ?? [], name).toEqual([]);
      for (const word of ['RPA: Operations', 'endpoint-security', 'Endpoint security', 'audit intake', '/v1/audit', 'work item']) {
        expect(text.toLowerCase(), `${name}: ${word}`).not.toContain(word.toLowerCase());
      }
    }
  });

  it('name Playwright only where they mean Playwright itself or a stored identifier', () => {
    const keep = ['playwright_steps', 'playwright_runs', REDIS_KEY_PREFIX, BREAKER_KEY, "Playwright's Browser Server protocol"];
    for (const [name, text] of Object.entries(doc)) {
      let rest = text;
      for (const k of keep) rest = rest.replaceAll(k, '');
      expect(rest.match(/^.*playwright.*$/gim) ?? [], name).toEqual([]);
    }
  });

  it('use no customer, brand or competitor words', () => {
    const words = /\b(dealers?|dealerships?|carmakers?|automakers?|uipath|automation anywhere|blue prism|power automate|orchestrator)\b/gi;
    for (const [name, text] of Object.entries(doc)) {
      expect(text.match(words) ?? [], name).toEqual([]);
      expect(text.match(new RegExp(USE_CASE_WORDS.source, 'gi')) ?? [], name).toEqual([]);
    }
  });

  it('follow the plain-words rules: no em dash, no promises, no claim of a standard', () => {
    for (const [name, raw] of Object.entries(doc)) {
      const text = prose(raw);
      expect(text, `${name}: em dash`).not.toContain('—');
      expect(text.match(/\b(simply|just|easy|seamless(ly)?|robust|leverage|guarantees?|ensures?|bulletproof|enterprise-grade|military-grade|bank-grade|best-in-class|world-class|unbreakable)\b/gi) ?? [], name).toEqual([]);
      expect(text.match(/\b(complian(t|ce)|certified|certification|SOC ?2|ISO ?27001|HIPAA|GDPR|PCI(-DSS)?|FedRAMP|NIST)\b/gi) ?? [], name).toEqual([]);
    }
  });
});

describe('the backup and restore page', () => {
  const text = flat(doc.backup);

  it('opens with the table of stores, then the procedures', () => {
    const first = doc.backup.indexOf('\n## ');
    expect(doc.backup.slice(first, first + 20)).toContain('## The stores');
    expect(doc.backup.slice(first)).toMatch(/^\n## The stores\n\n\| Store \| What it holds \| How often it changes \| What you lose without it \|/);
  });

  it("names every table of RPA Control's database (but the work queues')", () => {
    const tables = new Set<string>();
    for (const f of readdirSync(new URL('images/control/migrations/', root)).filter((n) => n.endsWith('.sql'))) {
      for (const m of read(`images/control/migrations/${f}`).matchAll(/CREATE TABLE (?:IF NOT EXISTS )?([a-z_]+)/g)) tables.add(m[1]);
    }
    expect(tables.size).toBeGreaterThan(8);
    for (const table of tables) {
      if (table === 'queues' || table === 'items') continue;
      expect(text, table).toContain(`\`${table}\``);
    }
  });

  it('links the signing-key text instead of copying it', () => {
    expect(doc.backup).toContain('(security.md#if-the-signing-key-is-lost-or-changed)');
  });

  it("states the code's numbers", () => {
    const audit = 'images/control/src/audit.mjs';
    expect(text).toContain(`${constant(audit, 'maxUnwritten').toLocaleString('en-US')} at most`);
    expect(text).toContain(`after ${constant(audit, 'retryDays')} days of failed delivery`);
    expect(text).toContain(`tried for ${DIRECT_DELIVERY.retryMs / 1000} seconds`);
    expect(text).toContain(`more than ${constant('images/control/src/console/session.mjs', 'IDLE_MS') / 60_000} minutes after the backup`);
    expect(text).toContain(`(${constant('images/control/protocol/limits.mjs', 'enrollmentTokenMaxHours')} hours at most)`);
  });

  it('gives a numbered list of what to do after a restore of RPA Control', () => {
    const start = doc.backup.indexOf('### What to do after the restore');
    expect(start).toBeGreaterThan(-1);
    const steps = doc.backup.slice(start).split('\n## ')[0].match(/^\d+\. /gm) ?? [];
    expect(steps.length).toBeGreaterThanOrEqual(6);
    // The step names the SQL that ends every console session at once, as the console page does.
    expect(flat(doc.backup.slice(start))).toContain('runs `DELETE FROM sessions` in RPA Control\'s database, as its owner or runtime role, and every console session ends at once');
  });

  it("says where n8n's instance id lives, which a key-pair approval names", () => {
    expect(text).toContain("n8n keeps its instance id in its database, or takes it from `N8N_INSTANCE_ID`, so restoring n8n's database keeps it.");
    expect(text).toContain('every key-pair approval refuses with `bind_mismatch` until it is re-signed ([below](#rebuilt-on-a-new-database)).');
  });

  it('gives the rebuild on a new database its way back: the Re-sign approvals page, no new approval and no transfer', () => {
    const start = doc.backup.indexOf('### Rebuilt on a new database');
    expect(start).toBeGreaterThan(-1);
    const part = flat(doc.backup.slice(start).split('\n### ')[0]);
    for (const s of ['Nothing needs to be approved again', 'Keep the same key pair, a requirement', 'one made with any other key, even a key the new n8n trusts, is approved again instead',
      'on one condition: their approvals were made there with the same key pair as RPA Step Signing here','**Re-sign approvals** page', 'an expiry no later than before', '`bot.rebind`', 'not a wall']) {
      expect(part, s).toContain(s);
    }
    // The CSV move is described with what the round trip keeps and what it does not.
    expect(part).toContain('keep every value an approval signs byte for byte');
    expect(part).toContain('an empty `approvedAt` or `expiresAt` comes back empty (null)');
  });

  it('the security reference says what the instance id in an approval guards against, and what it does not', () => {
    const security = flat(read('docs/reference/security.md'));
    expect(security).toContain('It guards against mistakes between environments');
    expect(security).toContain('It is not a wall against someone who runs another n8n with a copy of the `playwright_steps` table and the public key.');
    expect(security).toContain('Approving anything new needs the private key of RPA Step Signing, so that key is what to protect.');
    expect(security).toContain('only when it was made with the same key pair as that page\'s RPA Step Signing. Re-signing changes the instance binding and nothing else');
  });
});

describe('the audit events page', () => {
  it('says which of RPA Control\'s events wait in memory, how many, and that they are lost on a stop', () => {
    const text = flat(read('docs/reference/audit-events.md'));
    const max = constant('images/control/src/audit.mjs', 'maxUnwritten').toLocaleString('en-US');
    expect(text).toContain(`wait in RPA Control's memory while the database does not take them, at most ${max}`);
    expect(text).toContain('are lost if RPA Control stops before the database is back');
    // Every event written on its own (emit, not in a change's transaction) is named there.
    const own = new Set<string>();
    for (const file of ['server.mjs', 'worker-leg.mjs', 'console/console.mjs', 'audit.mjs']) {
      for (const m of read(`images/control/src/${file}`).matchAll(/\bemit\('([a-z.-]+)'/g)) own.add(m[1]);
    }
    expect([...own].sort()).toEqual(['bot.run', 'console.refused', 'console.sign-in-refused', 'key.use', 'machine.connect', 'machine.disconnect', 'machine.duplicate']);
    const sentence = text.slice(text.indexOf('The others ('), text.indexOf('written with the change'));
    for (const event of own) expect(sentence, event).toContain(`\`${event}\``);
  });
});

describe('the threat model', () => {
  const text = flat(doc.threats);

  it('names the parts and the actors', () => {
    for (const part of ['n8n with the RPA node', 'The browser service', 'RPA Control', 'The Windows machine', 'The identity provider', 'The SIEM', 'The chat model provider']) {
      expect(text, part).toContain(`**${part}**`);
    }
    for (const actor of ['Workflow editor', 'Approver', 'n8n admin', 'RPA Control admin', "A machine's local user", 'The bot user', 'Someone on the network', 'Someone who can read a database']) {
      expect(text, actor).toContain(`**${actor}**`);
    }
  });

  it('answers each main threat, with a test or a page', () => {
    const table = doc.threats.slice(doc.threats.indexOf('## The main threats'), doc.threats.indexOf('## Accepted risks'));
    for (const threat of ['A bot changed after approval', 'A stolen client key', 'A stolen enrollment token', 'A hostile machine', 'A hostile page or desktop app steering AI repair',
      'A secret reaching a log, an audit event or the model', 'A replica impersonating the leader', 'An editor avoiding the audit trail']) {
      const row = table.split('\n').find((l) => l.startsWith(`| **${threat}** |`));
      expect(row, threat).toBeDefined();
      expect(row!.match(/`(?:packages|images)\/[^`]+\.test\.[jt]s`/g)?.length ?? 0, threat).toBeGreaterThan(0);
    }
  });

  it('collects the accepted risks by link', () => {
    const risks = doc.threats.slice(doc.threats.indexOf('## Accepted risks'), doc.threats.indexOf('## Out of scope'));
    expect(risks).toContain('(security.md#accepted-risks)');
    expect(risks).toContain('(../../images/control/README.md#two-replicas)');
    expect(risks).toContain('(rpa-control-protocol.md#errors)');
    // Reading RPA Control's database is enough to hold the key the replicas share.
    expect(flat(risks)).toContain('Someone who can read RPA Control\'s database or a backup of it, and see the traffic between the two replicas, can read the admin requests');
  });

  it('says what a stolen enrollment token gives with approval of new machines off', () => {
    const row = doc.threats.split('\n').find((l) => l.startsWith('| **A stolen enrollment token** |'))!;
    const defaults = read('images/control/src/tokens.mjs');
    expect(defaults).toMatch(/TOKEN_DEFAULTS = Object\.freeze\(\{ uses: 1, hours: 24 \}\)/);
    expect(row).toContain('one use and 24 hours unless it was made wider');
    expect(row).toContain('the machine is `active` at once and is given its pool\'s runs, with the values those runs send it');
  });

  it('says that Require Signed Steps is a node setting no event records', () => {
    const row = doc.threats.split('\n').find((l) => l.startsWith('| **An editor avoiding the audit trail** |'))!;
    expect(row).toContain('**Require Signed Steps** is a setting of the node, so whoever may edit the workflow can turn it off; no event records the setting');
  });
});
