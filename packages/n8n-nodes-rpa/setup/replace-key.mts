// `setup --replace-signing-key` on a key the project has, in the order that keeps every bot working and never lets a
// workflow that runs bots hold the new private key:
// 1. Before REPLACE is typed: every Run Steps node that holds the key. Through n8n's command line, which cannot change a
//    workflow this command did not make, a run with such nodes stops here, before anything changes.
// 2. setup.mts then makes RPA Step Verification, moves the nodes (moveHolders: check layout --fix's own choice of the
//    verify credential and its read-before-write and read-back), lists the workflows again (holdersNow) and writes the
//    key pair into RPA Step Signing only when every node moved and no Run Steps node holds the key; else it stops with
//    the key unchanged (keyNotReplaced), taking the unwritten key pair's public key out of an RPA Step Verification it
//    made.
import { CREDENTIALS } from '../nodes/Playwright/config.js';
import { credIdOf, isRunSteps, moveToVerify, nodesOf, verifyFor } from './check-layout.mjs';
import { say, Stop } from './io.mjs';
import { clean, type Client } from './n8n-api.mjs';
import type { Ref } from './ownership.mjs';

type Json = Record<string, any>;
/** The Run Steps nodes of one workflow that hold the signing key this run replaces. */
export interface Holder { workflow: Json; nodes: { node: Json; signing: Ref }[] }
export interface ReplacePlan {
  signing: Ref;
  holders: Holder[];
}

const q = (x: { id?: unknown; name?: unknown }) => `"${clean(x.name, x.id)}" (id ${clean(x.id)})`;
const where = (h: Holder, node: Json) => `${q(h.workflow)}, node "${clean(node.name)}"`;

/** Every Run Steps node of a workflow that is not archived and holds this RPA Step Signing, per workflow. */
export function holdersOf(workflows: Json[], signing: Ref): Holder[] {
  return workflows.filter((w) => w?.isArchived !== true).flatMap((w) => {
    const nodes = nodesOf(w).filter((n) => isRunSteps(n) && credIdOf(n, CREDENTIALS.signing) === signing.id).map((node) => ({ node, signing }));
    return nodes.length ? [{ workflow: w, nodes }] : [];
  });
}

/**
 * Step 1: what the replacement means for this key, read before anything changes. Through n8n's command line with Run
 * Steps nodes that hold the key: stops, naming them, as the command line cannot move them.
 */
export function planReplace(signing: Ref, workflows: Json[], o: { cli: boolean }): ReplacePlan {
  const holders = holdersOf(workflows, signing);
  if (o.cli && holders.length) {
    const nodes = holders.flatMap((h) => h.nodes.map(({ node }) => where(h, node))).join('; ');
    throw new Stop(`These Run Steps nodes hold ${q(signing)}, the key this would replace: ${nodes}. Through n8n's command line this run cannot change a workflow it did not make, so they would hold the new private key. Run this with an API key (--api-key): it moves them to RPA Step Verification before the new key is written. Nothing was changed.`, 2);
  }
  return { signing, holders };
}

/** What step 1 says before REPLACE is typed: the nodes it moves. */
export function planLines(p: ReplacePlan): string[] {
  const lines: string[] = [];
  if (p.holders.length) {
    lines.push('Before the new key is written, these Run Steps nodes get RPA Step Verification in place of RPA Step Signing, so that no workflow that runs bots holds the new private key (each workflow is read again first; a published one is published again):');
    for (const h of p.holders) for (const { node } of h.nodes) lines.push(`  ${where(h, node)}`);
  }
  return lines;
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
  /** The RPA Step Verification the moved nodes hold, and whether this run made it. */
  verify?: { ref: Ref; created: boolean; type: string };
  /** The Key ID of the key pair this run made and did not write. */
  pairKeyId: string;
}

/**
 * The stop when the key pair is not written: the key in RPA Step Signing stays the old one. Says which nodes still hold
 * it and why, what this run changed already and what that means for the moved nodes, and what to do. An RPA Step
 * Verification this run made gets the public key of the unwritten key pair taken out again, so the next run's line "add
 * it to RPA Step Verification" is right as it stands.
 */
export async function keyNotReplaced(client: Client, u: Unwind, cause: { still: Holder[] } | { unread: string } | { refused: string }): Promise<string> {
  const moved = u.moves?.moved ?? [];
  const made = u.verify?.created ? u.verify.ref : undefined;
  const v = (ref: Ref) => `RPA Step Verification ${q(ref)}`;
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
    parts.push(`On the nodes moved to ${v(made)}, the bots approved with the old key stop until approved again: it does not hold that key's public key.`);
  }
  if (moved.length > toMade.length) {
    parts.push(`The nodes moved to an RPA Step Verification that was there already run what it checks: the bots approved with the old key pair as long as it holds that key's public key.`);
  }
  if (made && u.verify) {
    // The public key of the key pair that was never written: taken out again, so nothing trusts a key no one holds and
    // the next run's own key pair can be added under the same Key ID.
    const r = await client.api('PATCH', `/credentials/${encodeURIComponent(made.id)}`, { name: made.name, type: u.verify.type, data: {} }).catch(() => undefined);
    parts.push(r?.status === 200
      ? `${v(made)} keeps no key: the public key of the key pair this run made (Key ID ${u.pairKeyId}) was taken out again, as that key pair was never written.`
      : `${v(made)} still holds the public key of Key ID ${u.pairKeyId}, a key pair this run did not write (n8n would not take it out: ${r ? client.reason(r) : 'no answer'}): delete that public key there in n8n before you run this again.`);
  }
  const fix = 'still' in cause && cause.still.length ? `Fix ${cause.still.length === 1 && cause.still[0].nodes.length === 1 ? 'that node' : 'those nodes'} (each reason says how), then run` : 'Run';
  const again = u.verify
    ? ` That run finds ${v(u.verify.ref)} and does not change it; it prints the public key of the key pair it makes, to add there (Use This Instance).`
    : '';
  parts.push(`${fix} the same command again.${again}`);
  return parts.join(' ');
}
