// The n8n image builds the package from the repository inside Docker (docker/n8n.Dockerfile). Its build stage copies
// only what it names; a build step that reads a file from the repository's root that the Dockerfile doesn't copy breaks
// the image (AGENTS.md and skills/ once did). Read as text; no Docker is started.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const repo = new URL('../../../', import.meta.url);
const pkg = new URL('../', import.meta.url);
const read = (base: URL, path: string) => readFileSync(new URL(path, base), 'utf8');

/**
 * The repository paths a build file reads, as deep as the source spells them: `join(root, '..', '..', 'a', 'b', …)`
 * gives a/b (up to the first part that is not a literal), `'../../../a/b'` gives a/b.
 */
function rootReads(source: string): string[] {
  const joined = [...source.matchAll(/join\(\s*root\s*,\s*'\.\.'\s*,\s*'\.\.'((?:\s*,\s*'[^']+')+)/g)].map((m) => [...m[1].matchAll(/'([^']+)'/g)].map((part) => part[1]).join('/'));
  const imported = [...source.matchAll(/['"]\.\.\/\.\.\/\.\.\/([^'"?]+)/g)].map((m) => m[1]);
  return [...joined, ...imported];
}

/** The sources of the COPY lines in the Dockerfile's build stage (from `AS build` to the next FROM), without flags. */
function buildStageCopies(dockerfile: string): string[] {
  const stage = /^FROM .* AS build\n([\s\S]*?)(?=^FROM )/m.exec(dockerfile)?.[1] ?? '';
  return [...stage.matchAll(/^COPY\s+(.+)$/gm)].flatMap((m) => {
    const words = m[1].split(/\s+/).filter((word) => !word.startsWith('--'));
    return words.slice(0, -1);
  });
}

const BUILD_FILES = [
  ...readdirSync(new URL('scripts/', pkg)).filter((f) => f.endsWith('.mjs')).map((f) => `scripts/${f}`),
  ...readdirSync(new URL('setup/', pkg)).filter((f) => /\.m?[jt]s$/.test(f)).map((f) => `setup/${f}`),
];

describe('the n8n image (docker/n8n.Dockerfile)', () => {
  const dockerfile = read(repo, 'docker/n8n.Dockerfile');
  const copies = buildStageCopies(dockerfile);
  const reads = [...new Set(BUILD_FILES.flatMap((file) => rootReads(read(pkg, file))))];

  it('finds the root paths the build reads (the check below is not empty)', () => {
    expect(copies).toContain('packages');
    expect(reads).toEqual(expect.arrayContaining(['AGENTS.md', 'skills', 'images/control/protocol']));
  });

  it('copies every repository root path the package build reads into its build stage', () => {
    for (const path of reads) {
      // A COPY of the path or of a folder that holds it; a COPY of only part of the path's folder does not count.
      const covered = copies.some((source) => source === path || path.startsWith(`${source}/`));
      expect(covered, `docker/n8n.Dockerfile's build stage must COPY ${path} (the package build reads it)`).toBe(true);
    }
  });

  it('builds with the packageManager pnpm, from a tarball pinned by its SHA-256', () => {
    const packageManager = (JSON.parse(read(repo, 'package.json')) as { packageManager: string }).packageManager;
    const pin = /^ADD --checksum=sha256:[0-9a-f]{64} https:\/\/registry\.npmjs\.org\/pnpm\/-\/pnpm-(\S+)\.tgz \/tmp\/pnpm\.tgz$/m.exec(dockerfile);
    expect(pin?.[1] && `pnpm@${pin[1]}`).toBe(packageManager);
    expect(dockerfile).not.toMatch(/npm install -g/);
  });

  it('.dockerignore leaves those paths in the build context', () => {
    const ignored = read(repo, '.dockerignore').split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
    for (const path of reads) expect(ignored, path).not.toContain(path);
  });
});
