// Which service this image is: RPA Queue (the work queues for browser and Windows bots) or RPA Control (the Windows
// machines). One code base builds both images (the Dockerfile's targets queue and control), and the role is fixed in the
// image: the file `role` next to src/, written by the Dockerfile as root (mode 0444 in a folder root owns), which the
// service's non-root user cannot change or remove. No setting, flag, argument or database value is read for it.
// Without the file (a checkout of this folder: the tests, `npm start`) the role is control, as before the split.
//
// Everything that names the service follows the role from here, in one place: the product name in texts, the prefix of
// the settings (config.mjs reads only names with it), the prefix of the metrics, the audit source, the folders and
// the default host name of `init`, and what the service runs (the machine side; whether new work queues may be made).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The two roles. machines: the machine side runs (enrollment, machine and worker connections, data channels, pools).
 * newQueues: a work queue, or a client key that reaches one, may be made (RPA Control serves the queues an install made
 * on 0.3.0, for one release, and makes no new ones).
 */
export const ROLES = Object.freeze({
  queue: Object.freeze({
    name: 'queue',
    product: 'RPA Queue',
    settingsPrefix: 'RPA_QUEUE_',
    metricsPrefix: 'rpa_queue_',
    auditSource: 'rpa-queue',
    home: '/opt/rpa-queue',
    dataRoot: '/var/lib/rpa-queue',
    defaultHost: 'rpa-queue',
    machines: false,
    newQueues: true,
  }),
  control: Object.freeze({
    name: 'control',
    product: 'RPA Control',
    settingsPrefix: 'RPA_CONTROL_',
    metricsPrefix: 'rpa_control_',
    auditSource: 'rpa-control',
    home: '/opt/rpa-control',
    dataRoot: '/var/lib/rpa-control',
    defaultHost: 'rpa-control',
    machines: true,
    newQueues: false,
  }),
});

/** The role file the Dockerfile writes: `queue` or `control`, one line. */
export const ROLE_FILE = fileURLToPath(new URL('../role', import.meta.url));

/**
 * The role a role file names. No file: control. Anything else than `queue` or `control` (and a file that cannot be
 * read) throws, so a damaged image does not start as either.
 * @param {string} [path]
 * @param {(path: string, encoding: 'utf8') => string} [read] for tests
 */
export function readRole(path = ROLE_FILE, read = readFileSync) {
  let text;
  try {
    text = read(path, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return ROLES.control;
    throw new Error(`the role file ${path} cannot be read (${typeof err?.code === 'string' ? err.code : 'error'})`);
  }
  const name = String(text).trim();
  if (!Object.hasOwn(ROLES, name)) throw new Error(`the role file ${path} must hold queue or control`);
  return ROLES[name];
}

/** This image's role, read once when the service loads. */
export const IMAGE_ROLE = readRole();
/** The product name every text of this image uses. */
export const PRODUCT = IMAGE_ROLE.product;
/** A setting's full name in this image, from the part after the prefix (ADMIN_KEY_FILE). */
export const setting = (suffix) => `${IMAGE_ROLE.settingsPrefix}${suffix}`;
/** The one line RPA Control says about the work queues it still holds. */
export const QUEUES_DEPRECATED =
  `Work queues inside ${ROLES.control.product} are deprecated: new queues are made in ${ROLES.queue.product}, and this release is the last that serves them.`;
/** RPA Control's one sentence when asked for a new work queue or a client key that reaches one. */
export const QUEUES_MOVED =
  `Work queues live in ${ROLES.queue.product} now: ${ROLES.control.product} makes no new queue and no client key that reaches one, and serves the queues made before for this release only.`;
/** RPA Queue's one sentence when asked for enrollment tokens, machines, pools or a key for them. */
export const NO_MACHINES =
  `${ROLES.queue.product} holds the work queues only, so it has no enrollment tokens, machines or pools: those are in ${ROLES.control.product}.`;
