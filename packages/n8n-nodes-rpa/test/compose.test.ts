// The compose stacks as files: what a live proof showed and no other test reads. Read as text, the way readme.test.ts reads docker-compose.yml; no Docker is started.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { QUEUE_EXAMPLE } from '../setup/options.mjs';

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const STACKS = ['docker-compose.yml', 'docker-compose.queue.yml'] as const;

/** One service's block: from `  <name>:` to the next line indented by two spaces or less. */
function service(compose: string, name: string): string {
  const block = new RegExp(`^ {2}${name}:\\n(?:(?: {4}.*)?\\n)+`, 'm').exec(compose)?.[0];
  expect(block, `service ${name}`).toBeDefined();
  return block ?? '';
}

/** The services of a stack file, by name, in the file's order. */
function serviceNames(compose: string): string[] {
  const services = /^services:\n((?:(?: {2}.*)?\n)+)/m.exec(compose)?.[1] ?? '';
  return [...services.matchAll(/^ {2}([a-z0-9-]+):$/gm)].map((m) => m[1]);
}

/** The lines under a key of a service (`    <key>:`), up to the next line indented by four spaces or less. */
function under(block: string, key: string): string[] {
  const lines = block.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^ {4}${key}:`).test(l));
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^ {0,4}\S/.test(l));
  return end < 0 ? rest : rest.slice(0, end);
}

/** The networks a service is on, written as a list (`networks: [a, b]`) or as a map. */
function networksOf(block: string): string[] {
  const flow = /^ {4}networks: \[([^\]]*)\]$/m.exec(block);
  if (flow) return flow[1].split(',').map((x) => x.trim()).filter(Boolean);
  return under(block, 'networks').map((l) => /^ {6}([a-z0-9-]+):/.exec(l)?.[1]).filter((n): n is string => n !== undefined);
}

/** The volumes a service mounts, in the short form as written (`name:/path[:ro]`), without comments. */
function mountsOf(block: string): string[] {
  return under(block, 'volumes').map((l) => /^ {6}- ([^#\s]+)/.exec(l)?.[1]).filter((m): m is string => m !== undefined);
}

/** A service's environment, name to value as written. */
function envOf(block: string): Record<string, string> {
  return Object.fromEntries(under(block, 'environment').map((l) => /^ {6}([A-Z0-9_]+): (.*)$/.exec(l)).filter((m): m is RegExpExecArray => m !== null).map((m) => [m[1], m[2]]));
}

/** A top-level map of a stack file (`networks:`, `volumes:`): its text. */
const topLevel = (compose: string, key: string) => new RegExp(`^${key}:\\n((?:(?: {2}.*)?\\n)+)`, 'm').exec(compose)?.[1] ?? '';

/** Compose's own substitution for the forms used here: ${VAR:-default}, ${VAR:+replacement} and ${VAR}, innermost first. */
function substitute(value: string, env: Record<string, string>): string {
  let text = value;
  for (let last = ''; last !== text; ) {
    last = text;
    text = text.replace(/\$\{([A-Z0-9_]+)(?::([-+])([^{}]*))?\}/, (_, name: string, op?: string, word?: string) =>
      op === '+' ? (env[name] ? (word ?? '') : '') : env[name] || (word ?? ''));
  }
  return text;
}

/**
 * RPA Control's entrypoint list: each item as written (a block scalar as `|`), and the script of that block, its lines
 * without their indent and with compose's $$ as $.
 */
function controlEntrypoint(control: string): { args: string[]; script: string } {
  const lines = control.split('\n');
  const start = lines.findIndex((l) => l === '    entrypoint:');
  expect(start, 'an entrypoint').toBeGreaterThan(-1);
  const args: string[] = [];
  const script: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('      - ')) args.push(line.slice(8));
    else if (line.startsWith('        ') && args.at(-1) === '|') script.push(line.slice(8));
    else break;
  }
  return { args, script: `${script.join('\n')}\n`.replaceAll('$$', '$') };
}

/** Runs that script as the container does (sh -c <script> rpa-control <host> <secrets folder> migrate-and-serve), with only PATH and `env`. */
const runControlEntrypoint = (script: string) => (host: string, env: Record<string, string>) =>
  spawnSync('sh', ['-c', script, 'rpa-control', host, './control-secrets', 'migrate-and-serve'], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env } });

/** The address another machine reaches n8n at, and the address of this computer n8n is published on (desktop-bot.md). */
const PUBLIC_URL = /^\$\{RPA_N8N_PUBLIC_URL:-(.+)\}$/;
const BIND = /^\$\{RPA_N8N_BIND_ADDRESS:-127\.0\.0\.1\}:/;
/** RPA Control's service listener: every address of this computer unless RPA_CONTROL_BIND_ADDRESS names one, the same port inside. */
const CONTROL_PORT = '${RPA_CONTROL_BIND_ADDRESS:+${RPA_CONTROL_BIND_ADDRESS}:}${RPA_CONTROL_PORT:-443}:${RPA_CONTROL_PORT:-443}';

/**
 * The n8n editor's published port mapping and N8N_WEBHOOK_URL of a stack file, as written, and as they are when neither
 * RPA_N8N_PUBLIC_URL nor RPA_N8N_BIND_ADDRESS is set (urls, ports): what every stack must agree on by default.
 */
function n8nAddress(compose: string) {
  const written = [...compose.matchAll(/^\s*N8N_WEBHOOK_URL:\s*(\S+)\s*$/gm)].map((m) => m[1]);
  const published = [...service(compose, 'n8n').matchAll(/^\s*- "([^"]*):5678"/gm)].map((m) => m[1]);
  const urls = written.map((u) => PUBLIC_URL.exec(u)?.[1] ?? u);
  const ports = published.map((p) => p.replace(BIND, '127.0.0.1:'));
  return { urls, ports, written, published };
}

describe('the compose stacks', () => {
  it('the compose stacks set N8N_WEBHOOK_URL to the address they publish n8n at', () => {
    const variables: string[] = [];
    for (const [file, fallback] of [['docker-compose.yml', '5678'], ['docker-compose.queue.yml', '35678']] as const) {
      const compose = read(file);
      const { urls, ports } = n8nAddress(compose);
      expect(urls.length, `${file}: N8N_WEBHOOK_URL`).toBeGreaterThan(0);
      expect(ports, `${file}: one published editor port`).toHaveLength(1);
      // Never WEBHOOK_URL alone: n8n 2.45 prefers N8N_WEBHOOK_URL, and an override that sets only the old name is ignored.
      expect(compose, file).not.toMatch(/^\s*WEBHOOK_URL:/m);
      // One variable, with today's value as its default, in the published port and in every N8N_WEBHOOK_URL.
      const port = /^127\.0\.0\.1:\$\{([A-Z0-9_]+):-(\d+)\}$/.exec(ports[0]);
      expect(port, `${file}: the published port comes from one variable (${ports[0]})`).not.toBeNull();
      const [, variable, byDefault] = port ?? [];
      expect(byDefault, file).toBe(fallback);
      for (const url of urls) expect(url, file).toBe(`http://localhost:\${${variable}:-${fallback}}/`);
      variables.push(variable);
      // As compose resolves them: unset, set in .env, set to an empty value. The URL's port is the published port every time.
      for (const env of [{}, { [variable]: '48510' }, { [variable]: '' }] as Record<string, string>[]) {
        const published = substitute(ports[0], env);
        const at = new URL(substitute(urls[0], env));
        expect(['localhost', '127.0.0.1'], `${file} ${JSON.stringify(env)}`).toContain(at.hostname);
        expect(published, `${file} ${JSON.stringify(env)}`).toBe(`127.0.0.1:${at.port}`);
      }
    }
    // The queue stack runs beside the default one from the same folder and .env: a port set for one leaves the other's alone.
    expect(new Set(variables).size).toBe(2);
    expect(read('.env.example')).toMatch(new RegExp(`^# ${variables[0]}=5678$`, 'm'));
    expect(read('.env.example')).toContain(variables[1]);
    expect(read('docs/guides/browser-bot.md')).toContain(`set \`${variables[0]}\` in \`.env\``);
    // No other compose file of the repository publishes n8n or names its webhook address: nothing can disagree with these two.
    for (const file of readdirSync(new URL('.', root)).filter((f) => /^docker-compose.*\.ya?ml$/.test(f) && !(STACKS as readonly string[]).includes(f))) {
      const compose = read(file);
      expect(compose, file).not.toMatch(/WEBHOOK_URL/);
      expect(compose, file).not.toMatch(/:5678"/);
    }
  });

  it('a second copy runs beside the first: every published port and the project name come from .env, and the built images follow the project', () => {
    const compose = read('docker-compose.yml');
    const dev = read('docker-compose.dev.yml');
    const example = read('.env.example');
    // Every published port of the stack and of its dev override: 127.0.0.1, a variable with today's port as its default.
    // n8n's may name another address of this computer (RPA_N8N_BIND_ADDRESS, default 127.0.0.1). RPA Control's is the
    // exception, on every address for the machines (the control profile's test below), with its port from RPA_CONTROL_PORT.
    const published = [...`${compose}\n${dev}`.matchAll(/^\s*- "([^"]*):(\d+)"/gm)].map((m) => [m[2] === '5678' ? m[1].replace(BIND, '127.0.0.1:') : m[1], m[2]]);
    expect(published.map(([, target]) => target).sort()).toEqual(['3000', '5678', '8025', '8080']);
    expect(compose).toContain(`- "${CONTROL_PORT}"`);
    expect(example).toMatch(/^# RPA_CONTROL_PORT=443$/m);
    const variables = published.map(([host, target]) => {
      const m = /^127\.0\.0\.1:\$\{(RPA_[A-Z0-9_]+_PORT):-(\d+)\}$/.exec(host);
      expect(m, host).not.toBeNull();
      expect(m?.[2], host).toBe(target);
      return m?.[1] ?? '';
    });
    expect(new Set(variables).size).toBe(4);
    for (const v of [...variables, 'COMPOSE_PROJECT_NAME', 'RPA_EXPORTS_DIR']) expect(example, v).toMatch(new RegExp(`^# ${v}=`, 'm'));
    // The images this file builds are named after the project (a plain -p or COMPOSE_PROJECT_NAME names them too).
    for (const name of ['n8n', 'browser', 'control', 'rpa-queue', 'rpa-queue-init']) expect(service(compose, name)).toMatch(/^ {4}image: \$\{COMPOSE_PROJECT_NAME:-n8n-rpa\}\//m);
    expect(service(compose, 'sandbox')).not.toMatch(/^ {4}image:/m);
    const guide = read('docs/guides/browser-bot.md');
    for (const v of ['COMPOSE_PROJECT_NAME', 'RPA_N8N_PORT', 'RPA_SANDBOX_PORT', 'RPA_MAILPIT_PORT', 'RPA_BROWSER_PORT']) expect(guide, v).toContain(v);
  });

  it('n8n can be opened from another machine only when .env says so: RPA_N8N_PUBLIC_URL names it, RPA_N8N_BIND_ADDRESS publishes it', () => {
    const compose = read('docker-compose.yml');
    const n8n = service(compose, 'n8n');
    const { written, published } = n8nAddress(compose);
    expect(written).toEqual(['${RPA_N8N_PUBLIC_URL:-http://localhost:${RPA_N8N_PORT:-5678}/}']);
    // n8n's sign-in and authorize pages follow its editor address: the same setting, and nothing when it is not set.
    expect(n8n).toMatch(/^ {6}N8N_EDITOR_BASE_URL: \$\{RPA_N8N_PUBLIC_URL:-\}$/m);
    expect(published).toEqual(['${RPA_N8N_BIND_ADDRESS:-127.0.0.1}:${RPA_N8N_PORT:-5678}']);
    // The queue stack stays on this computer.
    const queue = n8nAddress(read('docker-compose.queue.yml'));
    expect(queue.written.some((u) => PUBLIC_URL.test(u))).toBe(false);
    expect(queue.published.some((p) => BIND.test(p))).toBe(false);
    // Both are off in .env.example, with the caution; the desktop guide says when to use them.
    const example = read('.env.example');
    for (const v of ['RPA_N8N_PUBLIC_URL', 'RPA_N8N_BIND_ADDRESS']) expect(example).toMatch(new RegExp(`^# ${v}=`, 'm'));
    expect(example).toMatch(/Caution: n8n is then open to everyone who reaches that address/);
    const guide = read('docs/guides/desktop-bot.md');
    for (const v of ['RPA_N8N_PUBLIC_URL', 'RPA_N8N_BIND_ADDRESS', 'Show the file']) expect(guide, v).toContain(v);
    expect(guide).not.toContain('in place of `localhost`');
  });

  it('the exports folder is n8n\'s only file folder, a host folder of the checkout, on the workers too', () => {
    const n8n = service(read('docker-compose.yml'), 'n8n');
    expect(n8n).toMatch(/^\s*N8N_RESTRICT_FILE_ACCESS_TO: \/home\/node\/\.n8n-files$/m);
    expect(n8n).toContain('- ${RPA_EXPORTS_DIR:-./exports}:/home/node/.n8n-files');
    const queue = read('docker-compose.queue.yml');
    for (const worker of ['n8n-worker-1', 'n8n-worker-2']) expect(service(queue, worker)).toContain('- ${RPA_EXPORTS_DIR:-./exports}:/home/node/.n8n-files');
    // The folder is in the repository, its content is not.
    expect(read('exports/.gitignore').split('\n')).toEqual(expect.arrayContaining(['*', '!.gitignore']));
  });

  it('the sample site sends its code mails to Mailpit on a network of their own: not n8n\'s, not the browser\'s', () => {
    const compose = read('docker-compose.yml');
    const networks = (name: string) => /^ {4}networks: \[([^\]]*)\]/m.exec(service(compose, name))?.[1].split(',').map((x) => x.trim());
    expect(service(compose, 'sandbox')).toMatch(/^\s*PORTAL_SMTP: mailpit:1025$/m);
    expect(networks('sandbox')).toEqual(['browser', 'sample-mail']);
    expect(networks('mailpit')).toEqual(['mail', 'sample-mail']);
    expect(networks('browser')).toEqual(['browser']);
    expect(networks('n8n')).not.toContain('sample-mail');
  });

  it('the compose stacks keep Mailpit\'s mail in a volume', () => {
    const compose = read('docker-compose.yml');
    const mailpit = service(compose, 'mailpit');
    const database = /^\s*MP_DATABASE:\s*(\S+)\s*$/m.exec(mailpit)?.[1];
    expect(database, 'MP_DATABASE under mailpit').toBeDefined();
    const directory = posix.dirname(database ?? '');
    const mount = /^\s*- ([a-z0-9_]+):(\/\S*)\s*$/m.exec(mailpit);
    expect(mount, 'a named volume mounted in mailpit').not.toBeNull();
    const [, volume, target] = mount ?? [];
    expect(target, `the volume is mounted at ${directory}`).toBe(directory);
    expect(/^volumes:\n(?:(?: {2}.*)?\n)+/m.exec(compose)?.[0], `${volume} is a named volume`).toMatch(new RegExp(`^ {2}${volume}:`, 'm'));
    // The queue file is used on top of docker-compose.yml: its mailpit changes only the port, so it keeps the same database
    // and volume (an `environment` or `volumes` there would replace or reset them).
    const queue = read('docker-compose.queue.yml');
    expect(queue).toContain('-f docker-compose.yml');
    const queueMailpit = service(queue, 'mailpit');
    expect(queueMailpit).not.toMatch(/^\s{4}(environment|volumes):/m);
    expect(queueMailpit).toMatch(/^\s{4}ports:/m);
  });

  it('the control profile adds exactly RPA Control and its database, under that one name; the browser service stays in the default stack', () => {
    const compose = read('docker-compose.yml');
    const services = /^services:\n((?:(?: {2}.*)?\n)+)/m.exec(compose)?.[1] ?? '';
    const names = [...services.matchAll(/^ {2}([a-z0-9-]+):$/gm)].map((m) => m[1]);
    // The one name on both services, and no profile on any other.
    const inProfile = names.filter((name) => /^ {4}profiles: \[control\]$/m.test(service(compose, name)));
    expect(inProfile).toEqual(['control', 'control-db']);
    expect(names.filter((name) => /^ {4}profiles:/m.test(service(compose, name)))).toEqual(['control', 'control-db']);
    expect(compose).toContain('#   docker compose --profile control up -d\n');
    expect(compose).not.toMatch(/desktop\]|`desktop`/);
    expect(names).toContain('browser');
    expect(service(compose, 'browser')).not.toMatch(/^ {4}profiles:/m);
    // The queue file adds no service of its own to the profile: it only changes what the two already have.
    const queue = read('docker-compose.queue.yml');
    expect(service(queue, 'control')).not.toMatch(/^ {4}profiles:/m);
    expect(() => service(queue, 'control-db')).toThrow();
  });

  it('RPA Control runs hardened on networks of its own, publishes only the service listener and holds no secret in the environment', () => {
    const compose = read('docker-compose.yml');
    const control = service(compose, 'control');
    expect(control).toMatch(/^ {4}read_only: true$/m);
    expect(control).toMatch(/^ {4}cap_drop: \[ALL\]$/m);
    expect(control).toMatch(/^ {4}security_opt: \[no-new-privileges:true\]$/m);
    // Only RPA_CONTROL_* settings; a password only as a file; the URL carries no password.
    const env = [...(/^ {4}environment:\n((?: {6}.*\n)+)/m.exec(control)?.[1] ?? '').matchAll(/^ {6}([A-Z0-9_]+):/gm)].map((m) => m[1]);
    expect(env.length).toBeGreaterThan(0);
    for (const name of env) expect(name, name).toMatch(/^RPA_CONTROL_/);
    expect(env).toContain('RPA_CONTROL_DATABASE_PASSWORD_FILE');
    expect(control).not.toMatch(/^ {6}[A-Z0-9_]*(KEY|TOKEN|PASSWORD|SECRET):/m);
    expect(control).toMatch(/RPA_CONTROL_DATABASE_URL: postgres:\/\/rpa_control@control-db:5432\/rpa_control$/m);
    // One published port, the service listener; nothing for the admin listener (8081), which stays on the container's loopback.
    expect([...control.matchAll(/^\s*- "([^"]*)"/gm)].map((m) => m[1])).toEqual([CONTROL_PORT]);
    expect(control).not.toMatch(/^ {6}RPA_CONTROL_ADMIN_LISTEN:/m);
    expect(control).toMatch(/^ {4}networks:\n {6}control:\n(?: {8}.*\n)+ {6}control-db: \{\}$/m);
    expect(service(compose, 'control-db')).toMatch(/^ {4}networks: \[control-db\]$/m);
    expect(service(compose, 'control-db')).not.toMatch(/^ {4}ports:/m);
    expect(service(compose, 'control-db')).toMatch(/^ {6}POSTGRES_PASSWORD_FILE: \/run\/secrets\/rpa-control\/postgres_password$/m);
    expect(service(compose, 'control-db')).not.toMatch(/POSTGRES_PASSWORD:/);
    // The database is Postgres 16 in a named volume; the browser is on neither network.
    expect(service(compose, 'control-db')).toMatch(/^ {4}image: postgres:16-alpine@sha256:[0-9a-f]{64}$/m);
    expect(service(compose, 'control-db')).toMatch(/^ {6}- control_db_data:\/var\/lib\/postgresql\/data$/m);
    expect(compose).toMatch(/^volumes:\n(?:(?: {2}.*)?\n)+/m);
    expect(/^volumes:\n(?:(?: {2}.*)?\n)+/m.exec(compose)?.[0]).toMatch(/^ {2}control_db_data:/m);
    expect(service(compose, 'browser')).toMatch(/^ {4}networks: \[browser\]$/m);
    // n8n reaches the service listener over `control`; the sample site and the mail server do not.
    expect(service(compose, 'n8n')).toMatch(/^ {4}networks: \[browser, mail, control, rpa-queue\]$/m);
    // Neither file has a password that works by default: the secrets folder is a mount that must exist.
    expect(compose).not.toMatch(/database_password.*:-/);
    expect(control).toMatch(/create_host_path: false/);
  });

  it('RPA Control\'s approval and proxy switches set in .env reach it: passed through empty when unset, and listed in .env.example', () => {
    const control = service(read('docker-compose.yml'), 'control');
    const example = read('.env.example');
    for (const name of ['RPA_CONTROL_APPROVE_NEW_MACHINES', 'RPA_CONTROL_REQUIRE_POLICY', 'RPA_CONTROL_TRUSTED_PROXIES']) {
      // Empty when .env does not set it, which RPA Control reads as unset (the default); the value of .env when it does.
      const setting = new RegExp(`^ {6}${name}: (.+)$`, 'm').exec(control)?.[1] ?? '';
      expect(setting, name).toBe(`\${${name}:-}`);
      expect(substitute(setting, {})).toBe('');
      expect(substitute(setting, { [name]: '1' })).toBe('1');
      // Off in .env.example, as a commented line to uncomment.
      expect(example, name).toMatch(new RegExp(`^# ${name}=\\S+$`, 'm'));
    }
  });

  it('the control profile serves the one address https://RPA_CONTROL_HOST[:RPA_CONTROL_PORT]: TLS on that port, published, in RPA_CONTROL_PUBLIC_HOSTS, and the same address for n8n on the control network', () => {
    const compose = read('docker-compose.yml');
    const control = service(compose, 'control');
    const setting = (name: string) => new RegExp(`^ {6}${name}: (.+)$`, 'm').exec(control)?.[1] ?? '';
    const alias = /^ {6}control:\n {8}(?:#.*\n {8})*aliases: \["([^"]+)"\]$/m.exec(control)?.[1] ?? '';
    for (const env of [{ RPA_CONTROL_HOST: 'rpa.example.com' }, { RPA_CONTROL_HOST: 'rpa.example.com', RPA_CONTROL_PORT: '8443', RPA_CONTROL_BIND_ADDRESS: '192.0.2.10' }] as Record<string, string>[]) {
      const port = env.RPA_CONTROL_PORT ?? '443';
      // RPA Control's own TLS, with the certificate and key from the secrets folder.
      expect(setting('RPA_CONTROL_TLS_CERT_FILE')).toBe('/run/secrets/rpa-control/tls_cert.pem');
      expect(setting('RPA_CONTROL_TLS_KEY_FILE')).toBe('/run/secrets/rpa-control/tls_key.pem');
      // The port it listens on is the port it is published on, on every address unless RPA_CONTROL_BIND_ADDRESS names one.
      expect(substitute(setting('RPA_CONTROL_SERVICE_LISTEN'), env)).toBe(port);
      expect(substitute(CONTROL_PORT, env)).toBe(`${env.RPA_CONTROL_BIND_ADDRESS ? `${env.RPA_CONTROL_BIND_ADDRESS}:` : ''}${port}:${port}`);
      // The machines sign for host:port (RPA Control keeps host:443 as the bare host), and on the control network the
      // host name is RPA Control itself, so n8n's credential URL is the machines' address.
      expect(substitute(setting('RPA_CONTROL_PUBLIC_HOSTS'), env)).toBe(`rpa.example.com:${port}`);
      expect(substitute(alias, env)).toBe('rpa.example.com');
    }
    // Binding 443 as the non-root user: ports from 443 up, in the container's own network namespace.
    expect(control).toMatch(/^ {4}sysctls:\n {6}net\.ipv4\.ip_unprivileged_port_start: "443"$/m);
    expect(control).not.toMatch(/^ {4}(?:cap_add|privileged|user):/m);
    // n8n and the workers are on that network.
    expect(service(compose, 'n8n')).toMatch(/^ {4}networks: \[browser, mail, control, rpa-queue\]$/m);
  });

  it('without RPA_CONTROL_HOST the default stack still starts, and the control profile refuses to start with a line that names it', () => {
    const compose = read('docker-compose.yml');
    const control = service(compose, 'control');
    // A required variable (${RPA_CONTROL_HOST:?...}) would stop every `docker compose` command, with or without the profile.
    expect(compose).not.toMatch(/RPA_CONTROL_HOST:\?/);
    expect(compose).not.toMatch(/localhost:\$\{RPA_CONTROL_PORT/);
    // The check runs first in the container: sh -c <script> rpa-control <host> <secrets folder>, then the image's
    // entrypoint and command.
    const { args, script } = controlEntrypoint(control);
    expect(args).toEqual(['/bin/sh', '-c', '|', 'rpa-control', '${RPA_CONTROL_HOST:-}', '${RPA_CONTROL_SECRETS_DIR:-./control-secrets}']);
    expect(control).toMatch(/^ {4}command: \["migrate-and-serve"\]$/m);
    const run = runControlEntrypoint(script.replace('exec /opt/rpa-control/entrypoint.sh "$@"', 'exec echo started "$@"'));
    const missing = run('', {});
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/^cannot start: set RPA_CONTROL_HOST in \.env/);
    const set = run('rpa.example.com', {});
    expect([set.status, set.stdout.trim()]).toEqual([0, 'started migrate-and-serve']);
  });

  it('audit delivery takes one setting, RPA_CONTROL_AUDIT_URL: the key is audit_hmac_key and the CA audit_ca.pem of the secrets folder, and a missing key file stops the start with a line that names it', () => {
    const compose = read('docker-compose.yml');
    const control = service(compose, 'control');
    const secrets = mkdtempSync(join(tmpdir(), 'rpa-control-secrets-'));
    const { script } = controlEntrypoint(control);
    // The script with the secrets folder of the container at a folder of the test, and the image's entrypoint replaced
    // by a line that shows which files RPA Control would read (paths only; no file is read).
    expect(script).toContain('secrets=/run/secrets/rpa-control\n');
    const run = runControlEntrypoint(
      script
        .replace('secrets=/run/secrets/rpa-control\n', `secrets=${secrets}\n`)
        .replace('exec /opt/rpa-control/entrypoint.sh "$@"', 'exec echo "started $* key=${RPA_CONTROL_AUDIT_HMAC_KEY_FILE:-} ca=${RPA_CONTROL_AUDIT_CA_FILE:-}"'),
    );
    const ADDRESS = { RPA_CONTROL_AUDIT_URL: 'https://siem.example.com/rpa-audit' };
    // No address: nothing changes, whatever files are there.
    writeFileSync(join(secrets, 'audit_ca.pem'), 'not read here');
    expect(run('rpa.example.com', {}).stdout.trim()).toBe('started migrate-and-serve key= ca=');
    // An address and no key file: RPA Control does not start, and the line names the file to make on the host.
    const missing = run('rpa.example.com', ADDRESS);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toMatch(/^cannot start: RPA_CONTROL_AUDIT_URL is set, and RPA Control signs every delivery with the key in \.\/control-secrets\/audit_hmac_key, which does not exist\. Make it with \(umask 077 && openssl rand -hex 32 > \.\/control-secrets\/audit_hmac_key\), owned by user id 1000/);
    // With the key file: the key and the CA from the folder.
    writeFileSync(join(secrets, 'audit_hmac_key'), 'not read here');
    const both = run('rpa.example.com', ADDRESS);
    expect([both.status, both.stdout.trim()]).toEqual([0, `started migrate-and-serve key=${secrets}/audit_hmac_key ca=${secrets}/audit_ca.pem`]);
    // The CA only when its file exists.
    unlinkSync(join(secrets, 'audit_ca.pem'));
    expect(run('rpa.example.com', ADDRESS).stdout.trim()).toBe(`started migrate-and-serve key=${secrets}/audit_hmac_key ca=`);
    // The two _FILE settings, when set in .env, still name the files.
    const own = run('rpa.example.com', { ...ADDRESS, RPA_CONTROL_AUDIT_HMAC_KEY_FILE: '/run/secrets/rpa-control/siem_key', RPA_CONTROL_AUDIT_CA_FILE: '/run/secrets/rpa-control/company_ca.pem' });
    expect(own.stdout.trim()).toBe('started migrate-and-serve key=/run/secrets/rpa-control/siem_key ca=/run/secrets/rpa-control/company_ca.pem');
    // The container gets the address and the two settings from .env, empty when unset; no secret is in its environment.
    for (const name of ['RPA_CONTROL_AUDIT_URL', 'RPA_CONTROL_AUDIT_HMAC_KEY_FILE', 'RPA_CONTROL_AUDIT_CA_FILE']) {
      expect(control).toMatch(new RegExp(`^ {6}${name}: \\$\\{${name}:-\\}$`, 'm'));
    }
    // A collector on the Docker host is host.docker.internal, on Docker Engine for Linux too.
    expect(control).toMatch(/^ {4}extra_hosts:\n {6}- host\.docker\.internal:host-gateway$/m);
  });

  it('compose, the chart and the ECS module give RPA Control 1 GiB of memory, one limit everywhere', () => {
    // Past its memory limit the container is stopped and every machine connects again. 1 GiB holds every connection
    // the service listener allows by default.
    expect(service(read('docker-compose.yml'), 'control')).toMatch(/^ {4}mem_limit: 1g$/m);
    const values = read('deploy/helm/rpa-browser/values.yaml');
    const chart = values.slice(values.search(/^control:$/m));
    expect(chart).toMatch(/^ {2}resources:\n {4}requests:\n(?: {6}.*\n)+(?: {4}#.*\n)* {4}limits:\n {6}memory: 1Gi$/m);
    const ecs = read('deploy/terraform/modules/aws-ecs-control/variables.tf');
    expect(/^variable "memory" \{\n(?: {2}.*\n)*? {2}default {5}= (\d+)$/m.exec(ecs)?.[1]).toBe('1024');
  });

  it('the queue-mode stack takes RPA Control\'s database URL from RPA_CONTROL_DATABASE_URL and puts n8n and its workers on RPA Control\'s network', () => {
    const queue = read('docker-compose.queue.yml');
    expect(service(queue, 'control')).toMatch(/^ {6}RPA_CONTROL_DATABASE_URL: \$\{RPA_CONTROL_DATABASE_URL:-postgres:\/\/rpa_control@control-db:5432\/rpa_control\}$/m);
    expect(service(queue, 'control')).toMatch(/^ {4}image: n8n-rpa\/rpa-control:queue$/m);
    // Its own port, on 127.0.0.1, the same inside as outside, and the one address https://RPA_CONTROL_HOST:<that port>.
    expect([...service(queue, 'control').matchAll(/^\s*- "([^"]*)"/gm)].map((m) => m[1])).toEqual(['127.0.0.1:${RPA_QUEUE_CONTROL_PORT:-38090}:${RPA_QUEUE_CONTROL_PORT:-38090}']);
    expect(service(queue, 'control')).toMatch(/^ {6}RPA_CONTROL_SERVICE_LISTEN: \$\{RPA_QUEUE_CONTROL_PORT:-38090\}$/m);
    expect(service(queue, 'control')).toMatch(/^ {6}RPA_CONTROL_PUBLIC_HOSTS: \$\{RPA_CONTROL_HOST:-\}:\$\{RPA_QUEUE_CONTROL_PORT:-38090\}$/m);
    for (const name of ['n8n', 'n8n-worker-1', 'n8n-worker-2']) expect(service(queue, name), name).toMatch(/^ {4}networks: \[browser, mail, queue, control, rpa-queue\]$/m);
    // n8n's own database is not RPA Control's.
    expect(service(queue, 'control')).not.toMatch(/@postgres:/);
  });

  it('N8N_ENCRYPTION_KEY: optional in the default stack, passed through only when the shell or .env sets it; required in queue mode for n8n and both workers', () => {
    // A key with no value: Compose takes it from the shell or .env and leaves it out of the container when neither sets
    // it, so n8n makes its own key in the n8n_data volume. An empty string would not be left out.
    const n8n = service(read('docker-compose.yml'), 'n8n');
    expect(n8n).toMatch(/^ {6}N8N_ENCRYPTION_KEY:$/m);
    expect(read('docker-compose.yml')).not.toMatch(/\$\{N8N_ENCRYPTION_KEY/);
    // Queue mode: workers have no n8n_data volume, and every process must hold the same key, so a start without it stops
    // with one line that names it. The anchor is merged into n8n and both workers.
    const queue = read('docker-compose.queue.yml');
    expect(queue).toMatch(/^x-queue-env: &queue-env\n {2}N8N_ENCRYPTION_KEY: \$\{N8N_ENCRYPTION_KEY:\?set N8N_ENCRYPTION_KEY in \.env for queue mode \(openssl rand -hex 32\)\}$/m);
    expect(service(queue, 'n8n')).toMatch(/^ {4}environment: \*queue-env$/m);
    for (const name of ['n8n-worker-1', 'n8n-worker-2']) expect(service(queue, name), name).toMatch(/^ {4}environment:\n {6}<<: \*queue-env$/m);
    // .env.example names it as optional, commented out: a copy of it sets no empty key.
    expect(read('.env.example')).toMatch(/^# N8N_ENCRYPTION_KEY=$/m);
    expect(read('.env.example')).not.toMatch(/^N8N_ENCRYPTION_KEY=/m);
  });
});

describe('RPA Queue in the compose stacks', () => {
  const compose = read('docker-compose.yml');
  const queue = read('docker-compose.queue.yml');
  const names = serviceNames(compose);
  const QUEUE_SERVICES = ['rpa-queue-init', 'rpa-queue', 'rpa-queue-db'];

  it('starts with the default stack: three services, no profile, nothing for a person to type, and no published port', () => {
    for (const name of QUEUE_SERVICES) {
      expect(names, name).toContain(name);
      const block = service(compose, name);
      expect(block, name).not.toMatch(/^ {4}(profiles|ports):/m);
      // Nothing a default start needs from .env: the project name in the image's tag, and in RPA Queue the admin key's two
      // optional settings, empty unless set (below).
      const optional = name === 'rpa-queue' ? ['RPA_QUEUE_ADMIN_KEY_FILE', 'RPA_QUEUE_ADMIN_KEY_EXPIRES'] : [];
      expect([...block.matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1]).filter((v) => v !== 'COMPOSE_PROJECT_NAME'), name).toEqual(optional);
    }
    // `queue` alone is n8n's own queue mode (docker-compose.queue.yml): RPA Queue's names all start with rpa-queue.
    const own = [...names, ...[...topLevel(compose, 'networks').matchAll(/^ {2}([a-z0-9_-]+):/gm)].map((m) => m[1]),
      ...[...topLevel(compose, 'volumes').matchAll(/^ {2}([a-z0-9_-]+):/gm)].map((m) => m[1])];
    expect(own.filter((n) => /queue/.test(n) && !/^rpa[-_]queue/.test(n))).toEqual([]);
    expect(own.filter((n) => /^rpa[-_]queue/.test(n)).sort()).toEqual([
      'rpa-queue', 'rpa-queue', 'rpa-queue-db', 'rpa-queue-db', 'rpa-queue-init', 'rpa-queue-init', 'rpa_queue_ca', 'rpa_queue_database', 'rpa_queue_db_data', 'rpa_queue_tls',
    ]);
  });

  it('rpa-queue-init runs init once, as the image\'s user, from the image rpa-queue builds, and the other two wait for it', () => {
    const init = service(compose, 'rpa-queue-init');
    const rpaQueue = service(compose, 'rpa-queue');
    expect(init).toMatch(/^ {4}command: \["init"\]$/m);
    expect(init).toMatch(/^ {4}restart: "no"$/m);
    // The image rpa-queue builds (target queue), never pulled from a registry, and no build of its own.
    const image = /^ {4}image: (.+)$/m.exec(rpaQueue)?.[1];
    expect(image).toBe('${COMPOSE_PROJECT_NAME:-n8n-rpa}/rpa-queue:local');
    expect(/^ {4}image: (.+)$/m.exec(init)?.[1]).toBe(image);
    expect(init).toMatch(/^ {4}pull_policy: never$/m);
    expect(init).not.toMatch(/^ {4}build:/m);
    expect(rpaQueue).toMatch(/^ {4}build:\n {6}context: images\/control\n {6}target: queue\n/m);
    // As the image's user (node): no user here; a read-only root, no capabilities, no new privileges.
    expect(init).not.toMatch(/^ {4}(user|privileged|cap_add):/m);
    expect(init).toMatch(/^ {4}read_only: true$/m);
    expect(init).toMatch(/^ {4}<<: \*hardened$/m);
    expect(compose).toMatch(/^x-hardened: &hardened\n {2}security_opt: \[no-new-privileges:true\]\n {2}cap_drop: \[ALL\]\n/m);
    // It ends before the database and the service start.
    expect(rpaQueue).toMatch(/^ {4}depends_on:\n {6}rpa-queue-init: \{ condition: service_completed_successfully \}\n {6}rpa-queue-db: \{ condition: service_healthy \}\n/m);
    expect(service(compose, 'rpa-queue-db')).toMatch(/^ {4}depends_on:\n {6}rpa-queue-init: \{ condition: service_completed_successfully \}\n/m);
    expect(rpaQueue).toMatch(/^ {4}command: \["migrate-and-serve"\]$/m);
  });

  it('RPA Queue runs hardened as RPA Control does, with RPA_QUEUE_ settings only and no secret in the environment', () => {
    const rpaQueue = service(compose, 'rpa-queue');
    const control = service(compose, 'control');
    for (const key of [/^ {4}read_only: true$/m, /^ {4}tmpfs: \[\/tmp\]$/m, /^ {4}cap_drop: \[ALL\]$/m, /^ {4}security_opt: \[no-new-privileges:true\]$/m,
      /^ {4}sysctls:\n {6}net\.ipv4\.ip_unprivileged_port_start: "443"$/m, /^ {4}restart: unless-stopped$/m]) {
      expect(rpaQueue, String(key)).toMatch(key);
      expect(control, String(key)).toMatch(key);
    }
    for (const limit of ['mem_limit', 'pids_limit']) {
      const value = (block: string) => new RegExp(`^ {4}${limit}: (\\S+)$`, 'm').exec(block)?.[1];
      expect(value(rpaQueue), limit).toBeDefined();
      expect(value(rpaQueue), limit).toBe(value(control));
    }
    expect(rpaQueue).not.toMatch(/^ {4}(cap_add|privileged|user):/m);
    const env = envOf(rpaQueue);
    expect(Object.keys(env).length).toBeGreaterThan(0);
    for (const name of Object.keys(env)) expect(name, name).toMatch(/^RPA_QUEUE_/);
    expect(Object.keys(env).filter((n) => /(KEY|TOKEN|PASSWORD|SECRET)$/.test(n))).toEqual([]);
    // The one address https://rpa-queue, served on 443 by RPA Queue itself; the admin listener stays on its loopback.
    expect(env).toMatchObject({
      RPA_QUEUE_PUBLIC_HOSTS: 'rpa-queue',
      RPA_QUEUE_SERVICE_LISTEN: '"443"',
      RPA_QUEUE_DATABASE_URL: 'postgres://rpa_queue@rpa-queue-db:5432/rpa_queue',
      RPA_QUEUE_DATABASE_PASSWORD_FILE: '/var/lib/rpa-queue/database/database_password',
      RPA_QUEUE_TLS_CERT_FILE: '/var/lib/rpa-queue/tls/tls_cert.pem',
      RPA_QUEUE_TLS_KEY_FILE: '/var/lib/rpa-queue/tls/tls_key.pem',
    });
    expect(env).not.toHaveProperty('RPA_QUEUE_ADMIN_LISTEN');
    // Its database: the Postgres RPA Control's database runs, as the image's postgres user, hardened, its password a file.
    const db = service(compose, 'rpa-queue-db');
    expect(/^ {4}image: (.+)$/m.exec(db)?.[1]).toBe(/^ {4}image: (.+)$/m.exec(service(compose, 'control-db'))?.[1]);
    expect(db).toMatch(/^ {4}user: "70:70"/m);
    expect(db).toMatch(/^ {4}<<: \*hardened$/m);
    expect(envOf(db)).toEqual({ POSTGRES_USER: 'rpa_queue', POSTGRES_DB: 'rpa_queue', POSTGRES_PASSWORD_FILE: '/var/lib/rpa-queue/database/database_password' });
    expect(db).toMatch(/^ {6}test: \["CMD-SHELL", "pg_isready -U rpa_queue -d rpa_queue"\]$/m);
  });

  it('its networks: n8n and RPA Queue on rpa-queue, RPA Queue and its database on rpa-queue-db, init alone on rpa-queue-init, all internal, in both stacks', () => {
    const members = (file: string, network: string) => serviceNames(file).filter((name) => networksOf(service(file, name)).includes(network));
    expect(members(compose, 'rpa-queue')).toEqual(['n8n', 'rpa-queue']);
    expect(members(compose, 'rpa-queue-db')).toEqual(['rpa-queue', 'rpa-queue-db']);
    expect(members(compose, 'rpa-queue-init')).toEqual(['rpa-queue-init']);
    expect(networksOf(service(compose, 'rpa-queue'))).toEqual(['rpa-queue', 'rpa-queue-db']);
    expect(networksOf(service(compose, 'rpa-queue-db'))).toEqual(['rpa-queue-db']);
    expect(networksOf(service(compose, 'rpa-queue-init'))).toEqual(['rpa-queue-init']);
    // The browser, the sample site, Mailpit, RPA Control and its database share no network with RPA Queue or its database.
    for (const name of ['browser', 'sandbox', 'mailpit', 'control', 'control-db']) {
      expect(networksOf(service(compose, name)).filter((n) => n.startsWith('rpa-queue')), name).toEqual([]);
      expect(networksOf(service(compose, name)).length, name).toBeGreaterThan(0);
    }
    // No route out of any of the three.
    const networks = topLevel(compose, 'networks');
    for (const network of ['rpa-queue', 'rpa-queue-db', 'rpa-queue-init']) expect(networks, network).toMatch(new RegExp(`^ {2}${network}:.*\\n {4}internal: true$`, 'm'));
    // The queue-mode stack adds n8n's workers to rpa-queue, and nothing else to any of the three.
    expect(members(queue, 'rpa-queue')).toEqual(['n8n', 'n8n-worker-1', 'n8n-worker-2']);
    expect(members(queue, 'rpa-queue-db')).toEqual([]);
    expect(members(queue, 'rpa-queue-init')).toEqual([]);
    // There its two services change only the image tag, as the stack's others do, so a build there never replaces the
    // default stack's image; init still runs the image rpa-queue builds.
    for (const name of ['rpa-queue', 'rpa-queue-init']) expect(service(queue, name).trimEnd(), name).toBe(`  ${name}:\n    image: n8n-rpa/rpa-queue:queue`);
    expect(() => service(queue, 'rpa-queue-db')).toThrow();
  });

  it('its volumes: each mounted only where it is read, with its mode; n8n and its workers get the CA certificate read-only and nothing else', () => {
    const queueMounts = (block: string) => mountsOf(block).filter((m) => m.startsWith('rpa_queue_'));
    const expected: Record<string, string[]> = {
      n8n: ['rpa_queue_ca:/run/rpa-queue:ro'],
      'rpa-queue-init': ['rpa_queue_tls:/var/lib/rpa-queue/tls', 'rpa_queue_database:/var/lib/rpa-queue/database', 'rpa_queue_ca:/var/lib/rpa-queue/ca'],
      'rpa-queue': ['rpa_queue_tls:/var/lib/rpa-queue/tls:ro', 'rpa_queue_database:/var/lib/rpa-queue/database:ro'],
      'rpa-queue-db': ['rpa_queue_db_data:/var/lib/postgresql/data', 'rpa_queue_database:/var/lib/rpa-queue/database:ro'],
    };
    for (const name of names) expect(queueMounts(service(compose, name)), name).toEqual(expected[name] ?? []);
    for (const volume of ['rpa_queue_db_data', 'rpa_queue_tls', 'rpa_queue_database', 'rpa_queue_ca']) expect(topLevel(compose, 'volumes'), volume).toMatch(new RegExp(`^ {2}${volume}: \\{\\}`, 'm'));
    // The workers replace n8n's volumes (!override), so they name the CA certificate again, and only that of RPA Queue's.
    for (const worker of ['n8n-worker-1', 'n8n-worker-2']) {
      expect(service(queue, worker), worker).toMatch(/^ {4}volumes: !override$/m);
      expect(queueMounts(service(queue, worker)), worker).toEqual(['rpa_queue_ca:/run/rpa-queue:ro']);
    }
    expect(queueMounts(service(queue, 'n8n'))).toEqual([]);
    expect(service(queue, 'n8n')).not.toMatch(/^ {4}volumes:/m);
  });

  it('its admin key: off unless .env sets both, a file in rpa-queue-secrets mounted read-only in RPA Queue only, and no default start needs it', () => {
    const rpaQueue = service(compose, 'rpa-queue');
    const env = envOf(rpaQueue);
    for (const name of ['RPA_QUEUE_ADMIN_KEY_FILE', 'RPA_QUEUE_ADMIN_KEY_EXPIRES']) {
      // Empty when .env does not set it, which RPA Queue reads as unset (the key is then off); the value of .env when it does.
      expect(env[name], name).toBe(`\${${name}:-}`);
      expect(substitute(env[name], {})).toBe('');
      expect(substitute(env[name], { [name]: 'x' })).toBe('x');
    }
    // The only settings .env reaches, and no audit delivery: RPA Queue's networks have no route to a collector.
    expect(Object.entries(env).filter(([, v]) => v.includes('${')).map(([n]) => n)).toEqual(['RPA_QUEUE_ADMIN_KEY_FILE', 'RPA_QUEUE_ADMIN_KEY_EXPIRES']);
    expect(Object.keys(env).filter((n) => n.includes('AUDIT'))).toEqual([]);
    // No default value names the folder, and no entrypoint looks for a file in it: an empty folder starts the stack.
    expect(Object.values(env).filter((v) => v.includes('/run/secrets/rpa-queue'))).toEqual([]);
    for (const name of QUEUE_SERVICES) expect(service(compose, name), name).not.toMatch(/^ {4}entrypoint:/m);
    // The folder of the checkout, read-only, never made by Docker (as root on Linux) when it is missing.
    expect(rpaQueue).toContain('      - type: bind\n        source: ./rpa-queue-secrets\n        target: /run/secrets/rpa-queue\n        read_only: true\n'
      + '        bind:\n          create_host_path: false');
    // In RPA Queue only: never n8n, its workers, the database, init or any other service, in either stack.
    for (const file of [compose, queue]) {
      for (const name of serviceNames(file)) {
        if (file === compose && name === 'rpa-queue') continue;
        expect(service(file, name), name).not.toMatch(/rpa-queue-secrets|\/run\/secrets\/rpa-queue/);
      }
    }
    // The folder is in the repository, its content is not, and no build context sends it.
    expect(read('rpa-queue-secrets/.gitignore').split('\n')).toEqual(expect.arrayContaining(['*', '!.gitignore']));
    expect(read('.gitignore').split('\n')).toEqual(expect.arrayContaining(['/rpa-queue-secrets/*', '!/rpa-queue-secrets/.gitignore']));
    expect(read('.dockerignore').split('\n')).toContain('rpa-queue-secrets');
    // RPA Control's folder of mounted files is kept out of every build context as well.
    expect(read('.dockerignore').split('\n')).toContain('control-secrets');
    // Off in .env.example, as two commented lines to uncomment, the file the page makes.
    const example = read('.env.example');
    expect(example).toMatch(/^# RPA_QUEUE_ADMIN_KEY_FILE=\/run\/secrets\/rpa-queue\/admin_key$/m);
    expect(example).toMatch(/^# RPA_QUEUE_ADMIN_KEY_EXPIRES=\S+$/m);
    const page = read('docs/install/rpa-queue.md');
    expect(page).toContain('RPA_QUEUE_ADMIN_KEY_FILE=/run/secrets/rpa-queue/admin_key\n');
    // Readable by its owner only, never by every user of the host; owned by the user id RPA Queue runs as.
    expect(page).toContain(" > rpa-queue-secrets/admin_key)\nchmod 600 rpa-queue-secrets/admin_key\n");
    expect(example).toContain(' > rpa-queue-secrets/admin_key) && chmod 600 rpa-queue-secrets/admin_key\n');
    for (const text of [page, example]) expect(text).not.toMatch(/chmod 6[4-7][4-7] rpa-queue-secrets/);
    const dockerfile = read('images/control/Dockerfile');
    expect(/^FROM runtime AS queue\n(?:(?!FROM ).*\n)*USER node\n/m.test(dockerfile)).toBe(true);
    expect(dockerfile).toMatch(/^FROM node:22-alpine@sha256:[0-9a-f]{64} AS runtime$/m); // the official image's node is user id 1000
    expect(page).toContain('user `node`, user id 1000');
    expect(page).toContain('`sudo chown 1000 rpa-queue-secrets/admin_key`');
    // The sentence the page quotes is the one the service prints for a file it cannot read.
    expect(read('images/control/src/config.mjs')).toContain('throw new ConfigError(`cannot read ${name} (');
    expect(page).toContain('`cannot start: cannot read RPA_QUEUE_ADMIN_KEY_FILE (EACCES)`');
    expect(page).toContain('docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh control item resolve <id> --to new\n');
  });

  it('following a pool\'s machines is a file of its own: one internal network for RPA Queue and RPA Control alone, the address required, the key a file in the folder RPA Queue already mounts', () => {
    const follow = read('docker-compose.pool-follow.yml');
    // Neither stack names it or anything of it, so a start without the file is the stack as it was.
    for (const file of [compose, queue]) {
      expect(file.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')).not.toMatch(/pool-follow|rpa-queue-control|RPA_QUEUE_CONTROL_(URL|KEY_FILE|CA_FILE)/);
    }
    // It changes two services and adds one network: no volume, secret or config of its own.
    expect(follow.split('\n').filter((l) => /^[^\s#]/.test(l))).toEqual(['services:', 'networks:']);
    expect(serviceNames(follow)).toEqual(['rpa-queue', 'control']);
    // The network: internal, so RPA Queue still has no route out.
    expect(topLevel(follow, 'networks')).toMatch(/^ {2}rpa-queue-control:.*\n {4}internal: true\n$/);
    const rpaQueue = service(follow, 'rpa-queue');
    const control = service(follow, 'control');
    // Each service gains the network and nothing else: no port, volume, command, profile or image.
    const keys = (block: string) => block.split('\n').map((l) => /^ {4}([a-z_]+):/.exec(l)?.[1]).filter((k): k is string => k !== undefined);
    expect(keys(rpaQueue)).toEqual(['environment', 'networks']);
    expect(keys(control)).toEqual(['networks']);
    expect(networksOf(rpaQueue)).toEqual(['rpa-queue-control']);
    expect(networksOf(control)).toEqual(['rpa-queue-control']);
    // On it RPA_CONTROL_HOST is RPA Control itself, the same alias as on the network n8n reaches it on.
    const alias = '        aliases: ["${RPA_CONTROL_HOST:-control}"]';
    expect(control).toContain(alias);
    expect(service(compose, 'control')).toContain(alias);
    const env = envOf(rpaQueue);
    expect(Object.keys(env)).toEqual(['RPA_QUEUE_CONTROL_URL', 'RPA_QUEUE_CONTROL_KEY_FILE', 'RPA_QUEUE_CONTROL_CA_FILE']);
    // The address is required: with the file named and no address, Compose stops with a line that names the setting.
    expect(env.RPA_QUEUE_CONTROL_URL).toMatch(/^\$\{RPA_QUEUE_CONTROL_URL:\?set RPA_QUEUE_CONTROL_URL in \.env to RPA Control's address, https:\/\/RPA_CONTROL_HOST [^}]*\}$/);
    // The key is a file of the folder RPA Queue already mounts read-only: no value of .env, and no new mount.
    expect(env.RPA_QUEUE_CONTROL_KEY_FILE).toBe('/run/secrets/rpa-queue/control_key');
    expect(service(compose, 'rpa-queue')).toContain('        source: ./rpa-queue-secrets\n        target: /run/secrets/rpa-queue\n        read_only: true\n');
    // The CA is empty unless .env names it, which RPA Queue reads as unset (the public CAs).
    expect(env.RPA_QUEUE_CONTROL_CA_FILE).toBe('${RPA_QUEUE_CONTROL_CA_FILE:-}');
    expect(substitute(env.RPA_QUEUE_CONTROL_CA_FILE, {})).toBe('');
    expect(substitute(env.RPA_QUEUE_CONTROL_CA_FILE, { RPA_QUEUE_CONTROL_CA_FILE: '/run/secrets/rpa-queue/control_ca.pem' })).toBe('/run/secrets/rpa-queue/control_ca.pem');
    // Off in .env.example, as commented lines to uncomment, and the page gives the same two.
    const example = read('.env.example');
    const page = read('docs/install/rpa-queue.md');
    for (const line of ['COMPOSE_FILE=docker-compose.yml:docker-compose.pool-follow.yml', 'RPA_QUEUE_CONTROL_URL=https://rpa.example.com']) {
      expect(example).toMatch(new RegExp(`^# ${line.replace(/[.]/g, '\\.')}$`, 'm'));
      expect(page).toMatch(new RegExp(`^ {3}${line.replace(/[.]/g, '\\.')}$`, 'm'));
    }
    expect(example).not.toMatch(/^(COMPOSE_FILE|RPA_QUEUE_CONTROL_[A-Z_]+)=/m);
    // The key and the CA certificate are kept out of git with the folder's other content.
    expect(read('rpa-queue-secrets/.gitignore')).toMatch(/^\*\n!\.gitignore$/m);
  });

  it('the setup command\'s compose example names what the stack has: the service rpa-queue, https://rpa-queue and the CA certificate where n8n mounts it', () => {
    expect(QUEUE_EXAMPLE).toContain('docker compose exec -T rpa-queue /opt/rpa-queue/entrypoint.sh queue-key ');
    expect(QUEUE_EXAMPLE).toContain(' setup --queue https://rpa-queue --queue-ca-file /run/rpa-queue/ca.pem');
    expect(envOf(service(compose, 'rpa-queue')).RPA_QUEUE_PUBLIC_HOSTS).toBe('rpa-queue');
    expect(mountsOf(service(compose, 'n8n'))).toContain('rpa_queue_ca:/run/rpa-queue:ro');
    // The install page makes a queue for the browser service with the browser sessions this stack allows at once.
    const sessions = /the gate's (\d+) at once \(BROWSER_GATE_MAX_SESSIONS\)/.exec(service(compose, 'browser'))?.[1];
    expect(sessions).toBeDefined();
    const page = read('docs/install/rpa-queue.md');
    expect(page).toContain(`docker compose exec -T rpa-queue /opt/rpa-queue/entrypoint.sh queue-key invoices --feeds browser --limit ${sessions})"`);
    expect(page).toContain('`BROWSER_GATE_MAX_SESSIONS`');
    expect(page).toContain(' setup --queue https://rpa-queue --queue-ca-file /run/rpa-queue/ca.pem');
    // The compatibility check runs the same route on the real stack.
    const check = read('docker/test/n8n-compat.sh');
    expect(check).toContain(`queue-key "$queue_name" --feeds browser --limit ${sessions})"`);
    expect(check).toContain('setup --no-api-key --queue https://rpa-queue --queue-ca-file /run/rpa-queue/ca.pem');
    expect(check).toMatch(/^compose build -q browser sandbox rpa-queue$/m);
  });
});
