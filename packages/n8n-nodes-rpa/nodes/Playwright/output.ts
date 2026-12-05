import type { IBinaryKeyData, IDataObject, INodeExecutionData, IPairedItemData } from 'n8n-workflow';
import type { DesktopProposal, DownloadedFile, ErrorCode, FoundRequest, Proposal, RequestRecord, Step, TaskResult } from 'n8n-rpa-engine';
import type { NodeContext } from './context.js';
import type { Compiled, LaneSuccess } from './operations/quick/shared.js';
import type { Engine } from './engine.js';
import { configCodeFor, configGuidanceFor, errorJson, guidanceFor, shownMessage, type FailureDetails } from './errors.js';
import { changeList, requestLabel, DESKTOP_EVIDENCE_LINE, desktopRepairEvidenceLine, desktopRepairProof, evidenceLine, fullSafetyFlags, leftOutList, modelSteps, NOT_REPLAYED_EVIDENCE_LINE, reviewChanges, reviewSteps, safetyLine } from './format.js';

/** A file-name-safe form of a name (lowercase, dashes), 'rpa' when nothing is left. */
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'rpa';

/** The failure screenshot and trace of a failed run as binary `screenshot` / `trace`, or undefined when there are none. */
async function failureBinary(ctx: NodeContext, r: { screenshot?: Buffer; trace?: Buffer }, label: string): Promise<IBinaryKeyData | undefined> {
  const binary: IBinaryKeyData = {};
  if (r.screenshot) binary.screenshot = await ctx.helpers.prepareBinaryData(r.screenshot, `${slug(label)}-failure.png`, 'image/png');
  if (r.trace) binary.trace = await ctx.helpers.prepareBinaryData(r.trace, `${slug(label)}-trace.zip`, 'application/zip');
  return Object.keys(binary).length ? binary : undefined;
}

type RunOk = Extract<TaskResult, { ok: true }>;
type RunFailure = Extract<TaskResult, { ok: false }>;
/** A JSON copy: log entries and step documents are plain data; n8n items must not share objects with the engine result. */
export const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** The step log as a person reads it: each note without the engine's `detected:` mark (shownMessage), as the message. */
const shownLog = (log: { note?: string }[]): IDataObject[] =>
  (plain(log) as unknown as IDataObject[]).map((e) => (typeof e.note === 'string' ? { ...e, note: shownMessage(e.note) } : e));
/** A failure after a run that finished: its output could not be built (for example the binary store failed). */
export const OUTPUT_NOT_BUILT = (why: string): string => `the run finished but its output could not be built: ${why}`;

/**
 * Facts a success may carry: the script lane always has them; the agent lane reports the files, blocked writes and the
 * base steps' name, version and hash once the engine sets them. Read from the result when present, never invented.
 */
interface RunFacts {
  name?: string | null;
  version?: number | null;
  hash?: string | null;
  files?: DownloadedFile[];
  blockedRequests?: RequestRecord[];
  verified?: boolean;
  /** Both lanes always carry it (it also keeps this interface from being a weak type). */
  submitted: boolean;
  /** The sign-in set a new password (signIn.changePassword). */
  passwordChanged?: true;
  /** The optional groups the run skipped, and why (script lane). */
  skippedGroups?: { name: string; from: number; to: number; why: string }[];
  /** Why AI Repair, though on, did not run: the steps are out of its reach (several downloads), so they ran without it. */
  repairOff?: string;
}

/** Run Steps Data item: page facts, identity, lane, the step log, and rows/files/blocked writes when present. */
export async function dataItem(
  ctx: NodeContext, r: RunOk, extra: { name: string | null; version: number | null; hash: string | null },
): Promise<INodeExecutionData> {
  const f: RunFacts = r;
  const binary: IBinaryKeyData = {};
  for (const o of r.outputs) {
    if (o.binary) binary[o.binary.name] = await ctx.helpers.prepareBinaryData(o.binary.data, o.binary.fileName, o.binary.mimeType);
  }
  const files: IDataObject[] = [];
  for (const file of f.files ?? []) {
    binary[file.binaryName] = await ctx.helpers.prepareBinaryData(file.data, file.fileName, file.mimeType);
    files.push({ fileName: file.fileName, mimeType: file.mimeType, bytes: file.data.length, binaryProperty: file.binaryName });
  }
  const name = f.name ?? extra.name;
  // Desktop read steps name their text (`as`) and readTable steps their table; browser outputs never carry a name, so
  // their items are unchanged.
  const values: IDataObject = Object.fromEntries(r.outputs.flatMap((o) => (o.as !== undefined && !o.table ? [[o.as, o.text ?? '']] : [])));
  const tables: IDataObject = Object.fromEntries(r.outputs.flatMap((o) => (o.as !== undefined && o.table
    ? [[o.as, {
      columns: [...o.table.columns], rows: o.table.rows.map((row) => ({ ...row })), rowCount: o.table.rowCount,
      // The columns whose password or credential-like cells the runner returned empty.
      ...(o.table.hiddenColumns ? { hiddenColumns: [...o.table.hiddenColumns] } : {}),
    }]]
    : [])));
  if (r.trace) binary.trace = await ctx.helpers.prepareBinaryData(r.trace, `${slug(name ?? '')}-trace.zip`, 'application/zip');
  const blocked = f.blockedRequests ?? [];
  const json: IDataObject = {
    url: r.page.url,
    title: r.page.title,
    status: r.page.status,
    name,
    version: f.version ?? extra.version,
    hash: f.hash ?? extra.hash,
    lane: r.lane,
    confirmed: r.confirmed,
    llmCalls: r.lane === 'agent' ? r.llmCalls : 0,
    // The run log columns (the scheduled bot example): wall time of the whole run, and chat model tokens (script lane:
    // none).
    durationMs: r.durationMs,
    llmTokens: r.lane === 'agent' ? r.tokens : 0,
    log: shownLog(r.log),
    // Rows only when row checks ran: an extract step on the script lane, always for agent-lane rows (the proof ran).
    ...(r.lane === 'agent' || f.verified ? { rows: r.rows.map((row) => ({ ...row })) } : {}),
    ...(Object.keys(values).length ? { values } : {}),
    ...(Object.keys(tables).length ? { tables } : {}),
    ...(files.length ? { files } : {}),
    ...(blocked.length ? { blockedRequests: blocked.map((b) => ({ ...b })) } : {}),
    ...(f.submitted ? { submitted: true } : {}),
    ...(f.passwordChanged ? { passwordChanged: true } : {}),
    ...(f.skippedGroups?.length ? { skippedGroups: f.skippedGroups.map((g) => ({ ...g })) } : {}),
    ...(f.repairOff ? { repairOff: f.repairOff } : {}),
  };
  return { json, ...(Object.keys(binary).length ? { binary } : {}) };
}

/**
 * Repaired steps item with the before/after screenshots as binaries, and the proof run's trace (`trace`): the new
 * steps replayed alone, for the reviewer to step through in a Trace Viewer. `attachmentNames` names only the screenshots.
 * Never uses the word "proposal".
 */
export async function repairedStepsItem(ctx: NodeContext, engine: Engine, p: Proposal, o: { byModel?: boolean } = {}): Promise<INodeExecutionData> {
  const binary: IBinaryKeyData = {};
  const names: string[] = [];
  for (const [which, version] of [['before', p.baseVersion ?? 0], ['after', p.version]] as const) {
    const png = p.screenshots[which];
    if (!png) continue;
    binary[which] = await ctx.helpers.prepareBinaryData(png, `${which}-v${version}.png`, 'image/png');
    names.push(which);
  }
  if (p.trace) binary.trace = await ctx.helpers.prepareBinaryData(p.trace, `${slug(p.name)}-v${p.version}-proof-trace.zip`, 'application/zip');
  return { json: repairedStepsJson(engine, p, names.join(','), o), ...(Object.keys(binary).length ? { binary } : {}) };
}

/**
 * The JSON of a Repaired steps item. The safety flags are the full list (fullSafetyFlags: every host, submission and
 * download, not only the new ones the engine flags), and the digest is computed over that list. Sign Steps recomputes
 * the same list and refuses an item that carries another one. `notReplayed`: browser steps that go to approval without
 * a replay (engine notReplayedProposal): no page was read, so there is no count-unverified flag, the flags also name each secret fill and password change,
 * and the evidence line is NOT_REPLAYED_EVIDENCE_LINE. `reviewSteps`: the steps as the review page and the emails list
 * them (format.ts reviewSteps; shown only, outside the digest: Sign Steps builds them again). `byModel`: the chat model
 * built or repaired these steps, so a description on a step it wrote is labelled as the AI's (modelSteps).
 */
export function repairedStepsJson(engine: Engine, proposal: Proposal, attachmentNames = '', o: { notReplayed?: boolean; byModel?: boolean } = {}): IDataObject {
  // Partly replayed (the test run stopped after it blocked a write): flagged as steps that were not run.
  const partly = proposal.evidence.stoppedAt !== undefined;
  const safetyFlags = fullSafetyFlags(engine, engine.parseScript(proposal.steps), o.notReplayed || partly
    ? { unverifiedCount: false, fieldsDropped: false, notReplayed: true }
    : { unverifiedCount: proposal.safetyFlags.includes(engine.UNVERIFIED_COUNT_FLAG), fieldsDropped: proposal.safetyFlags.includes(engine.EXTRACT_FIELDS_DROPPED) });
  const p: Proposal = withLeftOut({ ...proposal, safetyFlags });
  return {
    name: p.name,
    baseVersion: p.baseVersion,
    version: p.version,
    steps: plain(p.steps) as unknown as IDataObject,
    hash: p.hash,
    digest: engine.proposalDigest(p),
    evidence: { count: p.evidence.count, total: p.evidence.total, diff: { missing: [...p.evidence.diff.missing], extra: [...p.evidence.diff.extra] },
      ...(p.evidence.readPosts?.length ? { readPosts: [...p.evidence.readPosts] } : {}),
      ...(p.evidence.file ? { file: { ...p.evidence.file, columns: p.evidence.file.columns ? [...p.evidence.file.columns] : null } } : {}),
      ...(p.evidence.files ? {
        files: p.evidence.files.map((f) => ({ ...f, columns: f.columns ? [...f.columns] : null })),
        screenshots: [...(p.evidence.screenshots ?? [])],
      } : {}),
      ...(p.evidence.blocked?.length ? { blocked: p.evidence.blocked.map((f) => ({ step: f.step, method: f.method, host: f.host, path: f.path })) } : {}),
      ...(p.evidence.blockedMore ? { blockedMore: p.evidence.blockedMore } : {}),
      ...(p.evidence.stoppedAt !== undefined ? { stoppedAt: p.evidence.stoppedAt } : {}),
    },
    changes: p.changes.map((c) => ({ was: c.was, now: c.now })),
    safetyFlags: [...safetyFlags],
    evidenceLine: o.notReplayed ? NOT_REPLAYED_EVIDENCE_LINE : evidenceLine(p, engine),
    changeList: changeList(p),
    safetyLine: safetyLine(p),
    ...leftOutFields(p),
    // A repair (an entry that names what a step was): the change list as the approval emails show it, each entry from the
    // step's sentence (format.ts reviewChanges). Shown only, outside the digest: Sign Steps builds it again.
    ...(p.changes.some((c) => c.was !== null)
      ? { reviewChanges: reviewChanges(engine, p.steps.steps, p.changes, { shownUrl: engine.shownUrl, startUrl: p.steps.startUrl }) as unknown as IDataObject[] }
      : {}),
    reviewSteps: reviewSteps(p.steps.steps, {
      desktop: false, shownUrl: engine.shownUrl, startUrl: p.steps.startUrl, ...(o.byModel ? { byAi: modelSteps(engine, p.steps.steps, p.changes) } : {}),
    }) as unknown as IDataObject[],
    ...(p.evidence.blocked?.length ? { requestsFound: requestsFound(engine, p.steps.steps, p.evidence.blocked) as unknown as IDataObject[] } : {}),
    attachmentNames,
  };
}

/**
 * The JSON of a Repaired steps item for desktop steps from an import (engine desktopProposal): the same fields as a
 * browser item, so the approval template and Sign Steps take it unchanged. Nothing was replayed: the evidence is empty,
 * the evidence line (one of DESKTOP_EVIDENCE_LINES, by where the steps came from) says so, and there are no
 * screenshots. The safety flags are the engine's full list (desktopSafetyFlags), which Sign Steps recomputes; the
 * digest covers them. An AI repair's item (engine DesktopRepairProposal, a base version and evidence.proof) carries the
 * proof in its evidence, the evidence line built from it (desktopRepairEvidenceLine) and its reviewSteps. `secretVariables`: the names of the steps' secret variables (never a value), for the approval email
 * to mark them as the review page does; shown only, neither the digest nor the signature covers them.
 */
export function desktopRepairedStepsJson(engine: Engine, proposal: DesktopProposal, line: string = DESKTOP_EVIDENCE_LINE, secretVariables: readonly string[] = []): IDataObject {
  const safetyFlags = engine.desktopSafetyFlags(engine.parseDesktopScript(proposal.steps));
  const p: DesktopProposal = withLeftOut({ ...proposal, safetyFlags });
  // An AI repair's proof (version N+1 of base N): part of the evidence, so the digest covers it and the line is built from it.
  const proof = desktopRepairProof(p);
  return {
    name: p.name,
    baseVersion: p.baseVersion,
    version: p.version,
    steps: plain(p.steps) as unknown as IDataObject,
    hash: p.hash,
    digest: engine.proposalDigest(p),
    evidence: {
      count: p.evidence.count, total: p.evidence.total, diff: { missing: [...p.evidence.diff.missing], extra: [...p.evidence.diff.extra] },
      ...(proof ? { proof: plain(proof) as unknown as IDataObject } : {}),
    },
    changes: p.changes.map((c) => ({ was: c.was, now: c.now })),
    safetyFlags: [...safetyFlags],
    evidenceLine: proof ? desktopRepairEvidenceLine(p) : line,
    changeList: changeList(p),
    safetyLine: safetyLine(p),
    ...leftOutFields(p),
    ...(secretVariables.length ? { secretVariables: [...secretVariables] } : {}),
    // A repair's steps as the approval email lists them (an import adds its own, with its start values).
    ...(proof ? { reviewSteps: reviewSteps(p.steps.steps, { desktop: true, secretVariables, rowWords: engine.rowTargetWords }) as unknown as IDataObject[] } : {}),
    attachmentNames: '',
  };
}

/**
 * For the review page only (shown, never signed): each write the test run blocked, with its label and whether the
 * approver may allow it. Not a sign-in step (its page goes on the Site Login), not a paginate step, and a method, host
 * and path an allowed request can have (none with a masked part); `why` says what to do instead.
 */
export function requestsFound(engine: Pick<Engine, 'ALLOW_METHODS' | 'ALLOW_HOST' | 'ALLOW_PATH'>, steps: readonly Step[], found: readonly FoundRequest[]) {
  return found.map((f) => {
    const step = steps[f.step - 1] as unknown as Record<string, unknown> | undefined;
    const why = step && 'signIn' in step
      ? "a sign-in sends it: add that page to the Site Login's Pages Where the Password May Be Typed"
      : step && 'paginate' in step
      ? 'a step that pages through sends it: it cannot be allowed yet'
      : !engine.ALLOW_METHODS.includes(f.method) || !engine.ALLOW_HOST.test(f.host) || !engine.ALLOW_PATH.test(f.path)
      ? 'its address has a part that changes or is hidden: it cannot be allowed'
      : undefined;
    return { step: f.step, method: f.method, host: f.host, path: f.path, label: requestLabel(f), allowable: why === undefined, ...(why ? { why } : {}) };
  });
}

/** The proposal with `leftOut` only when it has lines: an empty list is no field, so the digest stays as it was. */
function withLeftOut<P extends { leftOut?: string[] }>(p: P): P {
  const { leftOut, ...rest } = p;
  return (leftOut?.length ? { ...rest, leftOut: [...leftOut] } : rest) as P;
}

/** `leftOut` and the shown `leftOutList` (format.ts), which Sign Steps binds to the digest; nothing when there are none. */
function leftOutFields(p: { leftOut?: string[] }): IDataObject {
  return p.leftOut?.length ? { leftOut: [...p.leftOut], leftOutList: leftOutList(p) } : {};
}

/**
 * Error item for a failed or blocked run: `{ error: "<code>: <message>", message, details }` plus screenshot and trace
 * binaries. The message is the one a person reads (shownMessage); the guidance is chosen by the engine's own.
 */
export async function failureItem(
  ctx: NodeContext, f: RunFailure | { code: ErrorCode; message: string; passwordChanged?: true },
  details: { name: string | null; version: number | null; hash: string }, paired: IPairedItemData[],
): Promise<INodeExecutionData> {
  const full = 'ok' in f ? f : undefined;
  let binary = full ? await failureBinary(ctx, full, details.name ?? '') : undefined;
  // A desktop run's failure evidence: the control list beside the masked picture (binary screenshot, as a browser's).
  if (full?.controls) binary = { ...binary, controls: await ctx.helpers.prepareBinaryData(Buffer.from(full.controls, 'utf8'), `${slug(details.name ?? '')}-controls.txt`, 'text/plain') };
  // The files earlier steps downloaded before the failure, under the binary names a success gives them.
  const files: IDataObject[] = [];
  for (const file of full?.files ?? []) {
    binary = { ...binary, [file.binaryName]: await ctx.helpers.prepareBinaryData(file.data, file.fileName, file.mimeType) };
    files.push({ fileName: file.fileName, mimeType: file.mimeType, bytes: file.data.length, binaryProperty: file.binaryName });
  }
  const message = shownMessage(f.message);
  const d: FailureDetails = {
    code: f.code,
    message,
    name: details.name,
    version: full?.version ?? details.version,
    hash: full?.hash ?? details.hash,
    lane: full?.lane ?? null,
    stepIntent: full?.failure?.intent ?? null,
    traceRef: binary?.trace ? 'trace' : null,
    // Beside the missing trace: why it was not kept (a trace larger than the engine keeps).
    ...(full?.traceNote && !binary?.trace ? { traceNote: full.traceNote } : {}),
    durationMs: full?.durationMs ?? 0,
    llmTokens: full?.tokens ?? 0,
    llmCalls: full?.llmCalls ?? 0,
    log: full ? shownLog(full.log) : [],
    submitted: full?.submitted === true,
    ...(f.passwordChanged ? { passwordChanged: true as const } : {}),
    guidance: guidanceFor(f.code, f.message),
    ...(full?.missingControls?.length ? { missingControls: full.missingControls.map((c) => ({ ...c, offered: [...c.offered] })) } : {}),
    ...(files.length ? { files } : {}),
    ...(full?.repairOff ? { repairOff: full.repairOff } : {}),
    ...(full?.evidence ? { evidence: full.evidence } : {}),
    ...(full?.noPicture ? { noPicture: full.noPicture } : {}),
    // No free browser session within the wait: nothing ran, as with RPA Control's no_free_machine (Run Steps and the quick operations alike).
    ...(full?.cause ? { cause: full.cause, nothingWritten: true as const } : {}),
  };
  return { json: errorJson(`${f.code}: ${message}`, message, d), pairedItem: paired, ...(binary ? { binary } : {}) };
}

/** Error item for a configuration problem: the message as is, `configError: true`, no code. */
export function configErrorItem(message: string, name: string | null, paired: IPairedItemData[]): INodeExecutionData {
  return {
    json: errorJson(message, message, { configError: true, code: configCodeFor(message), name, version: null, hash: '', lane: null, log: [], submitted: false, guidance: configGuidanceFor(message) }),
    pairedItem: paired,
  };
}

/**
 * The Data item of a quick operation: `{ url, title, status, ...fields, steps, blockedRequests? }`.
 * `steps` is a JSON copy of the compiled step document (`{ steps }`), ready to paste into Run Steps. It has no
 * startUrl: the start page comes from the first goto, so Run Steps does not load it twice.
 * `blockedRequests` is present only when a write was blocked and logged.
 */
export function quickEnvelope(r: LaneSuccess, compiled: Compiled, fields: IDataObject = {}): IDataObject {
  return {
    url: r.page.url,
    title: r.page.title,
    status: r.page.status,
    ...fields,
    steps: plain(compiled.script) as unknown as IDataObject,
    ...(r.blockedRequests.length ? { blockedRequests: r.blockedRequests.map((b) => ({ method: b.method, host: b.host, path: b.path })) } : {}),
  };
}

const CAPTURE_EXTENSIONS: Record<string, string> = { 'image/png': '.png', 'application/pdf': '.pdf' };

/**
 * The run's screenshot or PDF as a binary under `property` (Options → Put Output in Field). The file is named after the
 * binary field plus the capture's extension (`screenshot.png`, `pdf.pdf`, `pageShot.png`), never after the step index.
 * Missing output throws: executeQuickOp turns that into an `incomplete` error item, never a silent success.
 */
export async function stepBinary(ctx: NodeContext, r: LaneSuccess, verb: 'screenshot' | 'pdf', property: string): Promise<IBinaryKeyData> {
  const out = r.outputs.find((o) => o.verb === verb && o.binary !== undefined);
  if (!out?.binary) throw new Error(`the run finished without a ${verb} output`);
  const ext = /\.[a-z0-9]+$/i.exec(out.binary.fileName)?.[0] ?? CAPTURE_EXTENSIONS[out.binary.mimeType] ?? '';
  return { [property]: await ctx.helpers.prepareBinaryData(out.binary.data, `${property}${ext}`, out.binary.mimeType) };
}

export type ExtractOutputMode = 'rowPerItem' | 'allInOne';

/**
 * Extract Data success items. One Item per Row: the row's fields plus
 * `_meta: { url, title, status, rowCount, confirmed, row }` (1-based `row`); the first row's `_meta` also carries `steps`
 * and `blockedRequests` (when any). A zero-row success is one item with `rowCount: 0` and `row: null`. All Rows in One
 * Item: the envelope plus `rows`, `rowCount`, `confirmed`. No pairedItem: executeQuickOp sets it on every item.
 * `confirmed` needs a Stated Total Pattern. The engine checks a stated total only when one is set, so the
 * guard below changes nothing for a real run; it keeps that rule in the node's own contract.
 * A row key `_meta` (a table column headed "_meta") is renamed in place to the next free `_meta_<n>` (n ≥ 2).
 */
export function extractItems(r: LaneSuccess, compiled: Compiled, mode: ExtractOutputMode): INodeExecutionData[] {
  const rowCount = r.rows.length;
  const confirmed = r.confirmed && compiled.output?.totalPattern !== undefined;
  if (mode === 'allInOne') return [{ json: quickEnvelope(r, compiled, { rows: r.rows.map((row) => ({ ...row })), rowCount, confirmed }) }];
  const envelope = quickEnvelope(r, compiled);
  const meta = (row: number | null, first: boolean): IDataObject => ({
    url: envelope.url, title: envelope.title, status: envelope.status, rowCount, confirmed, row,
    ...(first ? { steps: envelope.steps, ...(envelope.blockedRequests !== undefined ? { blockedRequests: envelope.blockedRequests } : {}) } : {}),
  });
  if (rowCount === 0) return [{ json: { _meta: meta(null, true) } }];
  return r.rows.map((row, k) => ({ json: { ...freeMetaKey(row), _meta: meta(k + 1, k === 0) } }));
}

/** A copy of the row with its `_meta` key (if any) renamed in place to the first `_meta_<n>` (n ≥ 2) the row lacks. */
function freeMetaKey(row: Record<string, string>): IDataObject {
  if (!Object.hasOwn(row, '_meta')) return { ...row };
  let n = 2;
  while (Object.hasOwn(row, `_meta_${n}`)) n++;
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key === '_meta' ? `_meta_${n}` : key, value]));
}
