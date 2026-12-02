import { expect } from 'vitest';

/**
 * Timing assertions for the engine and the node tests. Three kinds, by what the test guards:
 *
 * - The cost of work that grows with its input (a parser, a masker, an import): `expectLinear`. It compares the CPU time
 *   at two sizes, which catches a quadratic path, and holds the larger size to an absolute CPU-time ceiling, which
 *   catches a linear path that became many times slower. CPU time, because machine load does not move it.
 * - Work a limit bounds (an import that stops at its work limit whatever the input): `fastestCpuMs` against a CPU
 *   ceiling, since its time does not grow with the input.
 * - Work too small to time at two sizes (a few milliseconds), or that runs in the browser (where CPU time is not this
 *   process's): a wall-clock `bound`, with a line next to it that says why.
 * - A duration that tells two things apart (a cancellation against the step timeout it cuts short, a reserve against
 *   the budget): `bound(ms, below)`.
 *
 * Wall-clock ceilings are the number written in the test locally. A shared CI runner (a few vCPUs, Chromium and other
 * test files alongside) is several times slower in bursts, so with `CI` set every wall-clock ceiling gets TIMING_SCALE
 * times the room; `below` caps it so a scaled ceiling never reaches the slower of the two durations it tells apart. CPU
 * ceilings are not scaled: load does not move them, and their tenfold room covers a slower CPU.
 */
export const TIMING_SCALE = /^(1|true)$/i.test(process.env.CI ?? '') ? 4 : 1;

export const bound = (ms: number, below = Number.POSITIVE_INFINITY): number => Math.min(ms * TIMING_SCALE, below);

/** CPU time this process has used, in ms: unlike the wall clock, it does not grow while the process waits for a CPU. */
export const cpuMs = (): number => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};

/** A measured run time below this (ms) counts as this much: a ratio is never divided by a time the clock cannot tell. */
const FLOOR_MS = 0.05;
/** Runs per size; the fastest counts, so a burst of other work in one run does not decide the result. */
const ROUNDS = 3;

export interface Growth {
  small: number;
  large: number;
  /** CPU ms of the fastest run at each size. */
  smallMs: number;
  largeMs: number;
  /** largeMs / smallMs, and the most it may be: (large / small)^1.5. */
  ratio: number;
  ceiling: number;
}

/**
 * Times `work` on `make(large / times)` and on `make(large)` in CPU ms. Linear work takes about `times` as long at the
 * larger size (less with fixed costs, up to 1.5 times more once the larger input leaves the CPU cache), a quadratic path
 * `times` squared. The ceiling sits between them at times^1.5: for 16 times the input, linear 16, ceiling 64, quadratic
 * 256. A step of 8 (ceiling 22.6) leaves too little room above linear for the cache.
 *
 * What it needs: `make` builds an input and is not timed (keep it cheap: it runs once per size, before any timing);
 * `work` is what is timed and must give the same result each time (it runs ROUNDS times per size, sizes in turn); the
 * smaller size should still take a millisecond or more, or the ratio is noise.
 */
export async function growth<I>(make: (size: number) => I, work: (input: I) => unknown, large: number, times = 16): Promise<Growth> {
  const small = Math.round(large / times);
  const inputs = [make(small), make(large)];
  const best = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let round = 0; round < ROUNDS; round++) {
    for (const [i, input] of inputs.entries()) {
      const t0 = cpuMs();
      await work(input);
      best[i] = Math.min(best[i], cpuMs() - t0);
    }
  }
  const [smallMs, largeMs] = best;
  return { small, large, smallMs, largeMs, ratio: largeMs / Math.max(smallMs, FLOOR_MS), ceiling: (large / small) ** 1.5 };
}

/** The fastest of ROUNDS runs of `work`, in CPU ms: for work a limit bounds (no ratio to take), held to a CPU ceiling. */
export async function fastestCpuMs(work: () => unknown): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let round = 0; round < ROUNDS; round++) {
    const t0 = cpuMs();
    await work();
    best = Math.min(best, cpuMs() - t0);
  }
  return best;
}

/**
 * Asserts that `work` is linear in its input (growth) and that at the large size it takes less than `maxCpuMs` of CPU
 * time: about ten times what it takes today, named next to the test.
 */
export async function expectLinear<I>(
  make: (size: number) => I, work: (input: I) => unknown, large: number, maxCpuMs: number, times = 16,
): Promise<Growth> {
  const g = await growth(make, work, large, times);
  const said = `${g.small} → ${g.large}: ${g.smallMs.toFixed(1)} → ${g.largeMs.toFixed(1)} ms of CPU`;
  expect(g.ratio, `${said}; ${times} times the input may take at most ${g.ceiling.toFixed(1)} times as long`).toBeLessThan(g.ceiling);
  expect(g.largeMs, `${said}; at most ${maxCpuMs} ms at the large size`).toBeLessThan(maxCpuMs);
  return g;
}
