// The published package bundles the engine (scripts/copy-assets.mjs), so its runtime dependencies are the engine's, plus
// the few the node itself imports.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { manifestProblems, pack, publishManifest, RUNTIME_DEPENDENCIES } from '../scripts/pack.mjs';

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as Record<string, unknown>;
const pkg = read('../package.json');
const engine = read('../../engine/package.json');
const deps = pkg.dependencies as Record<string, string>;
const engineDeps = engine.dependencies as Record<string, string>;
// Dependencies only the node imports (not the engine): redis, for the breaker and lock in queue mode (guard-store.ts).
const NODE_ONLY = ['redis'];

describe('the published package', () => {
  it('depends on exactly what the bundled engine imports, at the same versions, plus the node-only dependencies', () => {
    const { redis, ...shared } = deps;
    expect(shared).toEqual(engineDeps);
    expect(redis).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Object.keys(deps).sort()).toEqual([...Object.keys(engineDeps), ...NODE_ONLY].sort());
  });
  it('has no workspace or unpublished dependency, and pins exact versions', () => {
    expect(JSON.stringify(deps)).not.toMatch(/workspace:|n8n-rpa-/);
    for (const [name, version] of Object.entries(deps)) expect(version, name).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it('is public, MIT and published with provenance', () => {
    expect(pkg.private).toBeUndefined();
    expect(pkg.license).toBe('MIT');
    expect(pkg.publishConfig).toEqual({ access: 'public', provenance: true });
    expect(pkg.files).toContain('dist');
  });
  it('has the setup command as its bin, and an optional n8n-workflow peer, so npx does not install n8n-workflow', () => {
    expect(pkg.bin).toEqual({ 'n8n-nodes-rpa': 'dist/setup.mjs' });
    expect(pkg.peerDependenciesMeta).toEqual({ 'n8n-workflow': { optional: true } });
    // The range n8n-compat.yml tests (readme.test.ts holds it to the minimum the docs state).
    expect((pkg.peerDependencies as Record<string, string>)['n8n-workflow']).toMatch(/^>=2\.\d+\.0 <3\.0\.0$/);
  });
  it('lists every credential the package builds', () => {
    const creds = (pkg.n8n as { credentials: string[] }).credentials;
    expect(creds).toContain('dist/credentials/PlaywrightRedisApi.credentials.js');
    for (const c of creds) expect(existsSync(new URL(`../${c.replace(/^dist\//, '').replace(/\.js$/, '.ts')}`, import.meta.url)), c).toBe(true);
  });
  it('lists both nodes it builds, the RPA node and the RPA Queue Trigger, each with its icon and codex in dist', () => {
    const nodes = (pkg.n8n as { nodes: string[] }).nodes;
    expect(nodes).toEqual(['dist/nodes/Playwright/Playwright.node.js', 'dist/nodes/RpaQueueTrigger/RpaQueueTrigger.node.js']);
    for (const n of nodes) {
      expect(existsSync(new URL(`../${n.replace(/^dist\//, '').replace(/\.js$/, '.ts')}`, import.meta.url)), n).toBe(true);
      expect(existsSync(new URL(`../${n}`, import.meta.url)), n).toBe(true);
    }
    expect(existsSync(new URL('../dist/nodes/RpaQueueTrigger/rpa.svg', import.meta.url))).toBe(true);
    expect(read('../dist/nodes/RpaQueueTrigger/RpaQueueTrigger.node.json')).toMatchObject({ node: 'n8n-nodes-rpa.rpaQueueTrigger' });
  });
  it('ships the bundled engine, the step schema and RPA Control\'s protocol module in dist (pnpm test builds first)', () => {
    expect(existsSync(new URL('../dist/engine/index.js', import.meta.url))).toBe(true);
    expect(existsSync(new URL('../dist/engine/package.json', import.meta.url))).toBe(true);
    expect(read('../dist/schema/steps.schema.json')).toEqual(read('../../engine/schema/steps.schema.json'));
    // RPA Control's protocol module, which the node and the setup command load from dist/control.
    for (const file of ['messages.mjs', 'errors.mjs', 'limits.mjs', 'resumable.mjs']) {
      expect(readFileSync(new URL(`../dist/control/${file}`, import.meta.url), 'utf8'), file).toBe(readFileSync(new URL(`../../../images/control/protocol/${file}`, import.meta.url), 'utf8'));
    }
  });
});

describe('the bundled engine reads its language words', () => {
  it('loads the word file from dist and finds a write word in each of the five languages', async () => {
    const words = (await import(new URL('../dist/engine/policy/language-words.js', import.meta.url).href)) as { findWriteWord: (t: string) => string | undefined };
    for (const text of ['Save', 'Speichern', 'Enregistrer', 'Guardar', '\u4fdd\u5b58']) expect(words.findWriteWord(text), text).toBeDefined();
    expect(words.findWriteWord('Gespeichert')).toBeUndefined();
  });
});

describe('the packed tarball (scripts/pack.mjs, what publish.yml publishes)', () => {
  it('cleans the manifest: no devDependencies or scripts, runtime dependencies untouched', () => {
    const cleaned = publishManifest(pkg);
    expect(cleaned).not.toHaveProperty('devDependencies');
    expect(cleaned).not.toHaveProperty('scripts');
    expect(cleaned.dependencies).toEqual(pkg.dependencies);
    expect(Object.keys(deps).sort()).toEqual(RUNTIME_DEPENDENCIES);
    expect(manifestProblems(cleaned, pkg.version as string)).toEqual([]);
  });
  it('refuses a manifest that names a workspace package, a workspace: version or an extra dependency', () => {
    expect(manifestProblems(pkg)).toEqual(expect.arrayContaining(['has devDependencies', 'has scripts', 'names an unpublished workspace package']));
    const bad = { ...publishManifest(pkg), dependencies: { ...deps, 'n8n-rpa-engine': 'workspace:*' } };
    expect(manifestProblems(bad)).toEqual(expect.arrayContaining(['names a workspace: version', 'names an unpublished workspace package']));
    expect(manifestProblems({ ...publishManifest(pkg), version: '9.9.9' }, '0.1.0')).toEqual(['version is 9.9.9, not 0.1.0']);
  });
  it('packs a tarball whose package.json has no devDependencies and no workspace names', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rpa-pack-test-'));
    try {
      const tgz = pack(dir);
      const packed = JSON.parse(execFileSync('tar', ['-xOzf', tgz, 'package/package.json'], { encoding: 'utf8' })) as Record<string, unknown>;
      expect(packed).not.toHaveProperty('devDependencies');
      expect(JSON.stringify(packed)).not.toMatch(/workspace:|n8n-rpa-/);
      expect(packed.dependencies).toEqual(pkg.dependencies);
      const files = execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8' });
      expect(files).toContain('package/dist/engine/index.js');
      expect(files).toContain('package/dist/control/messages.mjs');
      expect(files).toContain('package/dist/schema/steps.schema.json');
      expect(files).toContain('package/dist/setup.mjs');
      expect(files).toContain('package/dist/error-catalogue.json');
      // The guide for coding agents and the builder skill, as the repository has them (scripts/copy-assets.mjs).
      for (const doc of ['AGENTS.md', 'skills/rpa-bot-builder/SKILL.md']) {
        expect(execFileSync('tar', ['-xOzf', tgz, `package/${doc}`], { encoding: 'utf8' }), doc).toBe(readFileSync(new URL(`../../../${doc}`, import.meta.url), 'utf8'));
      }
      // The language word file the engine imports (policy/language-words.ts) is in the tarball, the same words (tsc rewrites the layout).
      expect(files).toContain('package/dist/engine/policy/language-words.json');
      expect(JSON.parse(execFileSync('tar', ['-xOzf', tgz, 'package/dist/engine/policy/language-words.json'], { encoding: 'utf8' }))).toEqual(
        read('../../engine/src/policy/language-words.json'));
      // The setup bundle's third-party code is named with its licence (scripts/build-setup.mjs checks the text).
      expect(files).toContain('package/THIRD-PARTY-NOTICES.md');
      expect(execFileSync('tar', ['-xOzf', tgz, 'package/THIRD-PARTY-NOTICES.md'], { encoding: 'utf8' })).toContain(`\n## fflate ${deps.fflate}\n`);
      expect(files).not.toMatch(/\.d\.ts$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
