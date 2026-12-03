// `npx n8n-nodes-rpa setup` (dist/setup.mjs, built by `pnpm test`) after an upgrade: it brings every shipped workflow the
// project has up to date (setup/sync.mts). Copies 0.2.0 shipped (no stamp, their names up to 0.2.0) are found by name
// and updated; one somebody changed is shown and kept unless they answer y; credentials stay; a second run writes nothing.
import { describe, expect, it } from 'vitest';
import { PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
import { SHIPPED_WORKFLOWS, stampOf, type ShippedWorkflow } from '../nodes/Playwright/shipped-workflows.js';
import { updatedNodes } from '../setup/template.mjs';
import { loadShipped, RELEASES, SYNCED, UNSTAMPED, type Workflow } from '../setup/sync.mjs';
import { API_KEY, n8n, run, runAtTerminal, type Wf } from './fixtures/fake-n8n-api.js';

const ENV = { N8N_API_KEY: API_KEY };
const setup = (url: string) => ['setup', '--verbose', '--url', url, '--approver', 'ops@example.com'];
const RPA = 'n8n-nodes-rpa.playwright';
/** The shipped workflows a project may have beside the form and the agent entry, but RPA: Operations (first shipped after 0.2.0). */
const FROM_020 = SYNCED.filter((k) => SHIPPED_WORKFLOWS[k].was !== null);
const released = (key: ShippedWorkflow): Workflow => RELEASES[UNSTAMPED][SHIPPED_WORKFLOWS[key].id];
const OLD_APPROVAL = SHIPPED_WORKFLOWS.approveByEmail.was;
const QUESTION = /Update ".+" \(id w-approve\) to version [^ ]+\? \(y\/N\) /;

/** A copy 0.2.0 shipped, as n8n holds it once imported and set up: n8n's ids, moved, credentials on the nodes that take them. */
function imported020(key: ShippedWorkflow, id: string, change?: (nodes: any[]) => void): Wf {
  const w = structuredClone(released(key));
  const nodes = w.nodes.map((n: any, i: number) => ({
    ...n, id: `${id}-${i}`, position: [n.position[0] + 20, n.position[1]],
    ...(n.type === RPA ? { credentials: { playwrightBrowserApi: { id: `c-b-${id}`, name: 'RPA Browser account' } } } : {}),
    ...(/emailSend$/.test(n.type) ? { credentials: { smtp: { id: `c-m-${id}`, name: 'SMTP account' } } } : {}),
  }));
  change?.(nodes);
  return { id, name: String(w.name), active: false, versionId: `v-${id}`, nodes, connections: w.connections, settings: { executionOrder: 'v1' } };
}
const byId = (fake: { state: { workflows: Wf[] } }, id: string) => fake.state.workflows.find((w) => w.id === id)!;
const creds = (w: { nodes: any[] }) => Object.fromEntries(w.nodes.filter((n) => n.credentials).map((n) => [n.name, n.credentials]));

describe('setup after an upgrade: every shipped workflow brought up to date', () => {
  it('the copies 0.2.0 shipped: found by their names up to 0.2.0, updated without a question, credentials kept; a second run writes nothing', async () => {
    const copies = FROM_020.map((k, i) => imported020(k, `w-${i}`));
    const fake = await n8n({ workflows: copies });
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain('(y/N)');
    FROM_020.forEach((k, i) => {
      const after = byId(fake, `w-${i}`);
      const t = loadShipped(k);
      expect(stampOf(after), k).toEqual({ id: SHIPPED_WORKFLOWS[k].id, version: PACKAGE_VERSION });
      expect(after.nodes.map((n) => n.name), k).toEqual(t.nodes.map((n) => n.name));
      expect(after.connections, k).toEqual(t.connections);
      // Its name stays: a person may have pointed something at it.
      expect(after.name, k).toBe(SHIPPED_WORKFLOWS[k].was);
      for (const [name, c] of Object.entries(creds(copies[i]))) expect(after.nodes.find((n) => n.name === name)?.credentials, `${k}: ${name}`).toEqual(c);
      expect(r.out).toContain(`Updated "${SHIPPED_WORKFLOWS[k].was}" (id w-${i}) from version ${UNSTAMPED} or earlier to ${PACKAGE_VERSION}.`);
    });

    const before = JSON.stringify(fake.state.workflows);
    const again = await run(setup(fake.url), ENV);
    expect(again.code, again.out).toBe(0);
    expect(again.out).not.toMatch(/Updated "|\(y\/N\)/);
    expect(JSON.stringify(fake.state.workflows)).toBe(before);
  });

  it('a copy somebody changed: what differs, by node; kept without a terminal and on n; updated on y, with its credentials', async () => {
    const edited = () => imported020('approveByEmail', 'w-approve', (nodes) => {
      nodes.find((n) => n.name === 'Mark pending').parameters.operation = 'get';
      nodes.push({ id: 'mine', name: 'Tell the team', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [0, 0], parameters: {} });
    });
    const fake = await n8n({ workflows: [edited()] });
    const shown = `The workflow "${OLD_APPROVAL}" (id w-approve) was changed in n8n since RPA ${UNSTAMPED} or earlier shipped it:\n  Added in n8n:          "Tell the team"\n  Changed in n8n:        "Mark pending"\n`;

    const quiet = await run(setup(fake.url), ENV);
    expect(quiet.code, quiet.out).toBe(0);
    expect(quiet.out).toContain(shown);
    expect(quiet.out).toContain('Not updated: without a terminal this command does not ask. To update it, run this command again at a terminal and answer y.');
    expect(quiet.out).toContain(`Kept "${OLD_APPROVAL}" (id w-approve) as it is, at version ${UNSTAMPED} or earlier.`);
    expect(byId(fake, 'w-approve').nodes).toEqual(edited().nodes);

    const no = await runAtTerminal(setup(fake.url), ENV, [[QUESTION, 'n']]);
    expect(no.code, no.out).toBe(0);
    expect(no.out).toContain(shown);
    expect(no.out).toContain(`Kept "${OLD_APPROVAL}" (id w-approve) as it is, at version ${UNSTAMPED} or earlier.`);
    expect(byId(fake, 'w-approve').nodes).toEqual(edited().nodes);

    const yes = await runAtTerminal(setup(fake.url), ENV, [[QUESTION, 'y']]);
    expect(yes.code, yes.out).toBe(0);
    const after = byId(fake, 'w-approve');
    expect(stampOf(after)).toEqual({ id: SHIPPED_WORKFLOWS.approveByEmail.id, version: PACKAGE_VERSION });
    expect(after.nodes.map((n) => n.name)).toEqual(loadShipped('approveByEmail').nodes.map((n) => n.name));
    for (const [name, c] of Object.entries(creds(edited()))) expect(after.nodes.find((n) => n.name === name)?.credentials, name).toEqual(c);
  });

  it('a form setup made with 0.2.0: updated without a question, what was set in it kept', async () => {
    const fake = await n8n();
    expect((await run(setup(fake.url), ENV)).code).toBe(0);
    const form = fake.state.workflows.find((w) => w.name === SHIPPED_WORKFLOWS.importForm.name)!;
    const credentials = creds(form);
    // As 0.2.0's setup left it: 0.2.0's nodes and connections with what this run set, and no stamp.
    const old = released('importForm');
    form.nodes = updatedNodes(form, old).map((n) => ({ ...n, ...(credentials[n.name] ? { credentials: credentials[n.name] } : {}) }));
    form.connections = old.connections;
    expect(stampOf(form)).toBeUndefined();

    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain('Not updated');
    const after = fake.state.workflows.find((w) => w.id === form.id)!;
    expect(stampOf(after)).toEqual({ id: SHIPPED_WORKFLOWS.importForm.id, version: PACKAGE_VERSION });
    expect(after.connections).toEqual(loadShipped('importForm').connections);
    for (const [name, c] of Object.entries(credentials)) expect(after.nodes.find((n) => n.name === name)?.credentials, name).toEqual(c);
  });
});
