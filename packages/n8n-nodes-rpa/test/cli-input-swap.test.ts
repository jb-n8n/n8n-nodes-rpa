// The offline commands' file input and --out (setup/command.mts): what is not a regular file is never opened; when
// another process changes the path while a command works on it, the file the command checked is the file it reads, and
// --out never writes over a file that appeared.
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Outcome } from '../setup/envelope.mjs';

const { meddle, hooked } = vi.hoisted(() => {
  /** Another process at work: `run` happens once, at the next call of `at` (after a check, before a write). */
  const meddle: { at?: string; run?: () => void } = {};
  const take = (name: string) => {
    if (meddle.at !== name || !meddle.run) return;
    const run = meddle.run;
    meddle.run = undefined;
    run();
  };
  const hooked = <A extends unknown[], R>(name: string, real: (...args: A) => R, when: 'before' | 'after') => (...args: A): R => {
    if (when === 'before') take(name);
    const result = real(...args);
    if (when === 'after') take(name);
    return result;
  };
  return { meddle, hooked };
});
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    statSync: hooked('statSync', real.statSync, 'after'),
    fstatSync: hooked('fstatSync', real.fstatSync, 'after'),
    writeFileSync: hooked('writeFileSync', real.writeFileSync, 'before'),
  };
});

const { readTextFile, writeNewFile } = await import('../setup/command.mjs');

const dir = mkdtempSync(join(tmpdir(), 'rpa-cli-swap-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const answer = (code: string): Outcome => ({ env: { ok: false, command: 'test', error: { code, message: code, fix: '', decidedBy: 'agent' } } });
const notRead = { notFile: answer('NOT_FILE'), tooLarge: answer('TOO_LARGE'), unreadable: answer('UNREADABLE') };
let n = 0;
const file = (content: string) => {
  const path = join(dir, `input-${n++}.json`);
  fs.writeFileSync(path, content);
  return path;
};

describe('a path changed by another process while a command works on it', () => {
  it('never reads a larger file put in place of the one it looked at: that one is checked and is too large', () => {
    const path = file('{"steps":[]}');
    const larger = file('x'.repeat(4096));
    meddle.at = 'statSync';
    meddle.run = () => fs.renameSync(larger, path);
    expect(readTextFile(path, 1024, notRead)).toEqual(notRead.tooLarge);
    expect(meddle.run).toBeUndefined();
  });

  it('reads the file it checked through its handle, not a larger one put in its place after the check', () => {
    const path = file('{"steps":[]}');
    const larger = file('x'.repeat(4096));
    meddle.at = 'fstatSync';
    meddle.run = () => fs.renameSync(larger, path);
    expect(readTextFile(path, 1024, notRead)).toBe('{"steps":[]}');
    expect(meddle.run).toBeUndefined();
  });

  it('answers tooLarge for a file that grew past the limit after its check', () => {
    const path = file('{"steps":[]}');
    meddle.at = 'fstatSync';
    meddle.run = () => appendFileSync(path, 'x'.repeat(2000));
    expect(readTextFile(path, 1024, notRead)).toEqual(notRead.tooLarge);
    expect(meddle.run).toBeUndefined();
  });

  it('answers FILE_EXISTS and leaves the file alone when one appears at the --out path before the write', () => {
    const out = join(dir, 'entry.js');
    meddle.at = 'writeFileSync';
    meddle.run = () => fs.writeFileSync(out, 'theirs');
    const result = writeNewFile('workflow copy-entry', 'usage', out, 'ours');
    expect(result?.env).toMatchObject({ ok: false, error: { code: 'FILE_EXISTS' } });
    expect(readFileSync(out, 'utf8')).toBe('theirs');
  });
});

describe('what the input path names', () => {
  it('reads a file of exactly the limit', () => {
    expect(readTextFile(file('x'.repeat(1024)), 1024, notRead)).toBe('x'.repeat(1024));
  });

  it.skipIf(process.platform === 'win32')('answers notFile for a named pipe without opening it, so it does not wait for a writer (skipped on Windows: no mkfifo)', () => {
    const pipe = join(dir, 'pipe');
    execFileSync('mkfifo', [pipe]);
    expect(readTextFile(pipe, 1024, notRead)).toEqual(notRead.notFile);
  });

  it.skipIf(process.getuid?.() === 0)('answers notFile for a folder this user may not read (skipped when the tests run as root, who may read it)', () => {
    const locked = join(dir, 'locked');
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      expect(readTextFile(locked, 1024, notRead)).toEqual(notRead.notFile);
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});
