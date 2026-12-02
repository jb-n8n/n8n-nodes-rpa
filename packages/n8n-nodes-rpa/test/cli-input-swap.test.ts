// The offline commands' file input and --out (setup/command.mts) when another process changes the path while a command
// works on it: the file a command checked is the file it reads, and --out never writes over a file that appeared.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Outcome } from '../setup/envelope.mjs';

const { meddle, after, before } = vi.hoisted(() => {
  /** Runs once, right after the next check of the file (or before the next write): another process at work. */
  const meddle: { next?: () => void } = {};
  const take = () => {
    const run = meddle.next;
    meddle.next = undefined;
    run?.();
  };
  const after = <A extends unknown[], R>(real: (...args: A) => R) => (...args: A): R => {
    const result = real(...args);
    take();
    return result;
  };
  const before = <A extends unknown[], R>(real: (...args: A) => R) => (...args: A): R => {
    take();
    return real(...args);
  };
  return { meddle, after, before };
});
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    statSync: after(real.statSync),
    fstatSync: after(real.fstatSync),
    existsSync: after(real.existsSync),
    writeFileSync: before(real.writeFileSync),
  };
});

const { readTextFile, writeNewFile } = await import('../setup/command.mjs');

const dir = mkdtempSync(join(tmpdir(), 'rpa-cli-swap-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const answer = (code: string): Outcome => ({ env: { ok: false, command: 'test', error: { code, message: code, fix: '', decidedBy: 'agent' } } });
const notRead = { notFile: answer('NOT_FILE'), tooLarge: answer('TOO_LARGE'), unreadable: answer('UNREADABLE') };

describe('a path changed by another process while a command works on it', () => {
  it('reads the file it checked, not a larger one put in its place after the check', () => {
    const path = join(dir, 'steps.json');
    const larger = join(dir, 'larger.json');
    fs.writeFileSync(path, '{"steps":[]}');
    fs.writeFileSync(larger, 'x'.repeat(4096));
    meddle.next = () => fs.renameSync(larger, path);
    expect(readTextFile(path, 1024, notRead)).toBe('{"steps":[]}');
    expect(meddle.next).toBeUndefined();
  });

  it('answers FILE_EXISTS and leaves the file alone when one appears at the --out path before the write', () => {
    const out = join(dir, 'entry.js');
    meddle.next = () => fs.writeFileSync(out, 'theirs');
    const result = writeNewFile('workflow copy-entry', 'usage', out, 'ours');
    expect(result?.env).toMatchObject({ ok: false, error: { code: 'FILE_EXISTS' } });
    expect(readFileSync(out, 'utf8')).toBe('theirs');
  });
});
