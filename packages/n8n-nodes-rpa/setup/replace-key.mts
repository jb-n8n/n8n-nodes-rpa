// `setup --replace-signing-key` on a key the project has, in the order that keeps every bot working and never lets a
// workflow that runs bots hold the new private key:
// 1. Before REPLACE is typed: whether the key is an HMAC (0.2) key or a key pair (n8n's own test of the credential, never
//    its data), what replacing an HMAC key loses, and every Run Steps node that holds the key. Through n8n's command line,
//    which cannot change a workflow this command did not make, a run with such nodes stops here, before anything changes.
// 2. After REPLACE, for an HMAC key and an RPA Step Verification this run makes: the 0.2 key, asked without echo (never
//    a flag, an environment variable or output; registered with the redactor before any use), checked against the
//    stored pw-steps/2 approvals when the run can read them (once more when it checks none), for that RPA Step
//    Verification's Legacy HMAC Key, and nowhere else.
// 3. setup.mts then makes RPA Step Verification, moves the nodes (moveHolders: check layout --fix's own choice of the
//    verify credential and its read-before-write and read-back), lists the workflows again (holdersNow) and writes the
//    key pair into RPA Step Signing only when every node moved and no Run Steps node holds the key; else it stops with
//    the key unchanged (keyNotReplaced), taking the unwritten key pair's public key out of an RPA Step Verification it
//    made.
import { verifyScript } from '../../engine/src/sign.js';
import { CREDENTIALS, MIN_SIGNING_KEY_LENGTH } from '../nodes/Playwright/config.js';
import { STEPS_TABLE } from '../nodes/Playwright/rows.js';
import { credIdOf, isRunSteps, moveToVerify, nodesOf, verifyFor } from './check-layout.mjs';
import { askHidden, redactor, say, Stop } from './io.mjs';
import { clean, type Client } from './n8n-api.mjs';
import type { Ref } from './ownership.mjs';

type Json = Record<string, any>;
/** The Run Steps nodes of one workflow that hold the signing key this run replaces. */
export interface Holder { workflow: Json; nodes: { node: Json; signing: Ref }[] }
export interface ReplacePlan {
  signing: Ref;
  /** What n8n's test of the key says it is; undefined when it could not be tested (n8n's command line, a refused test). */
  kind?: 'hmac' | 'pair';
  holders: Holder[];
  /** True when the 0.2 key is asked for: not a key pair, and this run makes the RPA Step Verification. */
  asksKey: boolean;
}

const HMAC_SIGNATURE = /^[0-9a-f]{64}$/;
const q = (x: { id?: unknown; name?: unknown }) => `"${clean(x.name, x.id)}" (id ${clean(x.id)})`;
const where = (h: Holder, node: Json) => `${q(h.workflow)}, node "${clean(node.name)}"`;
const FIRST = 'The 0.2 signing key, for the Legacy HMAC Key (not shown; Enter: go on without it): ';
const AGAIN = 'Again, the 0.2 signing key (not shown; Enter: go on without it): ';
const STOPPED = 'the bots approved in 0.2 stop until each is approved again, or until you paste the right key as the Legacy HMAC Key of RPA Step Verification in n8n';

/** Every Run Steps node of a workflow that is not archived and holds this RPA Step Signing, per workflow. */
export function holdersOf(workflows: Json[], signing: Ref): Holder[] {
  return workflows.filter((w) => w?.isArchived !== true).flatMap((w) => {
    const nodes = nodesOf(w).filter((n) => isRunSteps(n) && credIdOf(n, CREDENTIALS.signing) === signing.id).map((node) => ({ node, signing }));
    return nodes.length ? [{ workflow: w, nodes }] : [];
  });
}

/** What RPA Step Signing holds, by n8n's own test of it (its one sentence; never the credential's data). */
async function signingKind(client: Client, id: string): Promise<ReplacePlan['kind']> {
  const r = await client.api('POST', `/credentials/${encodeURIComponent(id)}/test`, undefined, { timeoutMs: 30_000 }).catch(() => undefined);
  const message = r?.status === 200 && r.json?.status === 'OK' && typeof r.json?.message === 'string' ? r.json.message : '';
  if (message === 'Signing key accepted') return 'hmac';
  return /Its fingerprint, for the instance policy: [0-9a-f]{64}\s*$/.test(message) ? 'pair' : undefined;
}

/**
 * Step 1: what the replacement means for this key, read before anything changes. Through n8n's command line with Run
 * Steps nodes that hold the key: stops, naming them, as the command line cannot move them.
 */
export async function planReplace(client: Client, signing: Ref, workflows: Json[], o: { cli: boolean; verifyMade: boolean }): Promise<ReplacePlan> {
  const holders = holdersOf(workflows, signing);
  if (o.cli && holders.length) {
    const nodes = holders.flatMap((h) => h.nodes.map(({ node }) => where(h, node))).join('; ');
    throw new Stop(`These Run Steps nodes hold ${q(signing)}, the key this would replace: ${nodes}. Through n8n's command line this run cannot change a workflow it did not make, so they would hold the new private key. Run this with an API key (--api-key): it moves them to RPA Step Verification before the new key is written. Nothing was changed.`, 2);
  }
  const kind = o.cli ? undefined : await signingKind(client, signing.id);
  return { signing, kind, holders, asksKey: kind !== 'pair' && o.verifyMade };
}

/** What step 1 says before REPLACE is typed: what an HMAC key's replacement loses, then the nodes it moves. */
export function planLines(p: ReplacePlan, verify: Ref | undefined): string[] {
  const lines: string[] = [];
  if (p.kind !== 'pair') {
    const lost = 'nothing can show it again afterwards, and without it every bot approved in 0.2 must be approved again, as an HMAC approval cannot be re-signed.';
    lines.push(p.kind === 'hmac'
      ? `This overwrites the 0.2 (HMAC) signing key in ${q(p.signing)}: ${lost}`
      : `If ${q(p.signing)} holds a 0.2 (HMAC) signing key, this overwrites it: ${lost}`);
    if (p.asksKey) lines.push('After REPLACE, paste that key when asked (it is not shown): it becomes the Legacy HMAC Key of the RPA Step Verification this run makes, so those bots go on running. Enter goes on without it.');
    else if (verify) lines.push(`RPA Step Verification ${q(verify)} is there already, and this run does not change it: paste that key there as its Legacy HMAC Key, if it is not there yet, so those bots go on running.`);
  }
  if (p.holders.length) {
    lines.push('Before the new key is written, these Run Steps nodes get RPA Step Verification in place of RPA Step Signing, so that no workflow that runs bots holds the new private key (each workflow is read again first; a published one is published again):');
    for (const h of p.holders) for (const { node } of h.nodes) lines.push(`  ${where(h, node)}`);
  }
  return lines;
}

/** The stored pw-steps/2 approvals (playwright_steps rows with an HMAC signature), or why there are none to check. */
async function storedHmacRows(client: Client): Promise<{ rows: Json[] } | { why: string }> {
  const tables = await client.listAll('/data-tables');
  if (!tables.ok) return { why: `n8n would not list its Data Tables (${client.reason(tables.response)}; the API key needs the scopes dataTable:list and dataTableRow:read)` };
  const steps = tables.items.filter((t) => t?.name === STEPS_TABLE);
  if (!steps.length) return { why: `n8n lists no Data Table ${STEPS_TABLE}` };
  const rows: Json[] = [];
  let why: string | undefined;
  for (const t of steps) {
    const r = await client.listAll(`/data-tables/${encodeURIComponent(String(t.id))}/rows`);
    if (!r.ok) why ??= `n8n would not give the rows of ${STEPS_TABLE} (${client.reason(r.response)}; the API key needs the scopes dataTable:list and dataTableRow:read)`;
    else rows.push(...r.items.filter((x) => HMAC_SIGNATURE.test(String(x?.signature ?? ''))));
  }
  return rows.length ? { rows } : { why: why ?? `${STEPS_TABLE} holds no 0.2 approval` };
}

/** True when the key verifies the row's pw-steps/2 signature, bound to no Site Login or to one of these. */
function checksRow(key: string, row: Json, siteLoginIds: string[]): boolean {
  let doc: unknown;
  try {
    doc = typeof row.steps === 'string' ? JSON.parse(row.steps) : row.steps;
  } catch {
    return false;
  }
  return ['', ...siteLoginIds].some((siteLoginId) => verifyScript(doc, key, { approvedBy: String(row.approvedBy ?? ''), signature: String(row.signature), ...(siteLoginId ? { siteLoginId } : {}) }));
}

/**
 * Step 1, after REPLACE: the 0.2 key, asked without echo, for the Legacy HMAC Key of the RPA Step Verification this run
 * makes. Checked against the stored 0.2 approvals when the run can read one: a key that checks none is asked for once
 * more, then not used. Enter goes on without it. Undefined: none to use.
 */
export async function askLegacyKey(client: Client, siteLoginIds: string[]): Promise<string | undefined> {
  let stored: Awaited<ReturnType<typeof storedHmacRows>> | undefined;
  for (const question of [FIRST, AGAIN]) {
    const key = await askHidden(question);
    if (!key) {
      say(`Without the 0.2 signing key, ${STOPPED}.`);
      return undefined;
    }
    const last = question === AGAIN;
    // Too short to be one: never sent or printed, and not registered (the redactor would hide those letters everywhere).
    if (key.length < MIN_SIGNING_KEY_LENGTH) {
      say(`This is not a 0.2 signing key (those have at least ${MIN_SIGNING_KEY_LENGTH} characters)${last ? `, so none is used: ${STOPPED}.` : '.'}`);
      continue;
    }
    redactor.add(key);
    stored ??= await storedHmacRows(client);
    if ('why' in stored) {
      say(`No stored 0.2 approval could be read to check this key against (${stored.why}), so it was not checked: it becomes the Legacy HMAC Key as you pasted it.`);
      return key;
    }
    const row = stored.rows.find((x) => checksRow(key, x, siteLoginIds));
    if (row) {
      say(`This key checks the stored 0.2 approval of "${clean(row.name)}" version ${clean(row.version)}: it becomes the Legacy HMAC Key.`);
      return key;
    }
    say(last ? `This key does not check any stored 0.2 approval either, so it is not used: ${STOPPED}.` : 'This key does not check any stored 0.2 approval.');
  }
  return undefined;
}

/** What moveHolders did: the nodes moved, and each node it did not move with why (by nodeKey). */
export interface Moves { moved: { where: string; verify: Ref }[]; notMoved: Map<string, string> }
const nodeKey = (h: Holder, node: Json) => `${clean(h.workflow.id)}\n${clean(node.name)}`;

/**
 * Step 1, before the new key is written: on each workflow's Run Steps nodes, RPA Step Verification in place of RPA Step
 * Signing (check layout --fix's moveToVerify), the verify credential picked as --fix picks it. Says each node; nothing
 * is written to RPA Step Signing here.
 */
export async function moveHolders(client: Client, p: ReplacePlan): Promise<Moves> {
  const credentials = await client.listAll('/credentials');
  const items = credentials.ok ? credentials.items : [];
  const names = new Map<string, string>();
  for (const c of items) for (const s of Array.isArray(c?.shared) ? c.shared : []) if (typeof s?.id === 'string' && typeof s?.name === 'string') names.set(s.id, s.name);
  const moves: Moves = { moved: [], notMoved: new Map() };
  for (const h of p.holders) {
    const chosen = credentials.ok
      ? verifyFor(h.workflow, h.nodes.map((x) => x.node), items, (id) => names.get(id) ?? id)
      : { note: `n8n would not list the credentials again (${client.reason(credentials.response)})` };
    const done = 'note' in chosen ? { result: 'refused_before', line: `${chosen.note}.` } : await moveToVerify(client, { ...h, ...chosen });
    for (const { node } of h.nodes) {
      if (done.result === 'changed' && !('note' in chosen)) {
        say(`moved    ${where(h, node)}: RPA Step Verification ${q(chosen.verify)} in place of RPA Step Signing: ${done.line}`);
        moves.moved.push({ where: where(h, node), verify: chosen.verify });
      } else {
        say(`NOT MOVED ${where(h, node)}: ${done.line}`);
        moves.notMoved.set(nodeKey(h, node), done.line.replace(/\.$/, ''));
      }
    }
  }
  return moves;
}

/** The Run Steps nodes that hold the key now, from n8n's list of the workflows read again; or why it could not be read. */
export async function holdersNow(client: Client, signing: Ref): Promise<{ still: Holder[] } | { unread: string }> {
  const fresh = await client.listAll('/workflows');
  return fresh.ok ? { still: holdersOf(fresh.items, signing) } : { unread: `n8n would not list the workflows again (${client.reason(fresh.response)})` };
}

/**
 * The nodes that keep the key: those the workflows listed again show, and those a move did not reach (a move saved as a
 * draft leaves the published version holding it, which the list does not show).
 */
export function stillHolding(now: Holder[], plan?: ReplacePlan, moves?: Moves): Holder[] {
  const listed = new Set(now.flatMap((h) => h.nodes.map(({ node }) => nodeKey(h, node))));
  const notReached = (plan?.holders ?? []).map((h) => ({ ...h, nodes: h.nodes.filter(({ node }) => moves?.notMoved.has(nodeKey(h, node)) && !listed.has(nodeKey(h, node))) }));
  return [...now, ...notReached.filter((h) => h.nodes.length)];
}

/** What a stop before the new key is written knows: what this run planned, made and moved. */
export interface Unwind {
  signing: Ref; plan?: ReplacePlan; moves?: Moves;
  /** The RPA Step Verification the moved nodes hold, and whether this run made it (then with the 0.2 key, when given). */
  verify?: { ref: Ref; created: boolean; type: string };
  legacyKey?: string;
  /** The Key ID of the key pair this run made and did not write. */
  pairKeyId: string;
}

/**
 * The stop when the key pair is not written: the key in RPA Step Signing stays the old one. Says which nodes still hold
 * it and why, what this run changed already and what that means for the moved nodes, and what to do. An RPA Step
 * Verification this run made gets the public key of the unwritten key pair taken out again (it keeps its Legacy HMAC
 * Key), so the next run's line "add it to RPA Step Verification" is right as it stands.
 */
export async function keyNotReplaced(client: Client, u: Unwind, cause: { still: Holder[] } | { unread: string } | { refused: string }): Promise<string> {
  const moved = u.moves?.moved ?? [];
  const made = u.verify?.created ? u.verify.ref : undefined;
  const v = (ref: Ref) => `RPA Step Verification ${q(ref)}`;
  const hmac = u.plan?.kind !== 'pair';
  const parts = [`The key in ${q(u.signing)} was NOT replaced: it is still the old one, and no workflow that runs bots holds a new private key.`];
  if ('still' in cause) {
    const reason = (h: Holder, node: Json) => u.moves?.notMoved.get(nodeKey(h, node))
      ?? (moved.some((m) => m.where === where(h, node)) ? 'n8n did not keep the move' : 'it did not hold the key when this run listed the nodes to move: added or changed since');
    parts.push(`These Run Steps nodes still hold it: ${cause.still.flatMap((h) => h.nodes.map(({ node }) => `${where(h, node)} (${reason(h, node)})`)).join('; ')}.`);
  } else if ('unread' in cause) {
    parts.push(`${cause.unread}, so this run cannot tell that no Run Steps node holds it.`);
  } else {
    parts.push(cause.refused);
  }
  if (made || moved.length) {
    parts.push(`Already changed by this run: ${[made ? `${v(made)} made` : '', ...moved.map((m) => `${m.where} moved to ${v(m.verify)}`)].filter(Boolean).join('; ')}.`);
  }
  // What the moved nodes run now: their RPA Step Verification checks the approvals, RPA Step Signing no longer does.
  const toMade = moved.filter((m) => made && m.verify.id === made.id);
  if (toMade.length && made) {
    parts.push(!hmac
      ? `On the nodes moved to ${v(made)}, the bots approved with the old key pair stop until approved again: it does not hold that key's public key.`
      : u.legacyKey
        ? `The nodes moved to ${v(made)} keep working: it holds the 0.2 key as its Legacy HMAC Key.`
        : `On the nodes moved to ${v(made)}, the bots approved in 0.2 stop until each is approved again, or until you paste the 0.2 key there as its Legacy HMAC Key.`);
  }
  if (moved.length > toMade.length) {
    parts.push(`The nodes moved to an RPA Step Verification that was there already run what it checks: ${hmac ? 'the bots approved in 0.2 as long as it holds the 0.2 key as its Legacy HMAC Key' : "the bots approved with the old key pair as long as it holds that key's public key"}.`);
  }
  if (made && u.verify) {
    // The public key of the key pair that was never written: taken out again, so nothing trusts a key no one holds and
    // the next run's own key pair can be added under the same Key ID.
    const data = u.legacyKey ? { legacySecretKey: u.legacyKey } : {};
    const r = await client.api('PATCH', `/credentials/${encodeURIComponent(made.id)}`, { name: made.name, type: u.verify.type, data }).catch(() => undefined);
    parts.push(r?.status === 200
      ? `${v(made)} keeps ${u.legacyKey ? 'only its Legacy HMAC Key' : 'no key'}: the public key of the key pair this run made (Key ID ${u.pairKeyId}) was taken out again, as that key pair was never written.`
      : `${v(made)} still holds the public key of Key ID ${u.pairKeyId}, a key pair this run did not write (n8n would not take it out: ${r ? client.reason(r) : 'no answer'}): delete that public key there in n8n before you run this again.`);
  }
  const fix = 'still' in cause && cause.still.length ? `Fix ${cause.still.length === 1 && cause.still[0].nodes.length === 1 ? 'that node' : 'those nodes'} (each reason says how), then run` : 'Run';
  const again = u.verify
    ? ` That run finds ${v(u.verify.ref)} and does not change it${hmac && made && !u.legacyKey ? ' (paste the 0.2 key there as its Legacy HMAC Key first, if you have it)' : ''}; it prints the public key of the key pair it makes, to add there (Use This Instance).`
    : '';
  parts.push(`${fix} the same command again.${again}`);
  return parts.join(' ');
}
