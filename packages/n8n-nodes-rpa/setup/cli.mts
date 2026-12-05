// The command's subcommands: `setup` (setup.mts, unchanged), `steps check` (check.mts), `explain` (explain.mts), `guide`
// (guide.mts), `workflow new` (patterns.mts), `workflow copy-entry` (copy-entry.mts), `site-login sheet`
// (site-login-sheet.mts), `control` (control-admin.mts: RPA Control's admin API), `machines migrate` (machines.mts), `keys`
// (keys.mts: the approval keys and the instance policy file), `check layout` (check-layout.mts) and `help`. Only setup,
// machines migrate and check layout reach n8n; control reaches RPA Control's admin listener, machines migrate also reads
// RPA Control's machine list with a client key, and keys sends its audit events to the receiver the instance policy
// names; the others work offline. All but setup share command.mts. With --json
// every command but setup prints one envelope (Envelope) and exits with its code (EXIT). What a person typed is never
// echoed: a secret may have been typed in the wrong place.
import { stepsCheck } from './check.mjs';
import { explain } from './explain.mjs';
import { guide } from './guide.mjs';
import { workflowCopyEntry } from './copy-entry.mjs';
import { workflowNew } from './patterns.mjs';
import { siteLoginSheet } from './site-login-sheet.mjs';
import { controlCommand } from './control-admin.mjs';
import { machinesCommand } from './machines.mjs';
import { keysCommand } from './keys.mjs';
import { checkLayout, type LayoutDeps } from './check-layout.mjs';
import { readArgs } from './command.mjs';
import { respond, usageError, type Outcome } from './envelope.mjs';
import { CLI_USAGE, COMMANDS, HELP_USAGE } from './options.mjs';

export { EXIT, respond, type Envelope, type EnvelopeError } from './envelope.mjs';

function help(argv: string[]): Outcome {
  // Its --help lists the commands, as help alone does.
  const read = readArgs('help', argv, HELP_USAGE);
  if ('env' in read) return read;
  const names = read.positionals.join(' ');
  const commands = COMMANDS.map((c) => ({ name: c.name, summary: c.summary, usage: c.help.split('\n')[0].replace(/^Usage: /, '') }));
  if (!names) return { env: { ok: true, command: 'help', data: { commands } }, text: CLI_USAGE };
  // `help steps` is `help steps check`, the only steps command; `help workflow` is every workflow command.
  const exact = COMMANDS.filter((c) => c.name === names);
  const some = exact.length ? exact : COMMANDS.filter((c) => c.name.split(' ')[0] === names);
  if (!some.length) return usageError('help', 'Unknown command.');
  const named = new Set<string>(some.map((c) => c.name));
  return { env: { ok: true, command: 'help', data: { commands: commands.filter((c) => named.has(c.name)) } }, text: some.map((c) => c.help).join('\n\n') };
}

const HELP_FLAGS = new Set(['help', '--help', '-h']);
/** The words that start the other commands: a `setup` after one of them is that command's argument, not setup. */
const COMMAND_WORDS = new Set(['steps', 'explain', 'guide', 'workflow', 'site-login', 'control', 'machines', 'keys', 'check', ...HELP_FLAGS]);

/**
 * Runs one command line (without node and the script) and returns its exit code. `commands.setup` is setup's own run
 * (setup.mts passes it in): it takes the whole line, as before the subcommands, and prints as it always has. Flags (and
 * their values) before `setup` still reach it (`--verbose setup`); a `setup` after another command's word does not
 * (`steps check setup` checks a file named setup).
 */
export async function runCli(argv: string[], commands: { setup?: (argv: string[]) => Promise<number>; protocolDir?: string; layout?: LayoutDeps } = {}): Promise<number> {
  const json = argv.includes('--json');
  const [first, second] = argv;
  const at = argv.indexOf('setup');
  if (at >= 0 && !argv.slice(0, at).some((word) => COMMAND_WORDS.has(word))) {
    if (!commands.setup) throw new Error('runCli: no setup command was given');
    return commands.setup(argv);
  }
  let outcome: Outcome;
  if (first === undefined) outcome = usageError('unknown', 'Say what to do: give one of the commands below.');
  else if (HELP_FLAGS.has(first)) outcome = help(argv.slice(1));
  else if (first === 'steps') outcome = second === 'check' ? stepsCheck(argv.slice(2)) : usageError('steps', 'Unknown command: the steps command is steps check.');
  else if (first === 'explain') outcome = await explain(argv.slice(1));
  else if (first === 'guide') outcome = guide(argv.slice(1));
  else if (first === 'workflow') {
    outcome = second === 'new' ? workflowNew(argv.slice(2))
      : second === 'copy-entry' ? await workflowCopyEntry(argv.slice(2))
        : usageError('workflow', 'Unknown command: the workflow commands are workflow new and workflow copy-entry.');
  }
  else if (first === 'control') outcome = await controlCommand(argv.slice(1));
  else if (first === 'machines') outcome = await machinesCommand(argv.slice(1), { protocolDir: commands.protocolDir });
  else if (first === 'keys') outcome = await keysCommand(argv.slice(1));
  else if (first === 'site-login') outcome = second === 'sheet' ? siteLoginSheet(argv.slice(2)) : usageError('site-login', 'Unknown command: the site-login command is site-login sheet.');
  else if (first === 'check') outcome = second === 'layout' ? await checkLayout(argv.slice(2), commands.layout) : { ...usageError('check', 'Unknown command: the check command is check layout.'), exit: 2 };
  else outcome = usageError('unknown', 'Unknown command.');
  const code = respond(outcome.env, json, outcome.text);
  return outcome.exit ?? code;
}
