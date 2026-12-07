// `npx n8n-nodes-rpa machines migrate [--apply]`: moves the workflows that reach a Windows machine directly, with the
// RPA Desktop Runner credential, to RPA Control. It finds every Run Steps node that uses the runner directly (Desktop
// Connection is Direct, set or by its default, and Runs On is not A browser) and, with --apply, switches it to
// Desktop Connection: Through RPA Control, Machine or Pool: One Machine, and the machine's name, through n8n's public API.
// Without --apply it only lists what it would do.
//
// The machine's name is never worked out: a runner credential holds an address and a token, and nothing that says which
// enrolled machine it is. The person names it, once per credential: --machine "<credential name>=<machine name>". The
// name is checked against RPA Control's machine list for the client key in --control-key-file (the list of its own pools,
// the same list as the node's List Machines): a name RPA Control does not list is reported, not switched and not
// replaced by a near one; a revoked or released machine is not a target.
//
// What changes in a workflow: on each switched node, Desktop Connection, Machine or Pool and Machine Name are set, and
// the RPA Control credential (one the workflow's own project owns or has shared in, never another project's; --control-credential
// picks one by name when there are several) takes the
// place of the RPA Desktop Runner credential. Every other node, parameter, connection and setting stays as it was; the
// nodes are read again just before the write. A workflow is switched whole or not at all: when one of its direct uses cannot be
// switched (no machine named, not enrolled, no credential for its project, a node changed meanwhile) none of them is, and
// the report says why. Before the write n8n's own test of the chosen credential says which RPA Control it reaches; it
// must be the --control address the names were checked at, or the workflow is left alone. A dry run makes no write call,
// not even that test. A published workflow
// is published again after the write, as n8n keeps the published version until another is published. Import Steps nodes,
// which only pass the runner credential on to the workflow file they make, are not uses.
//
// Secrets: the n8n API key comes from N8N_API_KEY only, the RPA Control client key from the file --control-key-file names;
// a key on the command line is refused. Nothing prints either of them.
import { RUNS_ON_DEFAULT } from '../nodes/Playwright/config.js';
import { loadControlProtocol, listRpaControlMachines, rpaControlConfig, RPA_CONTROL_CREDENTIAL } from '../nodes/Playwright/control.js';
import { failure, readArgs, usageAnswer } from './command.mjs';
import { PROTOCOL_DIR, readControl } from './control.mjs';
import { printable, usageError, type Outcome } from './envelope.mjs';
import { redactor, Stop } from './io.mjs';
import { clean, createClient, isLoopback, parseN8nUrl, type Client } from './n8n-api.mjs';
import { MACHINES_USAGE } from './options.mjs';
import { ownerProject } from './ownership.mjs';

const COMMAND = 'machines migrate';
const DEFAULT_URL = 'http://localhost:5678';
const RPA_NODE = 'n8n-nodes-rpa.playwright';
const RUNNER = 'rpaDesktopRunnerApi';
const SECRET_ON_ARGV = /rpa_(?:ak|ck|et|cs|ch|mt|ht)_/;
const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const fold = (name: string) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());

const FLAGS = {
  url: { type: 'string' },
  apply: { type: 'boolean' },
  control: { type: 'string' },
  'control-key-file': { type: 'string' },
  'control-ca-file': { type: 'string' },
  'control-credential': { type: 'string' },
  machine: { type: 'string', multiple: true },
} as const;

type Json = Record<string, any>;
type Result = 'ready' | 'no_machine' | 'not_enrolled' | 'revoked' | 'released' | 'switched' | 'saved_not_published' | 'changed' | 'failed' | 'held' | 'no_project' | 'no_credential' | 'several_credentials' | 'credential_mismatch';

/** One use of the direct runner: where it is, which credential, the machine asked for and what became of it. */
interface Use {
  workflow: { id: string; name: string };
  node: string;
  credential: { id: string; name: string };
  machine?: string;
  /** RPA Control's status of the machine, when it is listed. */
  status?: string;
  result: Result;
  note?: string;
  /** The RPA Control credential this use switches to (one the workflow's project owns or has shared in). */
  control?: { id: string; name: string };
  /** The project the credential was chosen for: the workflow's, as the listing said. */
  project?: string;
}

const failed = (code: string, message: string, fix: string, decidedBy: 'agent' | 'person' = 'person'): Outcome => failure(COMMAND, code, message, fix, decidedBy);

/** Whether a node is a Run Steps node that reaches a machine directly through the runner credential: its credential, or undefined. */
function directRunner(node: Json): { id: string; name: string } | undefined {
  if (node?.type !== RPA_NODE || node.parameters?.operation !== 'runSteps') return undefined;
  const connection = node.parameters?.desktopConnection;
  if (connection !== undefined && connection !== 'direct') return undefined;
  // A browser run never reads the runner credential: whatever it still holds is stale. Runs On is read as the node reads
  // it (operations/common.ts runsOn): without a value, its default, A browser.
  if ((node.parameters?.runsOn ?? RUNS_ON_DEFAULT) === 'browser') return undefined;
  const c = node.credentials?.[RUNNER];
  const id = typeof c?.id === 'string' || typeof c?.id === 'number' ? String(c.id) : '';
  return id && typeof c?.name === 'string' ? { id, name: c.name } : undefined;
}

/** The node switched to RPA Control and the machine: its Desktop Connection, Machine or Pool and Machine Name, and its credential. */
function switched(node: Json, machine: string, control: { id: string; name: string }): Json {
  const { [RUNNER]: _runner, ...credentials } = node.credentials ?? {};
  return {
    ...node,
    parameters: { ...node.parameters, desktopConnection: 'control', controlTarget: 'machine', machine },
    credentials: { ...credentials, [RPA_CONTROL_CREDENTIAL]: { id: control.id, name: control.name } },
  };
}

/** The `--machine` pairs: credential name (or id) → machine name, or the usage error. */
function mappings(values: string[]): Map<string, string> | Outcome {
  const map = new Map<string, string>();
  for (const pair of values) {
    const at = pair.lastIndexOf('=');
    const credential = at > 0 ? pair.slice(0, at).trim() : '';
    const machine = at > 0 ? pair.slice(at + 1).trim() : '';
    if (!credential || credential.length > 128 || !MACHINE_NAME.test(machine)) {
      return usageError(COMMAND, '--machine takes "<RPA Desktop Runner credential name or id>=<machine name>": the machine name is 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or digit.', MACHINES_USAGE);
    }
    if (map.has(credential) && map.get(credential) !== machine) {
      return usageError(COMMAND, 'One RPA Desktop Runner credential is named for two different machines: give it one --machine.', MACHINES_USAGE);
    }
    map.set(credential, machine);
  }
  return map;
}

/**
 * The RPA Control credential a workflow may use: one its own project owns or has shared in (n8n's list says which
 * projects each credential is shared with), named by --control-credential when given. Never one of another project.
 */
function credentialFor(items: Json[], project: string | undefined, name: string | undefined): { ref: { id: string; name: string } } | { result: Result; note: string } {
  if (project === undefined) return { result: 'no_project', note: 'n8n does not say which project owns the workflow, so no credential can be chosen for it' };
  const found = items.filter((c) => c?.type === RPA_CONTROL_CREDENTIAL && (name === undefined || c?.name === name)
    && Array.isArray(c?.shared) && c.shared.some((x: Json) => x?.id === project));
  if (found.length === 0) {
    return { result: 'no_credential', note: `the workflow's project has no RPA Control credential${name === undefined ? '' : ` named "${clean(name)}"`}: make or share one there (npx n8n-nodes-rpa setup --control …); this command never shares a credential` };
  }
  if (found.length > 1) {
    return { result: 'several_credentials', note: `the workflow's project has several RPA Control credentials (${found.map((c) => `"${clean(c.name)}"`).join(', ')}): name one with --control-credential` };
  }
  return { ref: { id: String(found[0].id), name: String(found[0].name) } };
}

const whereIs = (u: Use) => `"${clean(u.workflow.name, u.workflow.id)}" (id ${clean(u.workflow.id)}), node "${clean(u.node)}"`;
const line = (u: Use, applied: boolean): string => {
  const credential = `RPA Desktop Runner "${clean(u.credential.name, u.credential.id)}"`;
  const target = u.machine === undefined ? '' : ` -> machine "${clean(u.machine)}"`;
  const head = `${whereIs(u)}: ${credential}${target}`;
  switch (u.result) {
    case 'no_machine':
      return `${head}: no machine named. Give --machine "${clean(u.credential.name)}=<machine name>" (the name RPA Control shows for it).`;
    case 'not_enrolled':
      return `${head}: NOT ENROLLED. RPA Control lists no machine of that name for this client key; nothing is guessed, so this use is left as it is.`;
    case 'revoked':
      return `${head}: REVOKED. RPA Control refuses that machine; enroll it again under a name (rpa enroll), then name that one.`;
    case 'released':
      return `${head}: RELEASED. The machine must enroll again before runs can go to it.`;
    case 'ready':
      return `${head}: would switch${u.note ? ` (${u.note})` : ''}`;
    case 'switched':
      return `${head}: switched${u.note ? ` (${u.note})` : ''}`;
    case 'saved_not_published':
      return `${head}: saved, but not published again (${u.note}). Open it in n8n and publish it: n8n keeps the published version until then.`;
    case 'held':
      return `${head}: left alone: ${u.note}`;
    case 'no_project':
    case 'no_credential':
    case 'several_credentials':
    case 'credential_mismatch':
      return `${head}: NOT SWITCHED: ${u.note}.`;
    case 'changed':
      return `${head}: changed in n8n since it was listed, left alone. Run this again.`;
    default:
      return `${head}: FAILED (${u.note}). It is as it was.`;
  }
};

/** `machines migrate` with its arguments (after `machines`). */
export async function machinesCommand(argv: string[], deps: { protocolDir?: string } = {}): Promise<Outcome> {
  if (argv.some((a) => SECRET_ON_ARGV.test(a))) {
    return usageError(COMMAND, 'A key or token on the command line is refused: it stays in the shell history and the process list. The RPA Control client key goes in a file (--control-key-file), the n8n API key in N8N_API_KEY.', MACHINES_USAGE);
  }
  const read = readArgs(COMMAND, argv, MACHINES_USAGE, FLAGS);
  if ('env' in read) return read;
  const { values, positionals } = read;
  if (values.help) return usageAnswer(COMMAND, MACHINES_USAGE);
  if (positionals.length !== 1 || positionals[0] !== 'migrate') return usageError(COMMAND, 'The machines command is machines migrate.', MACHINES_USAGE);
  if (values.control === undefined || values['control-key-file'] === undefined) {
    return usageError(COMMAND, 'Give --control (the address of RPA Control) and --control-key-file (the file with a client key for the pools to move to): the machine names are checked against the machines RPA Control lists for that key.', MACHINES_USAGE);
  }
  const named = mappings(values.machine ?? []);
  if ('env' in named) return named;
  const apply = values.apply === true;

  const n8n = parseN8nUrl(values.url ?? DEFAULT_URL, '--url');
  if (n8n.problem !== undefined) return usageError(COMMAND, n8n.problem, MACHINES_USAGE);
  if (n8n.plaintext) return failed('PLAINTEXT_N8N', `${values.url} is http:// to another machine: the API key would cross the network unencrypted.`, "Use n8n's https:// address, or run this where n8n runs.");
  const apiKey = (process.env.N8N_API_KEY ?? '').trim();
  if (!apiKey) return failed('NO_API_KEY', 'No n8n API key: set N8N_API_KEY.', 'Make an API key in n8n (Settings, n8n API) as the owner or an admin, then: read -rs N8N_API_KEY && export N8N_API_KEY. Revoke it when this is done.');
  redactor.add(apiKey);

  // RPA Control first: the names are checked before n8n is asked for anything.
  let endpoint;
  let protocol;
  const dir = deps.protocolDir ?? PROTOCOL_DIR;
  try {
    const control = await readControl({ control: values.control, controlKeyFile: values['control-key-file'], controlCaFile: values['control-ca-file'] }, dir);
    protocol = await loadControlProtocol(dir);
    endpoint = rpaControlConfig(control!.data as { url: string; clientKey: string; ca?: string }, protocol);
  } catch (err) {
    if (err instanceof Stop) return failed('CONTROL_INPUT', err.message, 'Correct --control, --control-key-file or --control-ca-file.');
    throw err;
  }
  const listed = await listRpaControlMachines(endpoint, protocol);
  if (!listed.ok) return failed('CONTROL_REFUSED', listed.message, 'Check --control and the client key in --control-key-file.');
  const enrolled = new Map(listed.machines.map((m) => [fold(m.name), m]));

  const client = createClient({ base: n8n.base, apiKey, redact: redactor.redact });
  let first;
  try {
    first = await client.api('GET', '/workflows?limit=1');
  } catch (err) {
    return failed('N8N_UNREACHABLE', `n8n does not answer at ${n8n.origin} (${(err as Error).message.replace(/^.* failed: /, '')}).`, 'Check that n8n runs and the address is right (--url).');
  }
  if (first.status === 401 || first.status === 403) return failed('N8N_REFUSED', `n8n refused the API key (${client.reason(first)}).`, 'Make a new API key as the owner or an admin of n8n (Settings, n8n API).');
  if (first.status !== 200) return failed('N8N_ANSWER', `n8n answered ${client.reason(first)} at ${n8n.origin}.`, 'Check the address (--url), and that the public API is on.');
  const all = await client.listAll('/workflows');
  if (!all.ok) return failed('WORKFLOWS_NOT_LISTED', `Could not list the workflows (${client.reason(all.response)}).`, 'Make the API key as the owner or an admin of n8n.');

  // Every use: an archived workflow is not counted.
  const uses: Use[] = [];
  for (const w of all.items) {
    if (w?.isArchived === true || !Array.isArray(w?.nodes)) continue;
    for (const n of w.nodes) {
      const credential = directRunner(n);
      if (!credential) continue;
      const wanted = named.get(credential.name) ?? named.get(credential.id);
      const use: Use = { workflow: { id: String(w.id), name: String(w.name ?? w.id) }, node: String(n.name), credential, result: 'no_machine' };
      if (wanted !== undefined) {
        const m = enrolled.get(fold(wanted));
        // The name as RPA Control spells it; a name it does not list stays as typed, and is never replaced.
        use.machine = m?.name ?? wanted;
        use.status = m?.status;
        use.result = !m ? 'not_enrolled' : m.status === 'revoked' ? 'revoked' : m.status === 'released' ? 'released' : 'ready';
        if (use.result === 'ready' && m?.status === 'pending') use.note = 'pending: approve it in RPA Control before the workflow runs';
      }
      uses.push(use);
    }
  }

  // The credential each ready use switches to: one of the workflow's own project. Listed once.
  const lines: string[] = [];
  const projectOf = new Map(all.items.map((w) => [String(w.id), ownerProject(w, 'workflow')]));
  if (uses.some((u) => u.result === 'ready')) {
    const list = await client.listAll('/credentials');
    if (!list.ok) {
      const problem = failed('CREDENTIALS_NOT_LISTED', `n8n would not list its credentials, so the RPA Control credential of each project cannot be found (${client.reason(list.response)}).`, 'Make the API key as the owner or an admin of n8n (scope credential:list).');
      if (apply) return problem;
      lines.push(`Note: before --apply, ${(problem.env as { error: { message: string; fix: string } }).error.message} ${(problem.env as { error: { message: string; fix: string } }).error.fix}`);
    } else {
      for (const u of uses.filter((x) => x.result === 'ready')) {
        const picked = credentialFor(list.items, projectOf.get(u.workflow.id), values['control-credential']);
        if ('ref' in picked) Object.assign(u, { control: picked.ref, project: projectOf.get(u.workflow.id) });
        else Object.assign(u, picked);
      }
    }
  }
  // All or nothing per workflow: when one direct use cannot be switched, the others of that workflow stay as they are.
  const hold = (group: Use[], why: string) => group.filter((u) => u.result === 'ready').forEach((u) => Object.assign(u, { result: 'held', note: why }));
  const byWorkflow = new Map<string, Use[]>();
  for (const u of uses) byWorkflow.set(u.workflow.id, [...(byWorkflow.get(u.workflow.id) ?? []), u]);
  const blocker = (group: Use[]) => group.find((u) => u.result !== 'ready');
  for (const group of byWorkflow.values()) {
    const b = blocker(group);
    if (b) hold(group, `node "${clean(b.node)}" of the same workflow cannot be switched, and a workflow is switched whole or not at all`);
  }
  const ready = uses.filter((u) => u.result === 'ready');

  // The address of each credential is confirmed before anything is written: n8n's own test of it says which RPA Control
  // it reaches. A credential for another address than --control is not used (the names were checked there).
  const confirmed = new Map<string, string | undefined>();
  const confirm = async (ref: { id: string; name: string }): Promise<string | undefined> => {
    if (confirmed.has(ref.id)) return confirmed.get(ref.id);
    let why: string | undefined;
    try {
      const r = await client.api('POST', `/credentials/${encodeURIComponent(ref.id)}/test`, undefined, { timeoutMs: 90_000 });
      const said = typeof r.json?.message === 'string' ? r.json.message : '';
      if (r.status !== 200) why = `n8n could not test the credential "${clean(ref.name)}" (${client.reason(r)}), so its RPA Control address cannot be confirmed (the API key needs the scope credential:read)`;
      else if (r.json?.status !== 'OK' || !said.startsWith(`Connected to RPA Control at ${endpoint.origin}: `)) {
        why = `the credential "${clean(ref.name)}" does not reach the RPA Control at ${endpoint.origin} that the machine names were checked at (its own test says: ${clean(said).slice(0, 200) || 'nothing'})`;
      }
    } catch (err) {
      why = `the credential "${clean(ref.name)}" could not be tested (${clean((err as Error).message)})`;
    }
    confirmed.set(ref.id, why);
    return why;
  };

  if (apply) {
    for (const [id, group] of byWorkflow) {
      if (!group.every((u) => u.result === 'ready')) continue;
      const fail = (note: string) => group.forEach((u) => Object.assign(u, { result: 'failed', note }));
      let mismatch: string | undefined;
      for (const u of group) mismatch ??= await confirm(u.control as { id: string; name: string });
      if (mismatch) {
        group.forEach((u, i) => Object.assign(u, i === 0 ? { result: 'credential_mismatch', note: mismatch } : { result: 'held', note: 'the first node of this workflow cannot be switched, and a workflow is switched whole or not at all' }));
        continue;
      }
      let fresh;
      try {
        fresh = await client.api('GET', `/workflows/${encodeURIComponent(id)}`);
      } catch (err) {
        fail(clean((err as Error).message));
        continue;
      }
      if (fresh.status !== 200 || !Array.isArray(fresh.json?.nodes)) {
        fail(client.reason(fresh));
        continue;
      }
      const w = fresh.json as Json;
      // The project is read again from this answer: a workflow moved since the listing is not given a credential chosen for
      // its old project.
      const owner = Array.isArray(w.shared) ? w.shared.filter((x: Json) => x?.role === 'workflow:owner') : [];
      const nowIn = owner.length === 1 ? String(owner[0].projectId ?? owner[0].project?.id ?? '') : '';
      if (!nowIn || nowIn !== group[0].project) {
        hold(group, 'moved to another project while this ran (or its project cannot be read): run it again');
        continue;
      }
      // And the credential must still be owned by, or shared with, that project.
      const again = await client.listAll('/credentials');
      const still = again.ok && group.every((u) => again.items.some((c) => String(c?.id) === u.control?.id && Array.isArray(c?.shared) && c.shared.some((x: Json) => x?.id === nowIn)));
      if (!still) {
        hold(group, 'the RPA Control credential is no longer owned by or shared with the workflow\'s project (or n8n would not say): run it again');
        continue;
      }
      // Read again just now: every node must still be this direct use, or the workflow is left alone.
      const moved = group.filter((u) => directRunner(w.nodes.find((n: Json) => n.name === u.node) ?? {})?.id !== u.credential.id);
      if (moved.length) {
        moved.forEach((u) => Object.assign(u, { result: 'changed' }));
        hold(group, 'a node of this workflow changed in n8n since it was listed, and a workflow is switched whole or not at all');
        continue;
      }
      const nodes = w.nodes.map((n: Json) => {
        const use = group.find((u) => u.node === n.name);
        return use ? switched(n, use.machine as string, use.control as { id: string; name: string }) : n;
      });
      let put;
      try {
        put = await client.api('PUT', `/workflows/${encodeURIComponent(id)}`, { name: w.name, nodes, connections: w.connections, settings: w.settings ?? { executionOrder: 'v1' } });
      } catch (err) {
        fail(clean((err as Error).message));
        continue;
      }
      if (put.status !== 200 || !put.json?.id) {
        fail(client.reason(put));
        continue;
      }
      group.forEach((u) => Object.assign(u, { result: 'switched' }));
      if (w.active === true) {
        const versionId = put.json.versionId;
        let activated;
        try {
          activated = await client.api('POST', `/workflows/${encodeURIComponent(id)}/activate`, typeof versionId === 'string' ? { versionId } : undefined);
        } catch (err) {
          activated = { status: 0, json: null, text: clean((err as Error).message) };
        }
        if (activated.status !== 200 || activated.json?.active !== true) {
          group.forEach((u) => Object.assign(u, { result: 'saved_not_published', note: client.reason(activated as Awaited<ReturnType<Client['api']>>) }));
        }
      }
    }
  }

  const count = (r: Result) => uses.filter((u) => u.result === r).length;
  const done = uses.filter((u) => u.result === 'switched' || u.result === 'saved_not_published').length;
  const notDone = uses.length - (apply ? done : ready.length);
  const summary = apply
    ? { uses: uses.length, switched: done, notSwitched: notDone, notEnrolled: count('not_enrolled'), noMachine: count('no_machine'), failed: count('failed') }
    : { uses: uses.length, wouldSwitch: ready.length, notSwitched: notDone, notEnrolled: count('not_enrolled'), noMachine: count('no_machine') };
  // The first line says what was done: a run that wrote nothing (a second one, or one with nothing to switch) does not say it switched.
  const head = !apply ? 'Dry run: nothing was changed.' : done > 0 ? 'Switched to RPA Control.' : 'Nothing was switched.';
  const total = uses.length === 0
    ? 'No Run Steps node uses the RPA Desktop Runner credential directly.'
    : `${uses.length} ${uses.length === 1 ? 'use' : 'uses'} of the RPA Desktop Runner credential: ${apply ? `${done} switched` : `${ready.length} would switch`}, ${notDone} not.`;
  const text = [head, ...lines, ...uses.map((u) => line(u, apply)), total, ...(!apply && ready.length ? ['Run it again with --apply to switch them.'] : [])].join('\n');
  const data = {
    applied: apply,
    control: endpoint.origin,
    uses: uses.map((u) => ({ workflow: { id: clean(u.workflow.id), name: clean(u.workflow.name, u.workflow.id) }, node: clean(u.node), credential: { id: clean(u.credential.id), name: clean(u.credential.name, u.credential.id) }, ...(u.machine !== undefined ? { machine: printable(u.machine) } : {}), result: u.result, ...(u.note ? { note: u.note } : {}) })),
    summary,
  };
  // With --apply, a use that is still direct (or was saved and not published) is a failure a script must see; a clean no-op is not.
  const left = apply ? uses.filter((u) => u.result !== 'switched').length : 0;
  if (left > 0) {
    const error = { code: 'NOT_SWITCHED', message: `${left} of ${uses.length} ${uses.length === 1 ? 'use' : 'uses'} of the RPA Desktop Runner credential ${left === 1 ? 'was' : 'were'} not switched.`, fix: 'Read each line of the list (or data.uses with --json) for why, correct that, and run this again.', decidedBy: 'person' as const };
    return { env: { ok: false, command: COMMAND, error, data }, text };
  }
  return { env: { ok: true, command: COMMAND, data }, text };
}
