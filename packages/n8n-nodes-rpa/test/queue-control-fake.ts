// A stand-in RPA Queue for the work queue tests: plain http on 127.0.0.1, one handler that answers each request (or
// drops its connection, or never answers), and a record of every request with its body as sent.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const newClientKey = () => `rpa_ck_${randomBytes(32).toString('base64url')}`;

export interface QueueSeen { method: string; path: string; authorization?: string; host?: string; text: string; body: unknown }
/** An answer; 'drop' closes the connection once the request is read (a lost answer); 'hang' never answers. */
export type QueueReply = { status: number; body: unknown; headers?: Record<string, string> } | 'drop' | 'hang';
export type QueueHandler = (req: QueueSeen, n: number) => QueueReply | undefined;

export interface FakeQueueControl {
  port: number;
  url: string;
  seen: QueueSeen[];
  /** How many requests left without an answer ('hang') were closed by the client. */
  readonly closedUnanswered: number;
  /** An RPA Queue credential for this address, its key bound to it. */
  credential: (key: string) => { url: string; clientKey: string };
  close: () => Promise<void>;
}

const readJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Starts the stand-in. A handler that returns undefined gives 404 not_found, as RPA Queue's listener does. */
export async function fakeQueueControl(handler: QueueHandler): Promise<FakeQueueControl> {
  const seen: QueueSeen[] = [];
  let closedUnanswered = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const s: QueueSeen = { method: req.method ?? '', path: req.url ?? '', authorization: req.headers.authorization, host: req.headers.host, text, body: readJson(text) };
      seen.push(s);
      const reply = handler(s, seen.length) ?? { status: 404, body: { error: 'not_found', message: 'There is nothing at this path on this listener.' } };
      if (reply === 'hang') return void res.on('close', () => closedUnanswered++);
      if (reply === 'drop') return void req.socket.destroy();
      const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers }).end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  return {
    port,
    url,
    seen,
    get closedUnanswered() {
      return closedUnanswered;
    },
    credential: (key: string) => ({ url, clientKey: `${key}@127.0.0.1:${port}` }),
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** RPA Queue's time format: RFC 3339 in UTC with milliseconds. */
export const at = (iso: string) => new Date(iso).toISOString();

/** A claimed item as a claim answer holds it, with its deferrals (RPA Queue always sends them). */
export const claimed = (id: string, over: Record<string, unknown> = {}) => ({
  id, reference: `INV-${id}`, payload: { invoice: `INV-${id}`, amount: 12.5 }, attempt: 1, deferrals: 0,
  lockToken: `tok_${id}`, lockedUntil: at('2026-12-03T10:15:00Z'), lockSeconds: 900, ...over,
});

/** A peeked item: no lock fields. */
export const peeked = (id: string) => ({ id, reference: `INV-${id}`, payload: { invoice: `INV-${id}` }, attempt: 1, deferrals: 0 });

export const ok = (body: unknown): QueueReply => ({ status: 200, body });
export const refusedWith = (status: number, error: string, message = 'RPA Queue text that the node must not show', headers?: Record<string, string>): QueueReply => ({
  status, body: { error, message }, ...(headers ? { headers } : {}),
});
