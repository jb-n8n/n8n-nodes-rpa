// The wait for a fresh sign-in code window, shared by the proof and adoption. Not exported from the package.
import { msUntilNextWindow } from '../secrets/totp.js';

const TOTP_WINDOW_MS = 30_000;

/**
 * Never type again a sign-in code typed at `after` (epoch ms): while now is still in that code's 30-second window, wait
 * for the next window (and 250 ms more). 'no_time' when that wait would reach `deadline` (nothing waited), 'cancelled'
 * when `signal` aborts before or during the wait (it ends at once). The proof's full replay and adoption's run (after an
 * earlier sign-in on the same Site Login) both wait here.
 */
export async function waitForFreshCode(after: number, opts: { deadline?: number; signal?: AbortSignal } = {}): Promise<'ready' | 'no_time' | 'cancelled'> {
  const { signal } = opts;
  if (signal?.aborted) return 'cancelled';
  if (Math.floor(Date.now() / TOTP_WINDOW_MS) !== Math.floor(after / TOTP_WINDOW_MS)) return 'ready';
  const wait = msUntilNextWindow(Date.now()) + 250;
  if (Date.now() + wait >= (opts.deadline ?? Infinity)) return 'no_time';
  await new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, wait);
    signal?.addEventListener('abort', done, { once: true });
  });
  return signal?.aborted ? 'cancelled' : 'ready';
}
