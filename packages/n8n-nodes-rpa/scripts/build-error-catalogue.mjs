// Writes dist/error-catalogue.json, the error catalogue the package ships for coding agents: every code the RPA node
// gives, the node's guidance for it (the error's description in n8n) as the fix, who acts on it (agent or person), the
// causes a message names with their own fix, and where the errors reference explains each. It is made from the compiled
// node's own guidance (nodes/Playwright/guidance.ts, after tsc), so it says what n8n says; test/error-catalogue.test.ts
// keeps it, the errors reference and the agent entry in step. `npx n8n-nodes-rpa explain` decides with the same source.
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { errorCatalogue } = createRequire(import.meta.url)(join(root, 'dist', 'nodes', 'Playwright', 'guidance.js'));
writeFileSync(join(root, 'dist', 'error-catalogue.json'), `${JSON.stringify(errorCatalogue(), null, 2)}\n`);
