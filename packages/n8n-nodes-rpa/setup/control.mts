// --control: the RPA Control credential (rpaControlApi), so the RPA node reaches RPA Control: its work queues and the
// Windows machines.
// The address comes from --control, the client key from the file --control-key-file names (never from a flag; it is
// stored with the address it belongs to, rpa_ck_…@host:port), the optional CA certificate from --control-ca-file. They
// are checked as the node checks them (control.ts, with RPA Control's own address rule) before anything is sent to n8n. The credential is made in this run's project, or the one
// the project has is kept as it is; then it is tested as the node tests it: by n8n (POST /credentials/{id}/test) on the
// API key way, or on n8n's command line way by the installed node's own test, run here. The client key is never
// printed: the redactor knows it from the moment it is read.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadControlProtocol, rpaControlConfig } from '../nodes/Playwright/control.js';
import { clean, type Client } from './n8n-api.mjs';
import { detail, redactor, say, Stop, warn } from './io.mjs';
import { CONTROL, type Inputs, type Options } from './options.mjs';
import { credential, type Ref } from './ownership.mjs';
import { oneLine, type RunnerTest } from './runner.mjs';

/**
 * RPA Control's protocol module beside this command: dist/setup.mjs is the bundle, scripts/copy-assets.mjs puts the
 * module in dist/control. Every load of it from the bundle uses this one folder.
 */
export const PROTOCOL_DIR = new URL('./control/', import.meta.url).href;
/** The most a key or CA certificate file may hold. */
const MAX_FILE_BYTES = 65_536;

/** At most `max` bytes from an open file, and whether there was more. */
function readAtMost(fd: number, max: number): { bytes: Buffer; more: boolean } {
  const buffer = Buffer.alloc(max + 1);
  let length = 0;
  while (length < buffer.length) {
    const read = readSync(fd, buffer, length, buffer.length - length, null);
    if (read === 0) break;
    length += read;
  }
  return { bytes: buffer.subarray(0, Math.min(length, max)), more: length > max };
}

/**
 * A file's text, at most MAX_FILE_BYTES. One open file is checked and read, so the limit holds even when the file
 * changes meanwhile; it is opened without blocking, so a pipe is refused rather than waited on. Its path is never
 * printed: a key may have been typed in its place. A secret's file that others may read gets one line of advice, not a
 * refusal: a secret mounted into a container is often readable by all.
 */
function readFile(path: string, flag: string, secret: boolean): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    throw new Stop(`${flag}: the file could not be read${typeof code === 'string' && /^[A-Z]{1,16}$/.test(code) ? ` (${code})` : ''}. Nothing was sent to n8n.`, 2);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Stop(`${flag}: not a regular file (a pipe, a device or a folder): give the file itself. Nothing was sent to n8n.`, 2);
    const { bytes, more } = readAtMost(fd, MAX_FILE_BYTES);
    if (more) throw new Stop(`${flag}: give a file of at most 64 KiB. Nothing was sent to n8n.`, 2);
    if (secret && process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      warn(`${flag}: other users of this computer may read the file (mode ${(st.mode & 0o777).toString(8)}): make it readable by you alone (chmod 600).`);
    }
    return bytes.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * --control, --control-key-file and --control-ca-file read and checked: undefined without --control. Stops (exit 2)
 * before anything is sent on a file that cannot be read or a value the node would refuse (a key in a flag is refused
 * earlier, by readOptions). The key file holds the client key; it is stored with the --control address it belongs to
 * (rpa_ck_…@host:port). A key file that already holds that form is taken as it is, and the node refuses it when its
 * address is not the --control address.
 */
export async function readControl(options: Pick<Options, 'control' | 'controlKeyFile' | 'controlCaFile'>, dir: string = PROTOCOL_DIR): Promise<Inputs['control']> {
  if (options.control === undefined) return undefined;
  const key = readFile(options.controlKeyFile as string, '--control-key-file', true).trim();
  redactor.add(key);
  const ca = options.controlCaFile !== undefined ? readFile(options.controlCaFile, '--control-ca-file', false).trim() : '';
  const url = options.control.trim();
  const protocol = await loadControlProtocol(dir);
  let audience: string | undefined;
  try {
    audience = protocol.audienceOf(url);
  } catch {
    // The node's check below names the refused address.
  }
  const clientKey = key.includes('@') || audience === undefined ? key : `${key}@${audience}`;
  redactor.add(clientKey);
  const data = { url, clientKey, ...(ca ? { ca } : {}) };
  let origin: string;
  try {
    origin = rpaControlConfig(data, protocol).origin;
  } catch (err) {
    // The node's own message: it names the field, never its value.
    throw new Stop(`${(err as Error).message} (This run fills it from --control, --control-key-file and --control-ca-file.) Nothing was sent to n8n.`, 2);
  }
  return { data, origin };
}

/** The installed RPA node's own RPA Control test, loaded from n8n's folder: the code n8n runs when it tests the credential. */
async function nodeControlTest(folder: string, data: Record<string, unknown>): Promise<{ status: string; message: string }> {
  const dir = join(folder, 'nodes', 'node_modules', 'n8n-nodes-rpa', 'dist', 'nodes', 'Playwright');
  // The node is CommonJS: import() gives its exports by name, and as default.
  const load = async (file: string) => {
    const m: any = await import(/* @vite-ignore */ pathToFileURL(join(dir, file)).href);
    return { ...(m.default && typeof m.default === 'object' ? m.default : {}), ...m };
  };
  const tests = await load('credential-tests.js');
  const control = await load('control.js');
  if (typeof tests.rpaControlTestResult !== 'function' || typeof control.loadControlProtocol !== 'function') throw new Error('the RPA node installed in n8n has no test of RPA Control');
  return tests.rpaControlTestResult(data, await control.loadControlProtocol());
}

/**
 * Tests the RPA Control credential. On the API key way n8n runs the node's test (POST /credentials/{id}/test). On n8n's
 * command line way the installed node's own test runs here, with the values this run was given: a credential's values
 * are never read back from n8n, so one this run kept is not tested.
 */
async function testControl(inputs: Inputs, ref: Ref, data: Record<string, unknown> | undefined): Promise<RunnerTest> {
  const what = `credential "${clean(ref.name, ref.id)}" (id ${clean(ref.id)})`;
  let r: { status?: unknown; message?: unknown } | undefined;
  if (inputs.cli) {
    if (!data) {
      const message = "this run kept the credential your project has, and n8n's command line cannot test a credential.";
      detail(`not tested ${what}: ${message}`);
      return { result: 'untested', message };
    }
    detail(`testing  ${what}: this computer connects to RPA Control with the RPA node's own test`);
    try {
      r = await nodeControlTest(inputs.cli.folder, data);
    } catch (err) {
      const message = `the RPA node's own test could not run here (${oneLine(clean((err as Error)?.message), 200)}).`;
      detail(`not tested ${what}: ${message}`);
      return { result: 'untested', message };
    }
  } else {
    detail(`testing  ${what}: n8n connects to RPA Control`);
    const answer = await inputs.client.api('POST', `/credentials/${encodeURIComponent(ref.id)}/test`, undefined, { timeoutMs: 90_000 }).catch(() => undefined);
    if (answer?.status !== 200) {
      const scope = answer?.status === 403 ? ' For this command to test it, the API key needs the scope credential:read.' : '';
      const message = `${answer ? inputs.client.reason(answer) : 'no answer from n8n'}.${scope}`;
      detail(`not tested ${what} (${message})`);
      return { result: 'untested', message };
    }
    r = answer.json;
  }
  const message = oneLine(r?.message, 600);
  if (r?.status === 'OK') {
    detail(`tested   ${what}: ${message || 'OK'}`);
    return { result: 'connected', message: message || 'OK' };
  }
  detail(`tested   ${what}, and it failed: ${message || 'the test gave no reason'}`);
  return { result: 'failed', message: message || 'the test gave no reason' };
}

/**
 * --control: the project's RPA Control credential, made from this run's values when the project has none, else kept as
 * it is (its address and key change in n8n only; the run says so), then tested.
 */
export async function setupControl(inputs: Inputs, found: { mine?: any; others: any[] }, projectId: string | undefined): Promise<{ ref: Ref; test: RunnerTest }> {
  const control = inputs.control as NonNullable<Inputs['control']>;
  const made = await credential(inputs.client as Client, found, projectId, CONTROL, () => ({ ...control.data }), 'its address and client key change in n8n only');
  if (!made.created) {
    say(`Your project has the RPA Control credential "${clean(made.ref.name, made.ref.id)}" (id ${clean(made.ref.id)}): it was kept as it is, so ${control.origin} and the key in --control-key-file were not used. To use them, change its RPA Control URL and Client Key in n8n.`);
  }
  return { ref: made.ref, test: await testControl(inputs, made.ref, made.created ? control.data : undefined) };
}

/** The closing lines about RPA Control: connected, not connected with the reason, or not tested with why. */
export function closingControl(test: RunnerTest, ref: Ref): string[] {
  const name = `"${clean(ref.name, ref.id)}" (id ${clean(ref.id)})`;
  if (test.result === 'connected') return [`RPA Control is connected (credential ${name}). The test said: ${test.message}${/[.!?]$/.test(test.message) ? '' : '.'}`];
  if (test.result === 'untested') {
    return [`Whether RPA Control is connected is not known: the credential ${name} was not tested.`, `  Reason:     ${test.message}`, '  What to do: open the credential in n8n, which tests it as it opens.'];
  }
  return [`RPA Control is not connected yet (credential ${name}).`, `  Reason:     ${test.message}`, '  What to do: correct the address or the key file, delete that credential in n8n, and run this again; or change the credential in n8n.'];
}
