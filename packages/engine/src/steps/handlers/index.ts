import type { DesktopVerb, StepVerb } from '../../types.js';
import type { SurfaceKind } from '../../surface/surface.js';
import type { Handler } from '../run.js';
import { authHandlers } from './auth.js';
import { basicHandlers } from './basic.js';
import { captureHandlers } from './capture.js';
import { dataHandlers } from './data.js';
import { filesHandlers } from './files.js';
import { inputHandlers } from './input.js';

/** A verb of either surface kind: the browser's, or the desktop's (which adds key and expectFile). */
export type AnyVerb = StepVerb | DesktopVerb;

/**
 * Step handlers per surface kind: the browser's are listed here, one handler for every step verb; the desktop's are
 * registered by desktop/handlers.ts.
 */
export const HANDLERS: Record<SurfaceKind, Partial<Record<AnyVerb, Handler>>> = {
  browser: {
    ...basicHandlers, ...dataHandlers, ...authHandlers, ...filesHandlers, ...captureHandlers, ...inputHandlers,
  } satisfies Record<StepVerb, Handler>,
  desktop: {},
};

/** Registers handlers for one surface kind. The returned function restores that kind's previous entries for these verbs. */
export function registerHandlers(kind: SurfaceKind, map: Partial<Record<AnyVerb, Handler>>): () => void {
  const table = HANDLERS[kind];
  const previous = new Map((Object.keys(map) as AnyVerb[]).map((verb) => [verb, table[verb]] as const));
  Object.assign(table, map);
  return () => {
    for (const [verb, handler] of previous) {
      if (handler) table[verb] = handler;
      else delete table[verb];
    }
  };
}
