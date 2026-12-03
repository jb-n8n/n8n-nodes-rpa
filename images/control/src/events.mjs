// Audit events RPA Control records about what it does itself (an enrollment, an admin's action, a use of the admin
// key). Each is written to audit_outbox inside the caller's transaction, so an event exists exactly when the change it
// records was committed; delivering the outbox is a part of its own. The event's source is this service, its instance
// a random UUID per process start and its sequence number counts from 0 in that process (the outbox stores each
// source, instance and number once). An event never holds a secret or a secret's hash.
import { randomUUID } from 'node:crypto';

export const EVENT_SOURCE = 'rpa-control';
const instance = randomUUID();
let nextSeq = 0;

/**
 * Records one event: { v, id, time, source, event, ...fields }. `alert: true` in fields marks an event the operations
 * workflow alerts on.
 * @param {{ query: Function }} db a client inside the transaction that makes the change
 * @param {string} event the event's name, for example machine.enroll
 * @param {Record<string, unknown>} [fields]
 */
export async function recordEvent(db, event, fields = {}) {
  const seq = nextSeq++;
  const body = { v: 1, id: randomUUID(), time: new Date().toISOString(), source: EVENT_SOURCE, event, ...fields };
  await db.query('INSERT INTO audit_outbox (source, source_instance, source_seq, event) VALUES ($1, $2, $3, $4)', [EVENT_SOURCE, instance, seq, body]);
}
