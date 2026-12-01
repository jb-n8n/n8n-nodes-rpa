// Which browser step documents AI repair can never repair, though the steps themselves run. Offline and without
// Playwright, so `steps check` (steps/check.ts) warns with the same rule a run applies (lane/task.ts).
import { REPAIR_OFF_DOWNLOADS } from '../messages.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** The top-level steps of a raw document (bare array or `{ steps }`); [] for anything else. Never throws. */
function topSteps(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  return isObj(raw) && Array.isArray(raw.steps) ? raw.steps : [];
}

/** The steps of a raw document (bare array or `{ steps }`), paginate bodies included; [] for anything else. Never throws. */
export function rawSteps(raw: unknown): Obj[] {
  const out: Obj[] = [];
  const walk = (list: unknown[]) => {
    for (const step of list) {
      if (!isObj(step)) continue;
      out.push(step);
      const pages = step.paginate;
      if (isObj(pages) && Array.isArray(pages.each)) walk(pages.each);
    }
  };
  walk(topSteps(raw));
  return out;
}

export const downloadOf = (s: Obj) => (isObj(s.download) ? (s.download as { via?: unknown; check?: unknown }) : undefined);

/**
 * Why AI repair cannot repair these stored steps whatever the node's settings, or undefined. The repair of a download
 * reproduces one file: steps with more than one download step, a download inside paginate, or a download and an extract
 * step are out of its reach. The steps still run: with AI Repair on, a run goes on without repair and says this.
 */
export function repairOffReason(raw: unknown): string | undefined {
  const steps = rawSteps(raw);
  const downloads = steps.filter((s) => downloadOf(s)).length;
  if (downloads === 0) return undefined;
  const top = topSteps(raw).filter((s) => isObj(s) && downloadOf(s)).length;
  return top !== 1 || downloads !== 1 || steps.some((s) => 'extract' in s) ? REPAIR_OFF_DOWNLOADS : undefined;
}
