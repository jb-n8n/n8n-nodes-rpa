/**
 * The workflows that ship with the package (templates/<file>), by their names, with the numbered names they had up to
 * 0.2.0 (`was`). A workflow in n8n keeps the name it was imported or made with: the setup command finds the import form
 * and the coding agent access workflow by either name and gives an old-named one its new name when it writes it, and
 * every lookup by name accepts both. This is the one list of the old names; nothing else names them. A workflow first
 * shipped after 0.2.0 has none (`was` null).
 *
 * `id` names the shipped workflow in its stamp (below) for good: it never changes, whatever the workflow's name or file
 * becomes, and no two shipped workflows or patterns share one.
 */
export const SHIPPED_WORKFLOWS = {
  importForm: { id: 'import-and-approve-a-bot', name: 'RPA: Import and approve a bot', was: 'RPA: 5 Import a bot', file: 'import-and-approve-a-bot.json' },
  approveByEmail: { id: 'approve-by-email', name: 'RPA: Approve by email', was: 'RPA: 3 Approve steps', file: 'approve-by-email.json' },
  codingAgentAccess: { id: 'coding-agent-access', name: 'RPA: Coding agent access', was: 'RPA: 7 Agent entry', file: 'coding-agent-access.json' },
  oneTimeCode: { id: 'one-time-sign-in-code', name: 'RPA: One-time sign-in code', was: 'RPA: 6 One-time code', file: 'one-time-sign-in-code.json' },
  scheduledBot: { id: 'example-scheduled-bot', name: 'RPA example: Scheduled bot with self-repair', was: 'RPA: 2 Data feed', file: 'example-scheduled-bot.json' },
  connectionCheck: { id: 'example-connection-check', name: 'RPA example: Connection check', was: 'RPA: 0 Connection check', file: 'example-connection-check.json' },
  helloWorld: { id: 'example-hello-world', name: 'RPA example: Hello world', was: 'RPA: Hello world', file: 'example-hello-world.json' },
  operations: { id: 'operations', name: 'RPA: Operations', was: null, file: 'operations.json' },
  approvedSteps: { id: 'approved-steps', name: 'RPA: Approved steps', was: null, file: 'approved-steps.json' },
} as const;

export type ShippedWorkflow = keyof typeof SHIPPED_WORKFLOWS;
/** The shipped workflows that had another name up to 0.2.0. */
export type RenamedWorkflow = { [K in ShippedWorkflow]: (typeof SHIPPED_WORKFLOWS)[K]['was'] extends string ? K : never }[ShippedWorkflow];

/** A shipped workflow's name as a text names it for a reader whose n8n may still hold it under its old name. */
export const nameAndWas = (w: RenamedWorkflow): string => `${SHIPPED_WORKFLOWS[w].name} (named ${SHIPPED_WORKFLOWS[w].was} if it was imported from 0.2.0 or earlier)`;

/** The id in the stamp of a workflow pattern (template-src/patterns/<folder>/workflow.json). */
export const patternId = (folder: string): string => `pattern-${folder}`;

/**
 * The stamp: which shipped workflow this is, and the package version it shipped with. The build (scripts/build-templates.mjs
 * and scripts/build-patterns.mjs) writes it; nobody types it. It is the hidden parameter SHIPPED_WORKFLOW_PARAMETER on every
 * RPA node of the workflow: n8n keeps a node's parameters, and its editor keeps this one because the node declares it
 * (description/index.ts). A shipped workflow without an RPA node carries it in the text of a sticky note named
 * SHIPPED_WORKFLOW_STICKY instead. The setup command reads it to bring the workflow up to date (setup/sync.mts).
 */
export interface Stamp { id: string; version: string }
export const SHIPPED_WORKFLOW_PARAMETER = 'shippedWorkflow';
export const SHIPPED_WORKFLOW_STICKY = 'RPA workflow';
// node-type.ts RPA_NODE_TYPE: written out, so that build scripts can load this file as it is (it imports nothing).
const RPA_NODE = 'n8n-nodes-rpa.playwright';
const STICKY_NOTE = 'n8n-nodes-base.stickyNote';
const STAMP_TEXT = /Shipped with the RPA node: workflow `([a-z0-9-]+)`, version `([0-9A-Za-z.+-]+)`/;

/** The sticky note's text for a stamp. */
export const stampSticky = (stamp: Stamp): string =>
  `### ${SHIPPED_WORKFLOW_STICKY}\nShipped with the RPA node: workflow \`${stamp.id}\`, version \`${stamp.version}\`. After an upgrade, \`npx n8n-nodes-rpa setup\` brings this workflow up to date. Leave this note as it is.`;

const isStamp = (v: unknown): v is Stamp => !!v && typeof v === 'object' && typeof (v as Stamp).id === 'string' && typeof (v as Stamp).version === 'string'
  && (v as Stamp).id !== '' && (v as Stamp).version !== '';

/**
 * A workflow's stamp, or undefined: the one every RPA node carries (all the same, or none counts: a node copied from
 * another shipped workflow does not make this one that workflow), else the sticky note's when it has no RPA node.
 */
export function stampOf(workflow: { nodes?: unknown }): Stamp | undefined {
  const nodes = Array.isArray(workflow?.nodes) ? (workflow.nodes as Record<string, any>[]) : [];
  const rpa = nodes.filter((n) => n?.type === RPA_NODE);
  if (rpa.length) {
    const stamps = rpa.map((n) => n?.parameters?.[SHIPPED_WORKFLOW_PARAMETER]);
    const [first] = stamps;
    return isStamp(first) && stamps.every((s) => isStamp(s) && s.id === first.id && s.version === first.version) ? { id: first.id, version: first.version } : undefined;
  }
  const sticky = nodes.find((n) => n?.type === STICKY_NOTE && n?.name === SHIPPED_WORKFLOW_STICKY);
  const m = STAMP_TEXT.exec(String(sticky?.parameters?.content ?? ''));
  return m ? { id: m[1], version: m[2] } : undefined;
}

/**
 * The workflow with this stamp, as the build writes it: on every RPA node (a new one the last parameter), else in a sticky note
 * named SHIPPED_WORKFLOW_STICKY, made when it has none. Only the stamp changes.
 */
export function withStamp<W extends { nodes: Record<string, any>[] }>(workflow: W, stamp: Stamp): W {
  const value = { id: stamp.id, version: stamp.version };
  if (workflow.nodes.some((n) => n.type === RPA_NODE)) {
    return {
      ...workflow,
      nodes: workflow.nodes.map((n) => {
        // In its place when the node has one, else last.
        return n.type === RPA_NODE ? { ...n, parameters: { ...n.parameters, [SHIPPED_WORKFLOW_PARAMETER]: value } } : n;
      }),
    };
  }
  const content = stampSticky(stamp);
  if (workflow.nodes.some((n) => n.type === STICKY_NOTE && n.name === SHIPPED_WORKFLOW_STICKY)) {
    return { ...workflow, nodes: workflow.nodes.map((n) => (n.type === STICKY_NOTE && n.name === SHIPPED_WORKFLOW_STICKY ? { ...n, parameters: { ...n.parameters, content } } : n)) };
  }
  const left = Math.min(0, ...workflow.nodes.map((n) => (Array.isArray(n.position) ? Number(n.position[0]) || 0 : 0)));
  const top = Math.min(0, ...workflow.nodes.map((n) => (Array.isArray(n.position) ? Number(n.position[1]) || 0 : 0)));
  const sticky = {
    parameters: { content, height: 160, width: 380, color: 7 }, id: `rpa-workflow-${stamp.id}`, name: SHIPPED_WORKFLOW_STICKY, type: STICKY_NOTE, typeVersion: 1, position: [left, top - 260],
  };
  return { ...workflow, nodes: [...workflow.nodes, sticky] };
}

/** -1, 0 or 1 as version a is before, the same as or after b (1.2.3, with an optional -pre-release); undefined when one is not a version. */
export function compareVersions(a: string, b: string): number | undefined {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v);
  const [x, y] = [parse(a), parse(b)];
  if (!x || !y) return undefined;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) < Number(y[i]) ? -1 : 1;
  if (x[4] === y[4]) return 0;
  // A pre-release comes before its release.
  if (x[4] === undefined || y[4] === undefined) return x[4] === undefined ? 1 : -1;
  const [p, q] = [x[4].split('.'), y[4].split('.')];
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    if (p[i] === undefined || q[i] === undefined) return p[i] === undefined ? -1 : 1;
    const [m, n] = [/^\d+$/.test(p[i]) ? Number(p[i]) : p[i], /^\d+$/.test(q[i]) ? Number(q[i]) : q[i]];
    if (m !== n) return typeof m === typeof n ? (m < n ? -1 : 1) : typeof m === 'number' ? -1 : 1;
  }
  return 0;
}

/**
 * What each release shipped (setup/shipped-versions.json), with every workflow written out. The file holds a workflow
 * once: a release that shipped it as an earlier release did, but for its stamp, names that release instead
 * ("approve-by-email": "0.3.0"), and gets that release's workflow with its own stamp here.
 */
export function releasesOf<W extends { nodes: Record<string, any>[] }>(file: Record<string, Record<string, W | string>>): Record<string, Record<string, W>> {
  return Object.fromEntries(Object.entries(file).map(([version, workflows]) => [version, Object.fromEntries(Object.entries(workflows).map(([id, w]) => {
    if (typeof w !== 'string') return [id, w];
    const earlier = file[w]?.[id];
    if (!earlier || typeof earlier === 'string') throw new Error(`shipped-versions.json: ${version} names ${w} for ${id}, which does not hold it`);
    return [id, withStamp(earlier, { id, version })];
  }))]));
}
