// `npx n8n-nodes-rpa guide [--skill | --steps | --schema]`: prints AGENTS.md, the guide for coding agents that build RPA
// bots, or with --skill the builder skill, with --steps the step reference (docs/reference/steps.md), with --schema the
// step document's JSON Schema. Every text is the repository's own file, bundled into dist/setup.mjs when it is built
// (Vite's ?raw import), so the command prints it wherever it runs, with no web access; the package also ships AGENTS.md,
// the skill and the schema as files (scripts/copy-assets.mjs).
import agents from '../../../AGENTS.md?raw';
import steps from '../../../docs/reference/steps.md?raw';
import skill from '../../../skills/rpa-bot-builder/SKILL.md?raw';
import schema from '../../engine/schema/steps.schema.json?raw';
import { readArgs, usageAnswer } from './command.mjs';
import { usageError, type Outcome } from './envelope.mjs';
import { GUIDE_USAGE } from './options.mjs';

const COMMAND = 'guide';

/** `guide` with its arguments (after `guide`). */
export function guide(argv: string[]): Outcome {
  const args = readArgs(COMMAND, argv, GUIDE_USAGE, { skill: { type: 'boolean' }, steps: { type: 'boolean' }, schema: { type: 'boolean' } });
  if ('env' in args) return args;
  const { values, positionals } = args;
  if (values.help) return usageAnswer(COMMAND, GUIDE_USAGE);
  if (positionals.length) return usageError(COMMAND, 'guide takes no arguments.', GUIDE_USAGE);
  const picked = (['skill', 'steps', 'schema'] as const).filter((k) => values[k]);
  if (picked.length > 1) return usageError(COMMAND, 'Give one of --skill, --steps and --schema, or none for the guide.', GUIDE_USAGE);
  const [file, text] = {
    skill: ['skills/rpa-bot-builder/SKILL.md', skill],
    steps: ['docs/reference/steps.md', steps],
    schema: ['dist/schema/steps.schema.json', schema],
    guide: ['AGENTS.md', agents],
  }[picked[0] ?? 'guide'];
  return { env: { ok: true, command: COMMAND, data: { file, text } }, text };
}
