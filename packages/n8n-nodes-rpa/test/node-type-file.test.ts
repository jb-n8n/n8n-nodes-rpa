// What the n8n MCP's get_node_types tells an agent about the RPA node. n8n 2.45 builds it for a community node with
// @n8n/workflow-sdk's generateNodeTypeFile on the node's description, hidden properties left out (n8n's
// packages/cli/src/modules/mcp-registry/synthesize-type-def.ts). That generator drops `notice` properties, so every
// notice's guidance also sits in a builderHint (shown as @builderHint), and it throws on a malformed description, which
// would drop the node from the MCP. The snapshot is the file an agent reads: review its changes as such.
import { generateNodeTypeFile, type NodeTypeDescription } from '@n8n/workflow-sdk';
import type { INodeTypeDescription } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';
import { IMPORT_NOTICE } from '../nodes/Playwright/description/importSteps.js';
import { PASSWORD_WARNING, SUBMIT_SCOPE } from '../nodes/Playwright/description/fillForm.js';
import { SIGNED_STEPS_BUILDER_HINT } from '../nodes/Playwright/description/runSteps.js';
import { SIGN_INPUT_NOTICE, SIGN_STEPS_BUILDER_HINT } from '../nodes/Playwright/description/signSteps.js';
import { Playwright } from '../nodes/Playwright/Playwright.node.js';

/** n8n's synthesizeNodeTypeDef: the shape checks it makes first, hidden properties out, then the SDK's generator. */
function synthesize(description: INodeTypeDescription): string {
  const visible = { ...description, properties: description.properties.filter((p) => p.type !== 'hidden') };
  const connections = (c: INodeTypeDescription['inputs']) =>
    typeof c === 'string' || (Array.isArray(c) && c.every((x) => typeof x === 'string' || (typeof x.type === 'string' && (x.displayName === undefined || typeof x.displayName === 'string'))));
  const credentials = visible.credentials === undefined || visible.credentials.every((c) => typeof c.name === 'string' && (c.required === undefined || typeof c.required === 'boolean'));
  if (!Array.isArray(visible.group) || !Array.isArray(visible.properties) || !connections(visible.inputs) || !connections(visible.outputs) || !credentials) {
    throw new Error(`Cannot synthesize type definition for ${description.name}`);
  }
  return generateNodeTypeFile(visible as unknown as NodeTypeDescription);
}

const description = new Playwright().description;
const file = synthesize(description);
/** The generator's escaping in JSDoc (emitBuilderHint): `*\/`, `<` and `>`. */
const asJsDoc = (text: string) => text.replace(/\*\//g, '*\\/').replace(/</g, '&lt;').replace(/>/g, '&gt;');

describe('the RPA node as the n8n MCP shows it (generateNodeTypeFile)', () => {
  it('generates without throwing, for the node type the MCP names', () => {
    expect(file).toMatch(/^ \* RPA Node Types$/m);
    expect(file).toContain('export type PlaywrightNode');
  });

  it('every notice is a notice still for people, and its guidance reaches the MCP as a builder hint', () => {
    const notices = description.properties.filter((p) => p.type === 'notice');
    expect(notices.map((p) => p.name).sort()).toEqual(['importNotice', 'passwordWarning', 'signInputNotice', 'submitScope', 'unsignedNotice']);
    // The unsigned-steps notice tells people when turning signing off is theirs to choose; builders get a hint of their own.
    for (const text of [SIGNED_STEPS_BUILDER_HINT, SIGN_INPUT_NOTICE, SIGN_STEPS_BUILDER_HINT, SUBMIT_SCOPE, PASSWORD_WARNING, IMPORT_NOTICE]) {
      expect(file, text).toContain(asJsDoc(text));
      expect(file).toMatch(new RegExp(`@builderHint .*${asJsDoc(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    }
  });

  it('tells a coding agent to keep signing on and leave Sign Steps alone (AGENTS.md rules)', () => {
    expect(file).not.toContain('Only turn this off');
    expect(file).toMatch(/@builderHint Keep it on: a person approves every version\. A coding agent never turns it off, never turns on Allow Unsigned Writes, and never types steps here\./);
    expect(file).toMatch(/@builderHint .*A coding agent never adds, edits or runs Sign Steps, nor binds RPA Step Signing to it, except that running RPA: Coding agent access as the setup command made it, or a copy of it, is expected/);
    expect(file).toMatch(/@builderHint Keep it off\. A coding agent never turns it on/);
  });

  it('is the file in the snapshot', async () => {
    await expect(file).toMatchFileSnapshot('./__snapshots__/rpa-node-type-file.ts.snap');
  });
});
