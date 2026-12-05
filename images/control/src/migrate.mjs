// The migration step: `node src/migrate.mjs` applies the pending migrations with the database settings of the service
// (the same DATABASE_* settings of the image's prefix, read by config.mjs) and exits 0, or logs one line and exits 1. The image's
// entrypoint runs it for `migrate` and `migrate-and-serve`. With one role this makes the service's own role the owner of
// the tables: for production give this step the owner role's settings and the service the runtime role's (README:
// Database roles).
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig } from './config.mjs';
import { migrate } from './db.mjs';
import { createLogger } from './log.mjs';
import { createPool } from './server.mjs';

/**
 * @param {{ env?: Record<string, string | undefined>, log?: ReturnType<typeof createLogger>, proc?: NodeJS.Process }} [options]
 */
export async function runMigrate({ env = process.env, log = createLogger(), proc = process } = {}) {
  let pool;
  let code = 1;
  try {
    const config = loadConfig(env);
    for (const warning of config.warnings) log.error(warning);
    pool = createPool(config.database, { log });
    const result = await migrate(pool, { allowAhead: config.database.allowNewerSchema, log: (m) => log.warn(m), role: config.role });
    log.info('migrated', { applied: result.applied.length, current: result.current });
    code = 0;
  } catch (err) {
    // A refused setting is said in its own sentence, as the service says it: it is not a migration that failed.
    if (err instanceof ConfigError) log.error(err.message);
    else log.error('cannot migrate', { error: err });
  }
  await pool?.end();
  proc.exitCode = code;
  log.flush(() => proc.exit(code));
}

function isMainModule() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) await runMigrate();
