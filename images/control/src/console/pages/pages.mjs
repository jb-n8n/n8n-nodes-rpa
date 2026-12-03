// The console's pages behind sign-in: Machines, Enrollment tokens, Client keys and Sessions. Each registers through the
// console's route() (console.mjs), which checks the session, the CSRF token of every POST and the role
// (session.mjs CONSOLE_RIGHTS) before the page runs. A page reads with the database handle it is given and changes
// things only through the functions the admin API calls (admin.mjs), so a rule (the limits of a token, the check of a
// key's name, what a revoke closes) has one implementation. Every list is at most PAGE_SIZE rows, ordered, with a search
// by the start of a name and a filter, and its count in the heading. GETs change nothing; a change is a POST.
import { keyPages } from './keys.mjs';
import { machinePages } from './machines.mjs';
import { sessionPages } from './sessions.mjs';
import { tokenPages } from './tokens.mjs';

/**
 * Registers every page.
 * @param {{ route: Function, pool: any, config: any, log: any, registry: any, workerLeg: any, now: () => number }} deps
 *   pool: the console's database handle (the leader's checked writes in the service)
 */
export function consolePages(deps) {
  machinePages(deps);
  tokenPages(deps);
  keyPages(deps);
  sessionPages(deps);
}
