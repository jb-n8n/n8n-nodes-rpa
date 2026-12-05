// The compose stacks as files: what a live proof showed and no other test reads. Read as text, the way readme.test.ts reads docker-compose.yml; no Docker is started.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const STACKS = ['docker-compose.yml', 'docker-compose.queue.yml'] as const;

/** One service's block: from `  <name>:` to the next line indented by two spaces or less. */
function service(compose: string, name: string): string {
  const block = new RegExp(`^ {2}${name}:\\n(?:(?: {4}.*)?\\n)+`, 'm').exec(compose)?.[0];
  expect(block, `service ${name}`).toBeDefined();
  return block ?? '';
}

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
    for (const name of ['n8n', 'browser', 'control']) expect(service(compose, name)).toMatch(/^ {4}image: \$\{COMPOSE_PROJECT_NAME:-n8n-rpa\}\//m);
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

  it('the control profile adds exactly RPA Control and its database, and so does desktop, its earlier name; the browser service stays in the default stack', () => {
    const compose = read('docker-compose.yml');
    const services = /^services:\n((?:(?: {2}.*)?\n)+)/m.exec(compose)?.[1] ?? '';
    const names = [...services.matchAll(/^ {2}([a-z0-9-]+):$/gm)].map((m) => m[1]);
    // Both names on both services, and no profile on any other: existing installs start the same two with `desktop`.
    const inProfile = names.filter((name) => /^ {4}profiles: \[control, desktop\]$/m.test(service(compose, name)));
    expect(inProfile).toEqual(['control', 'control-db']);
    expect(names.filter((name) => /^ {4}profiles:/m.test(service(compose, name)))).toEqual(['control', 'control-db']);
    expect(compose).toContain('#   docker compose --profile control up -d\n');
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
    expect(service(compose, 'control-db')).toMatch(/^ {6}POSTGRES_PASSWORD_FILE: \/run\/secrets\/rpa-control\/database_password$/m);
    expect(service(compose, 'control-db')).not.toMatch(/POSTGRES_PASSWORD:/);
    // The database is Postgres 16 in a named volume; the browser is on neither network.
    expect(service(compose, 'control-db')).toMatch(/^ {4}image: postgres:16-alpine@sha256:[0-9a-f]{64}$/m);
    expect(service(compose, 'control-db')).toMatch(/^ {6}- control_db_data:\/var\/lib\/postgresql\/data$/m);
    expect(compose).toMatch(/^volumes:\n(?:(?: {2}.*)?\n)+/m);
    expect(/^volumes:\n(?:(?: {2}.*)?\n)+/m.exec(compose)?.[0]).toMatch(/^ {2}control_db_data:/m);
    expect(service(compose, 'browser')).toMatch(/^ {4}networks: \[browser\]$/m);
    // n8n reaches the service listener over `control`; the sample site and the mail server do not.
    expect(service(compose, 'n8n')).toMatch(/^ {4}networks: \[browser, mail, control\]$/m);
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

  it('RPA_CONTROL_MACHINES set in .env reaches RPA Control: empty when unset (the image then runs its machine side, as before), off for work queues only', () => {
    const control = service(read('docker-compose.yml'), 'control');
    const setting = /^ {6}RPA_CONTROL_MACHINES: (.+)$/m.exec(control)?.[1] ?? '';
    expect(setting).toBe('${RPA_CONTROL_MACHINES:-}');
    expect(substitute(setting, {})).toBe('');
    expect(substitute(setting, { RPA_CONTROL_MACHINES: 'off' })).toBe('off');
    // The queue-mode stack overrides other settings of the same service and leaves this one as it is.
    expect(service(read('docker-compose.queue.yml'), 'control')).not.toContain('RPA_CONTROL_MACHINES');
    expect(read('.env.example')).toMatch(/^# RPA_CONTROL_MACHINES=off$/m);
    // The page's work queues only install sets it.
    const page = read('docs/install/rpa-control.md');
    expect(page.slice(page.indexOf('\n## Work queues only'))).toContain('RPA_CONTROL_MACHINES=off');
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
    expect(service(compose, 'n8n')).toMatch(/^ {4}networks: \[browser, mail, control\]$/m);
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
    expect(missing.stderr).toMatch(/^cannot start: RPA_CONTROL_AUDIT_URL is set, and RPA Control signs every delivery with the key in \.\/control-secrets\/audit_hmac_key, which does not exist\. Make it with openssl rand -hex 32 > \.\/control-secrets\/audit_hmac_key/);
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
    for (const name of ['n8n', 'n8n-worker-1', 'n8n-worker-2']) expect(service(queue, name), name).toMatch(/^ {4}networks: \[browser, mail, queue, control\]$/m);
    // n8n's own database is not RPA Control's.
    expect(service(queue, 'control')).not.toMatch(/@postgres:/);
  });
});
