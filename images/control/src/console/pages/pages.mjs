// The console's pages behind sign-in: Machines, Enrollment tokens, Client keys, Queues and Sessions. Each registers through the
// console's route() (console.mjs), which checks the session, the CSRF token of every POST and the role
// (session.mjs CONSOLE_RIGHTS) before the page runs. A page reads with the database handle it is given and changes
// things only through the functions the admin API calls (admin.mjs, queues.mjs resolve), so a rule (the limits of a token, the check of a
// key's name, what a revoke closes) has one implementation. Every list is at most PAGE_SIZE rows, ordered, with a search
// by the start of a name and a filter, and its count in the heading. GETs change nothing; a change is a POST.
import { IMAGE_ROLE } from '../../role.mjs';
import { keyPages } from './keys.mjs';
import { machinePages } from './machines.mjs';
import { queuePages } from './queues.mjs';
import { sessionPages } from './sessions.mjs';
import { tokenPages } from './tokens.mjs';

/**
 * Registers every page.
 * @param {{ route: Function, pool: any, config: any, log: any, registry: any, workerLeg: any, now: () => number, queues?: any }} deps
 *   pool: the console's database handle (the leader's checked writes in the service); queues: the work queues
 *   (queues.mjs createQueues): the Queues page is registered with them only. config.role (the image's when the config
 *   has none): RPA Queue has no Machines and no Enrollment tokens page, and its Client keys page makes keys for queues
 *   only; RPA Control's Client keys page makes keys for pools only, and its Queues page is there while a queue exists
 */
export function consolePages(deps) {
  const role = deps.config.role ?? IMAGE_ROLE;
  if (role.machines) {
    machinePages(deps);
    tokenPages(deps);
  }
  keyPages(deps);
  if (deps.queues !== undefined) queuePages({ ...deps, newQueues: role.newQueues });
  sessionPages(deps);
}
