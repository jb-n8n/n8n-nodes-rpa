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
    // Work queues, RPA: Operations and the audit route through RPA Control (/v1/audit) shipped in 0.3, so the pages
    // describe them; the tests below pin what they say against the code.
    for (const [name, text] of Object.entries(doc)) {
      for (const word of ['endpoint-security', 'Endpoint security', 'work item']) {
        expect(text.toLowerCase(), `${name}: ${word}`).not.toContain(word.toLowerCase());
      }
    }
  });

  it('name Playwright only where they mean Playwright itself or a stored identifier', () => {
    // The earlier review (threat model) names Playwright itself: its server, what it exposes, and its package.
    const keep = ['playwright_steps', 'playwright_runs', REDIS_KEY_PREFIX, BREAKER_KEY, "Playwright's Browser Server protocol",
      'a Playwright server', 'what Playwright exposes', '`playwright-core`'];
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

  it("names every table of RPA Control's database", () => {
    const tables = new Set<string>();
    for (const f of readdirSync(new URL('images/control/migrations/', root)).filter((n) => n.endsWith('.sql'))) {
      for (const m of read(`images/control/migrations/${f}`).matchAll(/CREATE TABLE (?:IF NOT EXISTS )?([a-z_]+)/g)) tables.add(m[1]);
    }
    expect(tables.size).toBeGreaterThan(8);
    expect(tables).toContain('queues');
    expect(tables).toContain('items');
    for (const table of tables) expect(text, table).toContain(`\`${table}\``);
  });

  it('says what a restore to an earlier point does to work queue items, as the queue code does it', () => {
    const migrations = 'images/control/migrations/';
    const queues = read('images/control/src/queues.mjs');
    // The statuses an item can have.
    expect(read(`${migrations}0011_queue_items_served.sql`)).toContain("CHECK (status IN ('new', 'deferred', 'in_progress', 'done', 'failed', 'review'))");
    expect(text).toContain('status (`new`, `deferred`, `in_progress`, `done`, `failed`, `review`)');
    // A lock that runs out puts an item in review, never back to new; the claimer's late complete ends that review.
    expect(flat(read(`${migrations}0011_queue_items_served.sql`))).toContain('A lock that runs out puts an item in review, never back to new');
    expect(queues).toContain("`UPDATE items SET status = 'review', locked_until = NULL, updated_at = now()");
    expect(queues).toContain("reason: 'late_complete'");
    expect(text).toContain('goes to `review` once its lock has run out, never back to `new`, unless the bot that holds that lock reports first');
    // A complete under a lock the database does not hold is refused.
    expect(queues).toContain("if (row === undefined || !sameToken(row.lock_token, request.lockToken)) throw lockLost();");
    expect(text).toContain('A bot that still works on it is refused when it reports (`lock_lost`), as its lock is not in the restored database');
    // An add skips a reference the queue holds.
    expect(queues).toContain('ON CONFLICT (queue, reference) WHERE reference IS NOT NULL DO NOTHING');
    expect(text).toContain('A workflow that adds it again under the same reference adds it once: a reference the queue holds is skipped.');
    // Only an item in review is decided by hand.
    expect(queues).toContain("'Only an item in review can be resolved.'");
    expect(text).toContain('Only an item in `review` can be decided by hand: `control item resolve <id> --to new|done|failed`');
    // RPA Queue records no event for an add or a done: its queue events about items are these four. The fifth is
    // for a limit on runs at once, the sixth for a queue made.
    const events = read('images/control/src/audit.mjs');
    const list = events.slice(events.indexOf('export const AUDIT_EVENTS'), events.indexOf('export const AUDIT_DELIVERY'));
    expect([...list.matchAll(/'(queue\.[a-z.]+)':/g)].map((m) => m[1])).toEqual(['queue.item.failed', 'queue.item.review', 'queue.item.resolve', 'queue.peek', 'queue.feeds.limit', 'queue.create']);
    expect(text).toContain('RPA Queue records no event when an item is added or done');
  });

  it('says what RPA: Operations deletes and keeps, from its template', () => {
    const template = read('packages/n8n-nodes-rpa/templates/operations.json');
    expect(template).toMatch(/"name": "retentionDays",\s*"value": 90,/);
    expect(template).toContain("$getWorkflowStaticData('global')");
    expect(text).toContain('`playwright_runs` rows past its **Retention days** (90 by default) and `rejected` or `superseded` rows of `playwright_steps`');
    expect(text).toContain('in **RPA: Operations** the alerts it has mailed and its last retention passes');
  });

  it("says where the node's audit events wait on each route", () => {
    // A block comment's sentences, without its line starts.
    const direct = flat(read('packages/n8n-nodes-rpa/nodes/Playwright/audit/direct.ts').replace(/^\s*\* ?/gm, ''));
    expect(direct).toContain('Through RPA Control an event waits until it is stored');
    expect(direct).toContain('Events that wait when the process stops are lost on either route');
    expect(text).toContain('Posted to RPA Control (`audit.clientKeyFile`), each waits until RPA Control has stored it');
    expect(text).toContain('On either route, those still waiting when the process stops are lost');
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
    expect(security).toContain('only when it was made with the same key pair as that page\'s RPA Step Signing. Re-signing changes the binding and nothing else: the new approval is bound to this instance and to the RPA Site Login of the page\'s **Re-sign** node, which may not be the Site Login the approval was made for. Before anyone confirms, the page shows for each approval the Site Login it is bound to and the one it will be bound to, and marks it when they differ.');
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
    for (const file of ['server.mjs', 'worker-leg.mjs', 'console/console.mjs', 'audit.mjs', 'queues.mjs', 'item-read-route.mjs']) {
      for (const m of read(`images/control/src/${file}`).matchAll(/\bemit\('([a-z.-]+)'/g)) own.add(m[1]);
    }
    expect([...own].sort()).toEqual(['bot.run', 'console.refused', 'console.sign-in-refused', 'key.use', 'machine.connect', 'machine.disconnect', 'machine.duplicate', 'queue.peek']);
    const sentence = text.slice(text.indexOf('The others ('), text.indexOf('written with the change'));
    for (const event of own) expect(sentence, event).toContain(`\`${event}\``);
  });
});

describe('the threat model', () => {
  const text = flat(doc.threats);

  it('names the parts and the actors', () => {
    for (const part of ['n8n with the RPA node', 'The browser service', 'RPA Queue', 'RPA Control', 'The Windows machine', 'The identity provider', 'The SIEM', 'The chat model provider']) {
      expect(text, part).toContain(`**${part}**`);
    }
    for (const actor of ['Workflow editor', 'Approver', 'n8n admin', 'RPA Queue admin', 'RPA Control admin', "A machine's local user", 'The bot user', 'Someone on the network', 'Someone who can read a database']) {
      expect(text, actor).toContain(`**${actor}**`);
    }
  });

  it('answers each main threat, with a test or a page', () => {
    const table = doc.threats.slice(doc.threats.indexOf('## The main threats'), doc.threats.indexOf('## Accepted risks'));
    for (const threat of ['A bot changed after approval', 'A stolen client key', 'A work queue item run twice', 'A stolen enrollment token', 'A hostile machine', 'A hostile page or desktop app steering AI repair',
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

  it('says what a client key reaches, and that an audit key only posts audit events, as RPA Control checks it', () => {
    const audit = flat(read('images/control/migrations/0010_audit_keys.sql'));
    expect(audit).toContain('CHECK (NOT audit OR (cardinality(pools) = 0 AND cardinality(queues) = 0))');
    expect(audit).toContain('A key for pools or queues -- is refused on /v1/audit.');
    expect(text).toContain('An audit key reaches no pool or queue and only posts audit events; a key for pools or queues is refused on `/v1/audit`.');
    const row = doc.threats.split('\n').find((l) => l.startsWith('| **A stolen client key** |'))!;
    expect(row).toContain('the key reaches only its pools and queues, and an audit key only `POST /v1/audit`');
  });

  it('says that a lock that runs out puts a work queue item in review, and who takes it out', () => {
    expect(flat(read('images/control/migrations/0011_queue_items_served.sql'))).toContain('A lock that runs out puts an item in review, never back to new');
    const queues = read('images/control/src/queues.mjs');
    expect(queues).toContain("else if (request.submitted === true) [status, failureKind] = ['review', 'system'];");
    expect(queues).toContain("reason: 'late_complete'");
    expect(text).toContain('A queue item whose lock runs out goes to review, never back to `new`');
    const row = doc.threats.split('\n').find((l) => l.startsWith('| **A work queue item run twice** |'))!;
    expect(row).toContain('A lock that runs out puts the item in review, never back to `new`');
    expect(row).toContain('or by a late complete from the bot that held it');
  });

  it('keeps the earlier security review as its last section, marked with its date and scope, and the old page as a stub', () => {
    const earlier = doc.threats.slice(doc.threats.indexOf('\n## Earlier review\n'));
    expect(earlier.length).toBeGreaterThan(1000);
    expect(earlier.split('\n## ').length, 'the last section').toBe(2);
    expect(earlier).toContain('**October 2026, scope 0.1, superseded by the key-pair approvals in 0.3.**');
    expect(earlier).toContain('### Findings and fixes');
    expect(earlier).toContain('### Residual risk');
    const stub = read('docs/security-review.md');
    expect(stub.trim().split('\n').length).toBeLessThan(8);
    expect(stub).toContain('(reference/threat-model.md#earlier-review)');
  });
});
