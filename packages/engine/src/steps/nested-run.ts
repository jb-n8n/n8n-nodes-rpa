import type { runSteps as RunSteps } from './run.js';

let runner: typeof RunSteps | undefined;

/**
 * steps/run.ts hands over its runSteps once, when it loads. paginate (handlers/data.ts) runs its `each` steps through
 * it, so no handler imports run.ts, which imports the handler table.
 */
export function setNestedRunner(run: typeof RunSteps): void {
  runner = run;
}

export const runSteps: typeof RunSteps = (...args) => runner!(...args);
