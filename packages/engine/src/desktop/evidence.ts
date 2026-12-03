// Failure evidence of a desktop run: what the app looked like when a step failed, for the person who fixes the bot. Taken
// once, right after the failing step and before AI repair touches the app, with the same view AI repair reads: the
// runner's `look` (the masked picture of the run's own windows, RepairPicture) and the masked text view of the window's
// controls. No second masking path: the runner covers password and credential-like fields, every control the run typed
// into and every control showing a masked value, or makes no picture; the text view masks the same values. The runner's
// unmasked `screenshot` method is never used here.
import type { Masker } from '../secrets/mask.js';
import { otherWindows, viewText } from './repair/session.js';
import type { DesktopSurface } from './surface.js';

/**
 * What the caller asks for: 'take' takes the evidence; 'not_kept' and 'limit' take nothing and only say why there is none
 * (the item will not be kept because the node stops the workflow; the node run already has its share). Absent: nothing
 * at all (the instance policy turns evidence off).
 */
export type EvidenceMode = 'take' | 'not_kept' | 'limit';

/** What a failed run carries: `picture` (picture and controls), `text` (controls only, `noPicture` says why), or why there is none. */
export type EvidenceKind = 'picture' | 'text' | 'not_kept' | 'limit';

export interface FailureEvidence {
  evidence?: EvidenceKind;
  /** The masked picture (PNG), with `evidence: 'picture'`. The browser's failure picture has the same field. */
  screenshot?: Buffer;
  /** The text view of the window's controls, masked, at most EVIDENCE_MAX_TEXT characters. */
  controls?: string;
  /** Why the controls came without a picture (masked, or the engine's own words). */
  noPicture?: string;
}

/** The picture is taken only when at least this much of the run's time is left (the runner may check for up to 12 s). */
export const EVIDENCE_MIN_TIME_MS = 15_000;
/** A larger picture is dropped, never cut. */
export const EVIDENCE_MAX_PICTURE_BYTES = 4 * 1024 * 1024;
/** The text view's length; a longer one is cut and ends with EVIDENCE_TEXT_CUT. */
export const EVIDENCE_MAX_TEXT = 12_000;
/** The view's elements, as AI repair reads them. */
export const EVIDENCE_MAX_ELEMENTS = 400;
export const EVIDENCE_TEXT_CUT = `\n… (cut at ${EVIDENCE_MAX_TEXT.toLocaleString('en-US')} characters)`;
export const EVIDENCE_NO_TIME = 'less than 15 s of the run\'s time was left, so the runner was not asked for a picture';
export const EVIDENCE_PICTURE_TOO_LARGE = 'the picture was larger than 4 MB';
export const EVIDENCE_SECRETS_WITHHELD =
  'the steps are not signed, so the values of RPA Secret Variables never go to the runner, and a picture needs them there to cover them';

/**
 * The evidence of a failed step, as `mode` asks. `masker` is the run's (every secret, and every value typed so far): the
 * view adds the surface's typed values and clipboard texts to it, and the picture's runner covers the same values.
 * `withheld`: the run may not send its secrets to the runner (unsigned steps with secret variables), so no picture is
 * asked for. Never throws: a failure to take it gives no evidence and never changes the run's own failure.
 */
export async function failureEvidence(surface: DesktopSurface, masker: Masker, opts: { mode?: EvidenceMode; msLeft: number; withheld?: boolean }): Promise<FailureEvidence> {
  if (opts.mode === undefined) return {};
  if (opts.mode !== 'take') return { evidence: opts.mode };
  if (surface.isClosed()) return {};
  try {
    const picture = opts.msLeft >= EVIDENCE_MIN_TIME_MS && opts.withheld !== true;
    const wins = await surface.windows().catch(() => []);
    const view = await surface.view(masker, { maxNodes: EVIDENCE_MAX_ELEMENTS, ...(picture ? { picture: true } : {}) });
    const text = viewText(view, otherWindows(wins, masker));
    const controls = text.length > EVIDENCE_MAX_TEXT ? `${text.slice(0, EVIDENCE_MAX_TEXT - EVIDENCE_TEXT_CUT.length)}${EVIDENCE_TEXT_CUT}` : text;
    const png = view.picture ? Buffer.from(view.picture.base64, 'base64') : undefined;
    if (png && png.length > 0 && png.length <= EVIDENCE_MAX_PICTURE_BYTES) return { evidence: 'picture', screenshot: png, controls };
    const why = opts.withheld === true ? EVIDENCE_SECRETS_WITHHELD : !picture ? EVIDENCE_NO_TIME : png && png.length > EVIDENCE_MAX_PICTURE_BYTES ? EVIDENCE_PICTURE_TOO_LARGE : view.noPicture ?? 'the runner sent no picture';
    return { evidence: 'text', controls, noPicture: why };
  } catch {
    return {};
  }
}
