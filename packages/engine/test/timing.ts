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
 * `times` larger, back to back, so both runs see the same machine load. Linear work takes at most `times` as long (less,
 * with fixed costs), a quadratic path `times * times`. The ceiling sits between the two, at times^1.5 (8 times larger:
 * linear 8, ceiling 22.6, quadratic 64), so a load burst during the larger run alone has almost 3x room before it fails.
 */
export const linearCeiling = (times: number): number => times ** 1.5;

/**
 * How many times longer `work(large)` takes than `work(small)`: each size runs twice, back to back, and the faster run
 * counts, so a burst of load during one run does not decide it. Compare with linearCeiling(large / small). Build the
 * inputs inside `work` only when building them is part of what is measured.
 */
export function growth(work: (size: number) => unknown, small: number, large: number): number {
  const fastest = (size: number) => Math.min(...[0, 1].map(() => { const t = performance.now(); work(size); return performance.now() - t; }));
  const s = fastest(small);
  return fastest(large) / Math.max(s, 0.05);
}
