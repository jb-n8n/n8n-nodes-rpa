// `npx n8n-nodes-rpa setup` (dist/setup.mjs, built by `pnpm test`) with the shipped workflows in the project
// (setup/sync.mts). Those of this version are left alone, and a second run writes nothing. One of another version is not
// one this version made: it is shown and kept unless the person answers y at a terminal; credentials stay.
import { describe, expect, it } from 'vitest';
import { PACKAGE_VERSION } from '../nodes/Playwright/guidance.js';
import { SHIPPED_WORKFLOWS, stampOf, withStamp, type ShippedWorkflow } from '../nodes/Playwright/shipped-workflows.js';
import { loadShipped, SYNCED } from '../setup/sync.mjs';
import { API_KEY, n8n, run, runAtTerminal, type Wf } from './fixtures/fake-n8n-api.js';

const ENV = { N8N_API_KEY: API_KEY };
const setup = (url: string) => ['setup', '--verbose', '--url', url, '--approver', 'ops@example.com'];
const RPA = 'n8n-nodes-rpa.playwright';
/** A version before this package's. */
const OLD = '0.1.9';
const APPROVAL = SHIPPED_WORKFLOWS.approveByEmail.name;
const QUESTION = /Update ".+" \(id w-approve\) to version [^ ]+\? \(y\/N\) /;

/**
 * A shipped workflow as n8n holds it once imported and set up: n8n's ids, moved, credentials on the nodes that take
 * them. Stamped `version` (this package's unless given), `change` made to its nodes.
 */
function imported(key: ShippedWorkflow, id: string, version = PACKAGE_VERSION, change?: (nodes: any[]) => void): Wf {
  const w = withStamp(loadShipped(key), { id: SHIPPED_WORKFLOWS[key].id, version });
  const nodes = structuredClone(w.nodes).map((n: any, i: number) => ({
    ...n, id: `${id}-${i}`, position: [n.position[0] + 20, n.position[1]],
    ...(n.type === RPA ? { credentials: { playwrightBrowserApi: { id: `c-b-${id}`, name: 'RPA Browser account' } } } : {}),
    ...(/emailSend$/.test(n.type) ? { credentials: { smtp: { id: `c-m-${id}`, name: 'SMTP account' } } } : {}),
  }));
  change?.(nodes);
  return { id, name: String(w.name), active: false, versionId: `v-${id}`, nodes, connections: w.connections, settings: { executionOrder: 'v1' } };
}
const byId = (fake: { state: { workflows: Wf[] } }, id: string) => fake.state.workflows.find((w) => w.id === id)!;
const creds = (w: { nodes: any[] }) => Object.fromEntries(w.nodes.filter((n) => n.credentials).map((n) => [n.name, n.credentials]));

describe('setup with the shipped workflows in the project', () => {
  it('those of this version: left alone, nothing asked; a second run writes nothing', async () => {
    const copies = SYNCED.map((k, i) => imported(k, `w-${i}`));
    const fake = await n8n({ workflows: copies });
    const r = await run(setup(fake.url), ENV);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toMatch(/Updated "|\(y\/N\)/);
    SYNCED.forEach((k, i) => {
      const after = byId(fake, `w-${i}`);
      expect(after.nodes, k).toEqual(copies[i].nodes);
      expect(after.connections, k).toEqual(copies[i].connections);
    });

    const before = JSON.stringify(fake.state.workflows);
    const again = await run(setup(fake.url), ENV);
    expect(again.code, again.out).toBe(0);
    expect(again.out).not.toMatch(/Updated "|\(y\/N\)/);
    expect(JSON.stringify(fake.state.workflows)).toBe(before);
  });

  it('one of another version: what differs, by node; kept without a terminal and on n; updated on y, with its credentials', async () => {
    const edited = () => imported('approveByEmail', 'w-approve', OLD, (nodes) => {
      nodes.find((n) => n.name === 'Mark pending').parameters.operation = 'get';
      nodes.push({ id: 'mine', name: 'Tell the team', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [0, 0], parameters: {} });
    });
    const fake = await n8n({ workflows: [edited()] });
    const shown = `The workflow "${APPROVAL}" (id w-approve) is of RPA ${OLD}, not of this version (${PACKAGE_VERSION}), so this command cannot tell what was changed in it in n8n.\nIt differs from this version's:\n  Added in n8n:          "Tell the team"\n  Changed in n8n:        "Mark pending"\n`;

    const quiet = await run(setup(fake.url), ENV);
    expect(quiet.code, quiet.out).toBe(0);
    expect(quiet.out).toContain(shown);
    expect(quiet.out).toContain('Not updated: without a terminal this command does not ask. To update it, run this command again at a terminal and answer y.');
    expect(quiet.out).toContain(`Kept "${APPROVAL}" (id w-approve) as it is.`);
    expect(byId(fake, 'w-approve').nodes).toEqual(edited().nodes);

    const no = await runAtTerminal(setup(fake.url), ENV, [[QUESTION, 'n']]);
    expect(no.code, no.out).toBe(0);
    expect(no.out).toContain(shown);
    expect(no.out).toContain(`Kept "${APPROVAL}" (id w-approve) as it is.`);
    expect(byId(fake, 'w-approve').nodes).toEqual(edited().nodes);

    const yes = await runAtTerminal(setup(fake.url), ENV, [[QUESTION, 'y']]);
    expect(yes.code, yes.out).toBe(0);
    expect(yes.out).toContain(`Updated "${APPROVAL}" (id w-approve), of RPA ${OLD}, to version ${PACKAGE_VERSION}.`);
    const after = byId(fake, 'w-approve');
    expect(stampOf(after)).toEqual({ id: SHIPPED_WORKFLOWS.approveByEmail.id, version: PACKAGE_VERSION });
    expect(after.nodes.map((n) => n.name)).toEqual(loadShipped('approveByEmail').nodes.map((n) => n.name));
    for (const [name, c] of Object.entries(creds(edited()))) expect(after.nodes.find((n) => n.name === name)?.credentials, name).toEqual(c);
  });
});
