// `npx n8n-nodes-rpa guide [--skill]`: prints AGENTS.md, the guide for coding agents that build RPA bots, or with --skill
// the builder skill. Both texts are the repository's own files, bundled into dist/setup.mjs when it is built (Vite's
// ?raw import), so the command prints them wherever it runs; the package also ships them as files (scripts/copy-assets.mjs).
import { parseArgs } from 'node:util';
import agents from '../../../AGENTS.md?raw';
import skill from '../../../skills/rpa-bot-builder/SKILL.md?raw';
import { usageError, type Outcome } from './envelope.mjs';
import { GUIDE_USAGE } from './options.mjs';

const COMMAND = 'guide';

/** `guide` with its arguments (after `guide`). */
export function guide(argv: string[]): Outcome {
  let values: { skill?: boolean; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: { json: { type: 'boolean' }, skill: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      strict: true,
      allowPositionals: true,
    }));
  } catch {
    return usageError(COMMAND, 'Unknown option.', GUIDE_USAGE);
  }
  if (values.help) return { env: { ok: true, command: COMMAND, data: { usage: GUIDE_USAGE } }, text: GUIDE_USAGE };
  if (positionals.length) return usageError(COMMAND, 'guide takes no arguments.', GUIDE_USAGE);
  const [file, text] = values.skill ? ['skills/rpa-bot-builder/SKILL.md', skill] : ['AGENTS.md', agents];
  return { env: { ok: true, command: COMMAND, data: { file, text } }, text };
}
