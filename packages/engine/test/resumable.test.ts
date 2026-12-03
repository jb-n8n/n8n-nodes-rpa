// The resumable data channel in the engine: every case in images/control/protocol/fixtures/resume gives what it says,
// as it does in the RPA Supervisor (C#, ResumableFramesTests), and the window delivers every frame exactly once over
// random drop points.
import { readdirSync, readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { CONTROL_ERRORS, CONTROL_LIMITS, CONTROL_SECRET_PREFIXES } from '../src/desktop/control-protocol.js';
import {
  channelSecretMatches, decodeResumableFrame, encodeResumableFrame, parseChannelOffer, RESUME_DATA_FLAGS, RESUME_ERRORS, RESUME_FEATURE,
  RESUME_FIELDS, RESUME_FRAME_BYTES, RESUME_FRAME_KINDS, RESUME_HEADERS, RESUME_LIMITS, RESUME_QUERY, RESUME_SECRET_KIND,
  ResumableChannelError, ResumableWindow, resumeFeaturesHeader, type ResumableFrame,
} from '../src/desktop/resumable.js';

const FIXTURES = new URL('../../../images/control/protocol/fixtures/resume/', import.meta.url);
type Case = Record<string, unknown> & { name: string; expect: unknown };
const read = (file: string) => JSON.parse(readFileSync(new URL(file, FIXTURES), 'utf8')) as { cases: Case[] } & Record<string, unknown>;
const k = read('constants.json');

function outcome(fn: () => unknown): unknown {
  try {
    return { value: fn() };
  } catch (e) {
    if (e instanceof ResumableChannelError) return { error: { code: e.code, field: e.field } };
    throw e;
  }
}

interface Pad { byte: string; count: number; text?: boolean }

/** A frame as the fixtures write it: the payload as text or hex, or by its size when the case pads it. */
function frameJson(f: ResumableFrame, padded: boolean): Record<string, unknown> {
  switch (f.kind) {
    case 'data': {
      const head = { kind: f.kind, seq: f.seq, ack: f.ack };
      if (padded) return typeof f.payload === 'string' ? { ...head, textBytes: Buffer.byteLength(f.payload) } : { ...head, binaryBytes: f.payload.length };
      return typeof f.payload === 'string' ? { ...head, text: f.payload } : { ...head, binary: Buffer.from(f.payload).toString('hex') };
    }
    // The secret is not enumerable on the frame; the fixtures name it as a field.
    case 'resume': return { kind: f.kind, lastReceived: f.lastReceived, secret: f.secret };
    default: return { ...f };
  }
}

/** A frame to encode from the fixtures' form. */
function frameOf(j: Record<string, unknown>, pad?: Pad): ResumableFrame {
  if (j.kind !== 'data') return j as unknown as ResumableFrame;
  let payload: string | Buffer;
  if (pad) payload = pad.text ? 'A'.repeat(pad.count) : Buffer.alloc(pad.count, Number.parseInt(pad.byte, 16));
  else if (Array.isArray(j.textUnits)) payload = String.fromCharCode(...(j.textUnits as number[]));
  else if (typeof j.text === 'string') payload = j.text;
  else payload = Buffer.from(j.binary as string, 'hex');
  return { kind: 'data', seq: j.seq as number, ack: j.ack as number, payload };
}

function bytesOf(c: Case): Buffer {
  const head = Buffer.from(c.hex as string, 'hex');
  const pad = c.pad as Pad | undefined;
  return pad ? Buffer.concat([head, Buffer.alloc(pad.count, Number.parseInt(pad.byte, 16))]) : head;
}

describe('the resumable channel constants', () => {
  it('are the ones resume/constants.json fixes', () => {
    expect(RESUME_FEATURE).toBe(k.feature);
    expect(RESUME_HEADERS).toEqual(k.headers);
    expect(RESUME_QUERY).toEqual(k.query);
    expect(RESUME_FIELDS).toEqual(k.fields);
    expect(RESUME_SECRET_KIND).toBe(k.secretKind);
    expect(RESUME_FRAME_KINDS).toEqual(k.frameKinds);
    expect(RESUME_FRAME_BYTES).toEqual(k.frameBytes);
    expect(RESUME_DATA_FLAGS).toEqual(k.dataFlags);
    expect(RESUME_LIMITS).toEqual(k.limits);
    expect(RESUME_ERRORS).toEqual(k.errors);
  });
  it('agree with rpa-control/1: the feature format, the largest data message, the secret kind, no code twice', () => {
    expect(RESUME_FEATURE).toMatch(/^[a-z0-9-]{1,32}$/);
    expect(RESUME_LIMITS.maxFrameBytes).toBe(CONTROL_LIMITS.maxDataMessageBytes);
    expect(Object.hasOwn(CONTROL_SECRET_PREFIXES, RESUME_SECRET_KIND)).toBe(true);
    expect(RESUME_FRAME_BYTES.resume).toBe(5 + CONTROL_SECRET_PREFIXES.channelSecret.length + 43);
    for (const code of Object.keys(RESUME_ERRORS)) expect(Object.hasOwn(CONTROL_ERRORS, code), code).toBe(false);
    const closes = Object.values(CONTROL_ERRORS).map((e) => e.close);
    for (const e of Object.values(RESUME_ERRORS)) if (e.close !== null) expect(closes).not.toContain(e.close);
  });
});

describe('resume fixtures', () => {
  const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.json') && f !== 'constants.json').sort();
  it('every fixture file has a runner', () => {
    expect(files).toEqual(['frames.json', 'offer.json', 'window.json']);
  });

  describe('frames.json', () => {
    for (const c of read('frames.json').cases) {
      it(c.name, () => {
        if (c.op === 'encode') {
          const got = outcome(() => encodeResumableFrame(frameOf(c.frame as Record<string, unknown>, c.pad as Pad | undefined)).toString('hex'));
          expect(got).toEqual(c.expect);
          return;
        }
        const got = outcome(() => frameJson(decodeResumableFrame(bytesOf(c)), c.pad !== undefined));
        expect(got).toEqual(c.expect);
        // A frame that reads also writes back to the same bytes.
        const value = (c.expect as { value?: Record<string, unknown> }).value;
        if (value && !c.pad) expect(encodeResumableFrame(frameOf(value)).toString('hex')).toBe(c.hex);
        if (value && c.pad) expect(encodeResumableFrame(decodeResumableFrame(bytesOf(c))).equals(bytesOf(c))).toBe(true);
      });
    }
  });

  describe('offer.json', () => {
    for (const c of read('offer.json').cases) {
      it(c.name, () => {
        const got = outcome(() => {
          const o = parseChannelOffer(c.message as Record<string, unknown>, { resume: c.resume as boolean });
          // The secret is not enumerable; the fixtures name it as a field.
          return o.channelSecret === undefined ? { ...o } : { ...o, channelSecret: o.channelSecret };
        });
        expect(got).toEqual(c.expect);
      });
    }
  });

  describe('window.json', () => {
    for (const c of read('window.json').cases) {
      it(c.name, () => {
        const w = new ResumableWindow({ cap: c.cap as number | undefined, secret: c.secret as string | undefined });
        (c.steps as Record<string, unknown>[]).forEach((step, i) => {
          expect(runStep(w, step), `step ${i} (${String(step.op)})`).toEqual(step.expect);
        });
      });
    }
  });
});

/** One step of a window case: its result, or { error: { code, field } }. */
function runStep(w: ResumableWindow, s: Record<string, unknown>): unknown {
  const n = (name: string) => s[name] as number;
  const r = outcome(() => {
    switch (s.op) {
      case 'send': return w.send(n('bytes'));
      case 'receive': return w.receive(n('seq'), n('ack'), n('bytes'));
      case 'ack': return w.ack(n('ack'));
      case 'ackDue': return w.ackDue();
      case 'takeAck': return w.takeAck();
      case 'drop': return w.drop();
      case 'reconnect': return w.reconnect();
      case 'resumed': return w.resumed(n('lastReceived'));
      case 'resume': return w.resume(n('lastReceived'), s.secret as string);
      case 'giveUp': return w.giveUp();
      case 'noresume': return w.peerGaveUp();
      case 'end': return w.end() ?? null;
      case 'state': return w.state();
      default: throw new Error(`unknown op ${String(s.op)}`);
    }
  }) as { value?: unknown; error?: unknown };
  return r.error ? r : r.value;
}

describe('the codec', () => {
  const S1 = 'rpa_ch_MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM';

  it('keeps the channel secret out of what a resume frame prints and serialises', () => {
    const f = decodeResumableFrame(encodeResumableFrame({ kind: 'resume', lastReceived: 4, secret: S1 }));
    expect(f.kind === 'resume' && f.secret).toBe(S1);
    expect(JSON.stringify(f)).not.toContain('rpa_ch_');
    expect(inspect(f)).not.toContain('rpa_ch_');
    expect(Object.keys(f)).toEqual(['kind', 'lastReceived']);
  });

  it('keeps the channel secret out of what an offer and a window print', () => {
    const o = parseChannelOffer({ channelFeatures: [RESUME_FEATURE], channelSecret: S1 });
    expect(o.channelSecret).toBe(S1);
    expect(JSON.stringify(o) + inspect(o)).not.toContain('rpa_ch_');
    const w = new ResumableWindow({ secret: S1 });
    expect(JSON.stringify(w.state()) + inspect(w)).not.toContain('rpa_ch_');
  });

  it('never names a value it was given in an error', () => {
    try {
      decodeResumableFrame(Buffer.concat([Buffer.from('0300000000', 'hex'), Buffer.from(`rpa_ck_${S1.slice(7)}`, 'latin1')]));
      expect.unreachable();
    } catch (e) {
      expect(String(e)).not.toContain('Mz');
    }
  });

  it('decodes a binary payload as a view of the message, without copying it', () => {
    const msg = encodeResumableFrame({ kind: 'data', seq: 1, ack: 0, payload: Buffer.from([1, 2, 3]) });
    const f = decodeResumableFrame(msg);
    expect(f.kind === 'data' && Buffer.isBuffer(f.payload) && f.payload.buffer).toBe(msg.buffer);
  });

  it('refuses to write what only an untyped caller can give (C# types cannot hold these)', () => {
    const code = (f: unknown) => outcome(() => encodeResumableFrame(f as ResumableFrame));
    expect(code({ kind: 'data', seq: 1.5, ack: 0, payload: '{}' })).toEqual({ error: { code: 'invalid_message', field: 'seq' } });
    expect(code({ kind: 'data', seq: 1, ack: 0, payload: 42 })).toEqual({ error: { code: 'invalid_message', field: 'payload' } });
    expect(code({ kind: 'later' })).toEqual({ error: { code: 'invalid_message', field: 'kind' } });
    expect(code(null)).toEqual({ error: { code: 'invalid_message', field: 'kind' } });
  });

  it('compares channel secrets in full', () => {
    expect(channelSecretMatches(S1, S1)).toBe(true);
    expect(channelSecretMatches(S1, `${S1.slice(0, -1)}N`)).toBe(false);
    expect(channelSecretMatches(S1, S1.slice(0, -1))).toBe(false);
    expect(channelSecretMatches(S1, `${S1}M`)).toBe(false);
  });

  it('builds the header by which a worker announces the resumable channel', () => {
    expect(resumeFeaturesHeader([RESUME_FEATURE])).toEqual({ 'X-RPA-Features': 'resumable-channel' });
    expect(resumeFeaturesHeader([RESUME_FEATURE, 'later-thing'])).toEqual({ 'X-RPA-Features': 'resumable-channel,later-thing' });
    expect(() => resumeFeaturesHeader(['Bad'])).toThrow(ResumableChannelError);
    expect(() => resumeFeaturesHeader(Array.from({ length: 33 }, (_, i) => `t${i}`))).toThrow(ResumableChannelError);
  });

  it('keeps a frame it was given for each seq, and returns it to replay', () => {
    const w = new ResumableWindow<string>();
    w.send(5, 'one');
    w.send(5, 'two');
    w.drop();
    w.reconnect();
    const { replay } = w.resumed(1);
    expect(replay.map((seq) => w.kept(seq))).toEqual(['two']);
    expect(w.kept(1)).toBeUndefined();
  });
});

// ---- property-style tests: two windows over a link that drops at random points

/** A small seeded generator (mulberry32), so a failing seed can be run again. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Wire =
  | { kind: 'data'; seq: number; ack: number; bytes: number; id: number }
  | { kind: 'ack'; ack: number }
  | { kind: 'resume'; lastReceived: number; secret: string }
  | { kind: 'resumed'; lastReceived: number }
  | { kind: 'noresume' };

interface Item { id: number; ack: number }

/**
 * The engine (E) and the machine (M) send messages to each other; frames travel in order and the link drops at random
 * points, losing whatever was in flight. Each side keeps what the other has not acknowledged and the engine resumes as
 * the document says. Returns what each side sent and received.
 */
function simulate(seed: number, opts: { cap: number; steps: number; maxBytes: number; dropRate: number }) {
  const S = 'rpa_ch_MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM';
  const rnd = random(seed);
  const E = new ResumableWindow<Item>({ cap: opts.cap });
  const M = new ResumableWindow<Item>({ cap: opts.cap, secret: S });
  const toM: Wire[] = [];
  const toE: Wire[] = [];
  const sent = { E: [] as number[], M: [] as number[] };
  const got = { E: [] as number[], M: [] as number[] };
  let linkUp = true;
  let nextId = 1;
  let drops = 0;
  let ended: string | undefined;
  let refused: string | undefined;

  const transmitting = (w: ResumableWindow<Item>) => linkUp && w.state().phase === 'open';
  const sendFrom = (w: ResumableWindow<Item>, out: Wire[], log: number[]) => {
    if (w.state().phase === 'ended') return;
    const id = nextId++;
    const bytes = 1 + Math.floor(rnd() * opts.maxBytes);
    const ack = w.state().lastReceived;
    const r = w.send(bytes, { id, ack });
    log.push(id);
    if (!transmitting(w)) return;
    if (r.noresume) out.push({ kind: 'noresume' });
    out.push({ kind: 'data', seq: r.seq, ack: r.ack, bytes, id });
  };
  const replay = (w: ResumableWindow<Item>, out: Wire[], seqs: number[]) => {
    for (const seq of seqs) {
      const item = w.kept(seq)!;
      // A replayed frame carries the ack it was written with: stale, and harmless.
      out.push({ kind: 'data', seq, ack: item.ack, bytes: 0, id: item.id });
    }
  };
  const deliver = (w: ResumableWindow<Item>, f: Wire, log: number[], self: 'E' | 'M', reply: Wire[]) => {
    switch (f.kind) {
      case 'data':
        if (w.receive(f.seq, f.ack, Math.max(1, f.bytes)) === 'deliver') log.push(f.id);
        break;
      case 'ack': w.ack(f.ack); break;
      case 'noresume': w.peerGaveUp(); break;
      case 'resumed': {
        expect(self).toBe('E');
        const r = w.resumed(f.lastReceived);
        replay(w, reply, r.replay);
        break;
      }
      case 'resume': {
        expect(self).toBe('M');
        try {
          const r = w.resume(f.lastReceived, f.secret);
          reply.push({ kind: 'resumed', lastReceived: r.lastReceived });
          replay(w, reply, r.replay);
        } catch (e) {
          if (!(e instanceof ResumableChannelError)) throw e;
          refused = e.code;
          ended = 'refused';
        }
        break;
      }
    }
  };
  const step = (allowDrop: boolean) => {
    const r = rnd();
    if (allowDrop && linkUp && r < opts.dropRate) {
      toM.length = 0;
      toE.length = 0;
      linkUp = false;
      drops++;
      // A machine that gave up resume lets the channel go at the drop; the engine's resume is then refused below.
      M.drop();
      if (!E.drop().resume) ended = 'engine gave up';
      return;
    }
    if (!linkUp) {
      if (r < 0.5) {
        linkUp = true;
        toM.push({ kind: 'resume', lastReceived: E.reconnect().lastReceived, secret: S });
      } else if (r < 0.7) sendFrom(E, toM, sent.E);
      else if (r < 0.9) sendFrom(M, toE, sent.M);
      return;
    }
    if (r < 0.2) sendFrom(E, toM, sent.E);
    else if (r < 0.4) sendFrom(M, toE, sent.M);
    else if (r < 0.65 && toM.length) deliver(M, toM.shift()!, got.M, 'M', toE);
    else if (r < 0.9 && toE.length) deliver(E, toE.shift()!, got.E, 'E', toM);
    else if (r < 0.95 && transmitting(E) && E.ackDue() !== 'none') toM.push({ kind: 'ack', ack: E.takeAck() });
    else if (transmitting(M) && M.ackDue() !== 'none') toE.push({ kind: 'ack', ack: M.takeAck() });
    if (opts.cap < Infinity && rnd() < 0.01 && transmitting(E) && E.state().resumable) {
      // The engine over its budget gives up resume.
      E.giveUp();
      toM.push({ kind: 'noresume' });
    }
  };

  for (let i = 0; i < opts.steps && !ended; i++) {
    step(true);
    // The engine read past its cap while disconnected: the channel ended there.
    if (!ended && E.state().phase === 'ended') ended = 'engine gave up';
    for (const w of [E, M]) expect(w.state().retainedBytes).toBeLessThanOrEqual(opts.cap);
    // At every point: what a side received is the start of what the other sent, each once and in order.
    expect(sent.E.slice(0, got.M.length)).toEqual(got.M);
    expect(sent.M.slice(0, got.E.length)).toEqual(got.E);
  }
  // No more drops: let everything arrive.
  for (let i = 0; i < 100_000 && !ended && (!linkUp || toM.length || toE.length || E.state().phase !== 'open'); i++) {
    if (!linkUp) {
      linkUp = true;
      toM.push({ kind: 'resume', lastReceived: E.reconnect().lastReceived, secret: S });
    } else if (toM.length) deliver(M, toM.shift()!, got.M, 'M', toE);
    else if (toE.length) deliver(E, toE.shift()!, got.E, 'E', toM);
  }
  return { sent, got, ended, refused, drops, E: E.state(), M: M.state() };
}

describe('the window over random drop points', () => {
  it('delivers every frame exactly once and in order when nothing gives up resume', () => {
    let drops = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = simulate(seed, { cap: Infinity, steps: 400, maxBytes: 1000, dropRate: 0.04 });
      expect(r.ended, `seed ${seed}`).toBeUndefined();
      expect(r.got.M, `seed ${seed}: the machine got every engine message once`).toEqual(r.sent.E);
      expect(r.got.E, `seed ${seed}: the engine got every machine message once`).toEqual(r.sent.M);
      drops += r.drops;
    }
    expect(drops).toBeGreaterThan(1000);
  });

  it('never delivers a frame twice or out of order when a side gives up resume, and ends instead of resuming', () => {
    const endings = new Set<string>();
    const refusals = new Set<string>();
    for (let seed = 1; seed <= 300; seed++) {
      const r = simulate(seed, { cap: 4000, steps: 400, maxBytes: 1500, dropRate: 0.04 });
      expect(r.sent.E.slice(0, r.got.M.length), `seed ${seed}`).toEqual(r.got.M);
      expect(r.sent.M.slice(0, r.got.E.length), `seed ${seed}`).toEqual(r.got.E);
      if (r.ended) endings.add(r.ended);
      else {
        expect(r.got.M, `seed ${seed}`).toEqual(r.sent.E);
        expect(r.got.E, `seed ${seed}`).toEqual(r.sent.M);
      }
      if (r.refused) refusals.add(r.refused);
    }
    expect([...endings].sort()).toEqual(['engine gave up', 'refused']);
    expect([...refusals]).toEqual(['resume_lost']);
  });
});
