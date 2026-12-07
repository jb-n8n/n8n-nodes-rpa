import { randomUUID } from 'node:crypto';
import type { INodeExecutionData, IDataObject } from 'n8n-workflow';
import type { BrowserEndpoint, TrustInput } from 'n8n-rpa-engine';
import type { NodeContext } from '../context.js';
import type { Engine } from '../engine.js';
import { executionPolicy } from '../policy-gate.js';
import { auditKeyOf, POLICY_INVALID, QUEUE_LIST_MISSING, type AuditPolicy, type PolicyState } from '../policy.js';
import { auditTarget, directRoute, type AuditTarget } from './direct.js';
import { AUDIT_EVENT_VERSION, originOf, REQUIRED_WAIT_MS, scrub } from './format.js';

/**
 * Audit events of the RPA node: what it approved, rejected, imported and ran, and what the instance policy refused,
 * sent to the receiver the instance policy names (`audit`), in the format of RPA Control's own events
 * (docs/reference/audit-events.md): `{ v, id, time, source, instance, seq, event, actor, ... }`.
 *
 * The source is `rpa-node`; the instance a random UUID per n8n process start; `seq` counts this process's events from 0.
 * Every event says where it happened (workflowId, executionId, the execution's mode, the node's name) and under which
 * policy (policyHash). The settings live only in the instance policy, so nothing a workflow editor sets (a parameter,
 * an expression, a credential, Continue On Fail, a branch) turns an event off: the events are sent by the operations
 * themselves, before their output exists.
 *
 * What an event holds: names, ids, versions, step hashes, key fingerprints, outcomes and codes. Never a secret, a
 * credential value, a step value, a run variable or a signature. As a second guard every string passes scrub(): the
 * secrets the caller names are masked, an address loses its user name, password, query and fragment, control characters
 * go, and a string is cut at MAX_TEXT characters.
 */

export { AUDIT_EVENT_VERSION, REQUIRED_WAIT_MS, scrub } from './format.js';

/** The source of the node's events. */
export const AUDIT_SOURCE = 'rpa-node';
/** This process's instance: a random UUID per start. */
export const AUDIT_INSTANCE = randomUUID();

/** The events the node sends, and when. docs/reference/audit-events.md has one row for each (a test holds the page to it). */
export const NODE_AUDIT_EVENTS = Object.freeze({
  'bot.import': 'Import Steps imported steps (outcome ok) or could not (failed, refused): one per input item, Try Only included',
  'bot.approve': 'Sign Steps signed an approval (ok), or refused to (refused)',
  'bot.reject': 'Sign Steps recorded a rejection (ok), or refused to (refused)',
  'bot.rebind': 'Sign Steps re-signed for this n8n an approval made on another n8n instance with the same key pair, no new decision (ok), or refused to (refused)',
  'bot.run': 'Run Steps started a run (phase start) and the run ended (phase end), browser and desktop steps alike',
  'bot.refuse': 'Run Steps refused an item before its run started',
  'operation.run': 'a quick operation (Screenshot, Get Page, PDF, Extract, Fill Form, Download) started an item (ok), or refused to (refused)',
  'policy.refuse': 'the instance policy refused a credential, in any operation',
});
export type NodeAuditEvent = keyof typeof NODE_AUDIT_EVENTS;

/** The bot an event is about. Fields that are not known are null (or left out: keyFingerprint). */
export interface AuditBot {
  name: string | null;
  version?: number | null;
  hash?: string | null;
  /** The fingerprint of the key pair that signed (Sign Steps) or whose approval verified (Run Steps). */
  keyFingerprint?: string;
}

let nextSeq = 0;

/**
 * One event: the envelope (v, id, time, source, instance, seq, event) and the fields, scrubbed. `seq` is taken here, so
 * events are numbered in the order they were made.
 */
export function auditEvent(event: NodeAuditEvent, fields: Record<string, unknown>, opts: { secrets?: readonly (string | undefined | null)[]; now?: Date } = {}): Record<string, unknown> {
  const body = scrub(fields, opts.secrets) as Record<string, unknown>;
  return { ...body, v: AUDIT_EVENT_VERSION, id: randomUUID(), time: (opts.now ?? new Date()).toISOString(), source: AUDIT_SOURCE, instance: AUDIT_INSTANCE, seq: nextSeq++, event };
}

const TARGETS = new WeakMap<PolicyState, AuditTarget>();
/** Where this policy sends events, with its key, or undefined (no policy, or no audit in it). */
function targetOf(policy: PolicyState): { target: AuditTarget; audit: AuditPolicy } | undefined {
  if (policy.state !== 'valid' || !policy.policy.audit) return undefined;
  const key = auditKeyOf(policy);
  if (key === undefined) return undefined;
  let target = TARGETS.get(policy);
  if (!target) {
    const audit = policy.policy.audit;
    target = auditTarget(audit.url, audit.host, key, { via: audit.via, ...(audit.pins ? { pins: audit.pins } : {}) });
    TARGETS.set(policy, target);
  }
  return { target, audit: policy.policy.audit };
}

/** Whether audit.required covers approvals (Sign Steps) or runs (Run Steps). */
export function auditRequires(policy: PolicyState, what: 'approvals' | 'runs'): boolean {
  const required = policy.state === 'valid' ? policy.policy.audit?.required : undefined;
  return required === 'all' || required === what;
}

/** The reason an action covered by audit.required did not happen (lower case: it follows "Sign Steps refused: "). */
export const auditNotAccepted = (what: 'approval' | 'run', host: string, via: 'receiver' | 'control' = 'receiver'): string =>
  via === 'control'
    ? `RPA Control at ${host} did not store the audit event of this ${what} within ${REQUIRED_WAIT_MS / 1000} seconds, and the instance policy requires it (audit.required), so ${what === 'approval' ? 'the approval was not stored' : 'the run did not start'}. Check that ${host} answers from this n8n process, that the key in audit.clientKeyFile is an audit key that is not revoked, and with control audit that its events are being delivered (RPA Control refuses more while too many of the key's events wait).`
    : `the audit receiver at ${host} did not accept the event of this ${what} within ${REQUIRED_WAIT_MS / 1000} seconds, and the instance policy requires it (audit.required), so ${what === 'approval' ? 'the approval was not stored' : 'the run did not start'}. Check that ${host} answers 2xx from this n8n process and checks X-RPA-Signature with the key in audit.hmacKeyFile.`;
/** The same, as a sentence of its own. */
export const auditNotAcceptedSentence = (what: 'approval' | 'run', host: string, via: 'receiver' | 'control' = 'receiver'): string => {
  const reason = auditNotAccepted(what, host, via);
  return `${reason[0].toUpperCase()}${reason.slice(1)}`;
};

/** What an emit says: whether the event was accepted (always true when the caller does not wait), and its id. */
export interface Emitted {
  /** False only when the caller waited and the receiver did not accept the event in time. */
  accepted: boolean;
  /** The event's id; undefined when no event was made (no audit in the policy). */
  id?: string;
  /** The receiver's host (or RPA Control's), for a message. */
  host?: string;
  /** The route the event went by, for a message. */
  via?: 'receiver' | 'control';
}

/**
 * What an event reads of the context it is sent from: an operation's (NodeContext) or the RPA Queue Trigger's. The
 * instance policy is read once per context object (policy-gate.ts executionPolicy).
 */
export type AuditContext = Pick<NodeContext, 'getNode' | 'getMode' | 'getExecutionId' | 'getWorkflow'>;

/** Where every event happened: the workflow, the execution, how it started, the node, and the policy. */
function where(ctx: AuditContext, policy: PolicyState): Record<string, unknown> {
  let workflowId: string | null = null;
  let mode: string | null = null;
  try {
    workflowId = ctx.getWorkflow?.().id ?? null;
  } catch {
    workflowId = null;
  }
  try {
    mode = String(ctx.getMode());
  } catch {
    mode = null;
  }
  return {
    workflowId, executionId: safe(() => ctx.getExecutionId()), mode, node: safe(() => ctx.getNode().name),
    policyHash: policy.state === 'valid' ? policy.hash : null,
  };
}
const safe = (read: () => unknown): string | null => {
  try {
    const v = read();
    return typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
};
/** The workflow as an actor: `workflow:<id>`. */
export const workflowActor = (ctx: AuditContext): string => `workflow:${safe(() => ctx.getWorkflow?.().id) ?? 'unknown'}`;

/**
 * Sends one event under this node run's instance policy. Without audit in the policy, nothing (accepted). With `wait`,
 * waits up to REQUIRED_WAIT_MS for the receiver to accept it; without, it only queues it. Never throws: auditing fails
 * an action only where the caller asked to wait and acts on `accepted`.
 */
export async function emitAudit(
  ctx: AuditContext, event: NodeAuditEvent, fields: Record<string, unknown>, opts: { wait?: boolean; secrets?: readonly (string | undefined | null)[] } = {},
): Promise<Emitted> {
  try {
    const policy = await executionPolicy(ctx);
    const found = targetOf(policy);
    if (!found) return { accepted: true };
    const body = auditEvent(event, { ...where(ctx, policy), ...fields }, opts.secrets ? { secrets: opts.secrets } : {});
    // A waited-for event is tried now, not after a backoff left by an earlier failure.
    const sent = directRoute().send(found.target, body, opts.wait ? { now: true } : {});
    const id = body.id as string;
    const to = { host: found.audit.host, via: found.audit.via };
    if (!opts.wait) return { accepted: true, id, ...to };
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), REQUIRED_WAIT_MS);
      timer.unref?.();
    });
    const accepted = await Promise.race([sent, late]);
    clearTimeout(timer);
    return { accepted, id, ...to };
  } catch {
    // A fault of this code: the event is lost, and the caller that waits refuses.
    return { accepted: !opts.wait };
  }
}

/** Whether this node run's policy requires accepted events for approvals or runs. */
export async function requiresAudit(ctx: NodeContext, what: 'approvals' | 'runs'): Promise<boolean> {
  try {
    return auditRequires(await executionPolicy(ctx), what);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Run Steps

/** What a run's start says. */
export interface RunStart {
  bot: AuditBot;
  surface: 'browser' | 'desktop';
  /** Values to mask in this run's events: the Site Login's, the secret variables', an HMAC key. */
  secrets: readonly (string | undefined | null)[];
  /** One Session for All Items: the session's random id, its number of items and this item's (1-based). No value of an item. */
  session?: RunSession;
}

/** The `session` field of a run's events under One Session for All Items. */
export interface RunSession { id: string; items: number; item: number }

/** Codes of a run that was refused rather than failed. */
const REFUSED_CODES = ['script_untrusted', 'policy_violation', 'locked_out', 'busy'];

/** One Run Steps item's events: bot.run start (before the engine is called) and end, or bot.refuse. */
export class RunTrail {
  private started?: RunStart & { id?: string };
  /** The start was not accepted under audit.required: the item is refused for it. */
  private auditRefused = false;
  /** The id of that start event, which the refusal is `about`. */
  private refusedByAudit?: string;

  constructor(private readonly ctx: NodeContext) {}

  /**
   * Sends bot.run start. Returns undefined when the run may start, or the sentence to refuse it with when audit.required
   * covers runs and the receiver did not accept the event in time.
   */
  async start(s: RunStart): Promise<string | undefined> {
    const wait = await requiresAudit(this.ctx, 'runs');
    const session = s.session ? { session: { id: s.session.id, items: s.session.items, item: s.session.item } } : {};
    const sent = await emitAudit(this.ctx, 'bot.run', { actor: workflowActor(this.ctx), phase: 'start', outcome: 'ok', surface: s.surface, bot: s.bot, ...session }, { wait, secrets: s.secrets });
    if (sent.accepted) {
      this.started = { ...s, ...(sent.id ? { id: sent.id } : {}) };
      return undefined;
    }
    this.auditRefused = true;
    this.refusedByAudit = sent.id;
    return auditNotAcceptedSentence('run', sent.host ?? 'the audit address', sent.via);
  }

  /**
   * Sends what became of the item: bot.run end after a start; bot.refuse for an item refused before it (an audit
   * refusal names the start event it is `about`); nothing for an instance policy refusal, which policy.refuse records
   * (auditPolicyRefusals).
   */
  async end(item: { ok: true; data?: INodeExecutionData } | { ok: false; item: INodeExecutionData }, name: string | null = null): Promise<void> {
    const actor = workflowActor(this.ctx);
    if (this.started) {
      const s = this.started;
      const facts = item.ok ? runFacts(item.data?.json) : runFacts(item.item.json.details as IDataObject | undefined);
      const code = item.ok ? null : codeOf(item.item);
      const outcome: 'ok' | 'refused' | 'failed' = item.ok ? 'ok' : code !== null && REFUSED_CODES.includes(code) ? 'refused' : 'failed';
      // Under audit.required runs the end is waited for too, so a process that stops at once loses it less often; the
      // run has happened, so it is never failed for it.
      const wait = await requiresAudit(this.ctx, 'runs');
      const session = s.session ? { session: { id: s.session.id, items: s.session.items, item: s.session.item } } : {};
      await emitAudit(this.ctx, 'bot.run', { actor, phase: 'end', outcome, ...(code !== null ? { code } : {}), surface: s.surface, bot: s.bot, ...session, ...facts }, { wait, secrets: s.secrets });
      return;
    }
    if (item.ok || isPolicyRefusal(item.item.json.message)) return;
    const details = (item.item.json.details ?? {}) as IDataObject;
    await emitAudit(this.ctx, 'bot.refuse', {
      actor, outcome: 'refused', code: this.auditRefused ? 'audit_not_accepted' : codeOf(item.item) ?? 'config_error',
      ...(this.refusedByAudit ? { about: this.refusedByAudit } : {}),
      bot: { name: typeof details.name === 'string' ? details.name : name, version: typeof details.version === 'number' ? details.version : null },
    });
  }
}

/** What a run's item says about it, besides its outcome: whether a write left, its duration, the machine and channel through RPA Control, the failure evidence it carries. */
function runFacts(json: IDataObject | undefined): Record<string, unknown> {
  if (!json) return {};
  const out: Record<string, unknown> = {};
  if (typeof json.submitted === 'boolean') out.submitted = json.submitted;
  if (typeof json.durationMs === 'number') out.durationMs = json.durationMs;
  for (const k of ['machine', 'channel', 'controlError'] as const) if (typeof json[k] === 'string') out[k] = json[k];
  // That a failed desktop item carries failure evidence, never the evidence itself.
  if (json.evidence === 'picture' || json.evidence === 'text') out.evidence = json.evidence;
  return out;
}

/** An error item's code: its details.code, else `config_error` for a configuration error. */
function codeOf(item: INodeExecutionData): string | null {
  const details = item.json.details as IDataObject | undefined;
  if (typeof details?.code === 'string' && details.code) return details.code;
  return details?.configError === true ? 'config_error' : null;
}

/**
 * The fingerprint of the key whose key-pair approval verifies these steps, checked as the run will check it (the
 * engine's verifySignedSteps with the same keys, trusted set, Site Login and instance), or undefined: no key-pair
 * approval, or one that does not verify (the run then refuses it, and says why).
 */
export function verifiedKeyFingerprint(engine: Pick<Engine, 'isKeyPairSignature' | 'verifySignedSteps'>, raw: unknown, trust: TrustInput): string | undefined {
  const signature = trust.signature;
  if (!trust.verify || typeof signature !== 'string' || !engine.isKeyPairSignature(signature)) return undefined;
  try {
    const checked = engine.verifySignedSteps(raw, signature, {
      keys: trust.verify.keys, trusted: trust.verify.trusted, siteLogin: trust.expect?.siteLoginId ?? '', instance: trust.verify.instance, now: new Date(),
    });
    return checked.ok ? checked.fingerprint : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The quick operations

/** The browser service an item drives: the host (and port) of its address, or `local` for a browser inside n8n. */
function serviceOf(endpoint: BrowserEndpoint): string | null {
  if (endpoint.mode === 'local') return 'local';
  const origin = originOf(endpoint.wsUrl);
  return origin === null ? null : new URL(origin).host;
}

/**
 * operation.run for one item of a quick operation (Screenshot, Get Page, PDF, Extract, Fill Form, Download), after every
 * check of the item and before the browser is reached: the operation, the browser service's host and the page's
 * origin, never a value it types, a selector, the page's path or query, or the service's token. Returns undefined when
 * the item may start, or the sentence to refuse it with when audit.required covers runs and the receiver did not accept
 * the event in time; a second operation.run (outcome refused, code audit_not_accepted) is then `about` the first.
 */
export async function auditQuickStart(ctx: NodeContext, s: { operation: string; endpoint: BrowserEndpoint; url: string }): Promise<string | undefined> {
  const wait = await requiresAudit(ctx, 'runs');
  const facts = { actor: workflowActor(ctx), operation: s.operation, service: serviceOf(s.endpoint), site: originOf(s.url) };
  const secrets = [s.endpoint.token];
  const sent = await emitAudit(ctx, 'operation.run', { ...facts, outcome: 'ok' }, { wait, secrets });
  if (sent.accepted) return undefined;
  await emitAudit(ctx, 'operation.run', { ...facts, outcome: 'refused', code: 'audit_not_accepted', ...(sent.id ? { about: sent.id } : {}) }, { secrets });
  return auditNotAcceptedSentence('run', sent.host ?? 'the audit address', sent.via);
}

// ---------------------------------------------------------------------------------------------------------------------
// Instance policy refusals, in every operation

/** Whether an item's message is a refusal by the instance policy (InstancePolicyError, or policy_invalid). */
export function isPolicyRefusal(message: unknown): boolean {
  return typeof message === 'string' && (message.startsWith('instance policy: ') || message.startsWith(`${POLICY_INVALID}: `));
}
// `ai` only where the policy refuses a run that is all AI (a first run): "instance policy: ai is "off", ...".
const RULE = /\b(services\.browser|services\.control|services\.queue|desktop\.direct|signing\.trustedKeys|signing\.required|ai(?= is "))\b/;

/** The rule a refusal names: the first in its message, and services.queue for QUEUE_LIST_MISSING, which names services.control first. */
function ruleOf(message: string): string | undefined {
  if (message.endsWith(QUEUE_LIST_MISSING)) return 'services.queue';
  return RULE.exec(message)?.[1];
}

/** One policy.refuse for a refusal by the instance policy. */
async function policyRefused(ctx: AuditContext, operation: string, message: string, name: unknown): Promise<void> {
  const rule = ruleOf(message);
  await emitAudit(ctx, 'policy.refuse', {
    actor: workflowActor(ctx), outcome: 'refused', code: message.startsWith('instance policy: ') ? 'policy_violation' : POLICY_INVALID, operation,
    ...(rule ? { rule } : {}),
    ...(typeof name === 'string' ? { bot: { name } } : {}),
  });
}

/**
 * One policy.refuse for a refusal by the instance policy outside an operation's items: the RPA Queue Trigger refusing to
 * start, or to poll again, at an RPA Queue address the policy does not allow.
 */
export async function auditPolicyRefusal(ctx: AuditContext, operation: string, message: string): Promise<void> {
  if (isPolicyRefusal(message)) await policyRefused(ctx, operation, message, undefined);
}

/**
 * One policy.refuse for what the instance policy held back inside a run that went on: a desktop run's AI repair under
 * signing.required. The item itself keeps the run's own failure.
 */
export async function auditRepairHeldByPolicy(ctx: NodeContext, bot: { name: string | null; version: number | null }): Promise<void> {
  await emitAudit(ctx, 'policy.refuse', { actor: workflowActor(ctx), outcome: 'refused', code: 'policy_violation', operation: 'runSteps', rule: 'signing.required', bot });
}

/**
 * Runs an operation and sends policy.refuse for each of its items the instance policy refused: the error items (under
 * Continue On Fail) and the error that stops the execution (without it). The operation's result or error is unchanged.
 */
export async function auditPolicyRefusals(ctx: NodeContext, operation: string, run: () => Promise<INodeExecutionData[][]>): Promise<INodeExecutionData[][]> {
  // The operation's own error (a NodeOperationError) goes on unchanged once its event is sent.
  const out = await run().catch(async (error: unknown) => {
    const message = error instanceof Error ? error.message : undefined;
    if (isPolicyRefusal(message)) await policyRefused(ctx, operation, message as string, (error as { context?: IDataObject }).context?.name);
    return await Promise.reject(error as Error);
  });
  for (const items of out) {
    for (const item of items) {
      const json = item.json;
      if (typeof json.error === 'string' && isPolicyRefusal(json.message)) await policyRefused(ctx, operation, json.message as string, (json.details as IDataObject | undefined)?.name);
    }
  }
  return out;
}
