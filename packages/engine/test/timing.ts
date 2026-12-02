/**
 * Wall-clock ceilings for timing assertions, in the engine and the node tests.
 *
 * Locally a ceiling is the number written in the test: those numbers catch a quadratic path or a missed cancellation, so
 * they stay tight. A shared CI runner (a few vCPUs, Chromium and other test files alongside) is several times slower in
 * bursts, so with `CI` set every ceiling gets TIMING_SCALE times the room.
 *
 * `below` is for an assertion that tells two durations apart (a cancellation against the step timeout it cuts short, a
 * reserve against the budget): the scaled ceiling never reaches the slower one, so the test still tells them apart on CI.
 */
export const TIMING_SCALE = /^(1|true)$/i.test(process.env.CI ?? '') ? 4 : 1;

export const bound = (ms: number, below = Number.POSITIVE_INFINITY): number => Math.min(ms * TIMING_SCALE, below);

/**
 * A complexity check that does not read the wall clock as a pass mark: the same work is timed at a small size and at a size
 * `times` larger, back to back. Linear work takes about `times` as long (less with fixed costs, more once the larger input
 * leaves the CPU cache: up to 1.5x more, measured), a quadratic path `times * times`. The ceiling sits between the two, at
 * times^1.5: for 16 times the input, linear 16, ceiling 64, quadratic 256. Use 16 where the work is linear all the way;
 * 8 (ceiling 22.6) leaves too little room above linear for the cache effects.
 */
export const linearCeiling = (times: number): number => times ** 1.5;

/** CPU time this process has used, in ms: unlike the wall clock, it does not grow while the process waits for a CPU. */
export const cpuMs = (): number => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};

/**
 * How many times more CPU time `work` takes on `make(large)` than on `make(small)`. Both inputs are built first, then the
 * sizes run in turn, three times each, and the fastest run of each counts. CPU time rather than the wall clock, so a
 * loaded machine (other processes, other test files) does not count against the work. Compare with
 * linearCeiling(large / small).
 */
export function growth<I>(make: (size: number) => I, work: (input: I) => unknown, small: number, large: number): number {
  const inputs = [make(small), make(large)];
  const best = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let round = 0; round < 3; round++) {
    inputs.forEach((input, i) => {
      const t0 = cpuMs();
      work(input);
      best[i] = Math.min(best[i], cpuMs() - t0);
    });
  }
  return best[1] / Math.max(best[0], 0.05);
}
