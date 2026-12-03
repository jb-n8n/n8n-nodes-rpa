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
//    verify credential and its read-before-write and read-back) and only then writes the key pair into RPA Step Signing.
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
    if (!r.ok) why ??= `n8n would not give the rows of ${STEPS_TABLE} (${client.reason(r.response)}; the API key needs the scope dataTableRow:read)`;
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

/**
 * Step 1, before the new key is written: on each workflow's Run Steps nodes, RPA Step Verification in place of RPA Step
 * Signing (check layout --fix's moveToVerify), the verify credential picked as --fix picks it. Says each node, and the
 * ones left for step 3.
 */
export async function moveHolders(client: Client, p: ReplacePlan): Promise<void> {
  const credentials = await client.listAll('/credentials');
  const items = credentials.ok ? credentials.items : [];
  const names = new Map<string, string>();
  for (const c of items) for (const s of Array.isArray(c?.shared) ? c.shared : []) if (typeof s?.id === 'string' && typeof s?.name === 'string') names.set(s.id, s.name);
  const left: string[] = [];
  for (const h of p.holders) {
    const chosen = credentials.ok
      ? verifyFor(h.workflow, h.nodes.map((x) => x.node), items, (id) => names.get(id) ?? id)
      : { note: `n8n would not list the credentials again (${client.reason(credentials.response)})` };
    const done = 'note' in chosen
      ? { result: 'refused_before', line: `${chosen.note}.` }
      : { ...(await moveToVerify(client, { ...h, ...chosen })), verify: chosen.verify };
    for (const { node } of h.nodes) {
      if (done.result === 'changed') {
        say(`moved    ${where(h, node)}: RPA Step Verification ${q((done as { verify: Ref }).verify)} in place of RPA Step Signing: ${done.line}`);
      } else {
        say(`NOT MOVED ${where(h, node)}: ${done.line}`);
        left.push(where(h, node));
      }
    }
  }
  if (left.length) {
    say(`Left for step 3: ${left.join('; ')} ${left.length === 1 ? 'holds' : 'hold'} ${q(p.signing)}, which now holds the new private key. Run npx n8n-nodes-rpa check layout --fix once ${left.length === 1 ? 'its' : 'their'} project has one RPA Step Verification with the new public key (a draft: publish it in n8n), or pick RPA Step Verification and clear RPA Step Signing on each in n8n.`);
  }
}
