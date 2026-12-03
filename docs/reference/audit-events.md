# RPA Control audit events

RPA Control records who ran which bot on which machine, and every change to machines, enrollment tokens, client keys
and the use of the admin key. Each record is an **audit event**, a JSON object. Events are kept in RPA Control's own
database (the audit outbox) and, when you configure an address, delivered to your SIEM over HTTPS as signed JSON lines.

This page is for the people who run the SIEM or answer an auditor: what each event means, its fields, how delivery
works and what it promises, and how to check that a delivery came from RPA Control. To set delivery up, see
[Audit delivery](../../images/control/README.md#audit-delivery) in the RPA Control README.

## Event format

Every event has these fields, then the fields of its kind ([Events](#events)):

| Field | Value |
|---|---|
| `v` | The format's version: `1`. |
| `id` | A random UUID, the event's own. A repeat delivery carries the same `id`: drop the second one. |
| `time` | When it happened, RFC 3339 in UTC with milliseconds, from RPA Control's clock. |
| `source` | `rpa-control`. |
| `instance` | A random UUID that RPA Control makes each time its process starts. |
| `seq` | The event's number within its `instance`: 0, 1, 2, … without a gap, in the order the changes were committed. |
| `event` | The kind, from the table below. |
| `actor` | Who did it: `admin-key`, `token:<token id>`, `client-key:<client key id>`, `machine:<machine id>`, `replica:<replica>` (an RPA Control replica: its host name and process instance), `user:<subject>` (a user of the console, by the `sub` claim of the identity provider), or `unknown` (a refused request). |

Names of machines, pools and client keys, ids, the run metadata a worker declares and network addresses are in events.
**No event holds a secret**: no enrollment token, client key, admin key, password, HMAC key, hash of one of them, or a
value a bot types or reads. As a second guard, every string RPA Control puts into an event is checked for the shape of
its own secrets (`rpa_et_…`, `rpa_ck_…`, `rpa_ak_…`, `rpa_cs_…`, `rpa_ch_…`), bearer values and URL passwords, and
those are written as `[redacted]`, also in a bot name a worker declared.

## Events

| Event | When | Fields of its kind |
|---|---|---|
| `bot.run` | A data channel opened (`phase: "start"`) and ended (`phase: "end"`): every desktop run through RPA Control has these two, whatever the n8n node is set to log. A resumable data channel has them for each connection: one pair when it opens and one more for each resume, marked `resumed`, with the same `channel`. | `phase`, `channel`, `machine`, `clientKey` (`id`, `name`, and `value`: the id of the key's value the worker authenticated with), `run`, `policyHash`, `address`; `resumed: true` on the pair of a resume; at the end also `endedBy` (`worker`, `machine` or `service`), `durationMs` and `runnerBusy` (only when the machine's runner was busy) |
| `machine.enroll` | A machine enrolled, also a repeat of the same enrollment and a move to a new key. An alert. | `token` (`id`, `pool`: the token whose use it spent), `outcome` (`new`, `repeat`, `new_key`, `released_name`), `machine`, `alert: true` |
| `machine.approve` | An admin approved a pending machine. | `from` (the status before), `machine` |
| `machine.release` | An admin released a machine: its name can enroll again. | `from`, `machine` |
| `machine.revoke` | An admin revoked a machine: it and its key are refused from then on. | `from`, `machine` |
| `machine.connect` | A machine connected and proved who it is (its machine leg was welcomed). | `machine` |
| `machine.disconnect` | That connection ended. | `machine`, `reason` (`closed`, `machine_revoked`, `machine_released`) |
| `machine.duplicate` | A second connection for a machine that is connected and answering was refused: two computers hold the same machine key (a cloned disk). An alert. | `machine`, `alert: true` |
| `token.create` | An admin made an enrollment token. | `token` (`id`, `pool`, `uses`, `expiresAt`) |
| `token.revoke` | An admin ended an enrollment token. | `token` (`id`, `pool`) |
| `client-key.create` | An admin made a client key for n8n. | `clientKey` (`id`, `name`, `pools`, `queues`, `expiresAt`), `value` (`id`: its first value) |
| `client-key.rotate` | An admin made the second value of a client key: both values are accepted until one is revoked or expires. | `clientKey` (`id`, `name`), `value` (`id`, `expiresAt`: the new value), `oldValue` (`id`: the value it is to replace) |
| `client-key.revoke-value` | An admin ended one value of a client key: it is refused from then on, and the connections it opened were ended. The key goes on with its other value. | `clientKey` (`id`, `name`), `value` (`id`) |
| `client-key.revoke` | An admin revoked a client key, with all its values. | `clientKey` (`id`, `name`) |
| `control.failover` | An RPA Control replica took the lead: the replica that led gave the lease up (`reason: "released"`: a planned stop, or a replica's first start) or stopped renewing it for 10 s (`reason: "expired"`: it was lost, cut off, or lost the database and stopped leading; an alert, also when the same replica takes its lease back). Written in the transaction that takes the lease. | `reason`, `from` and `to` (each `epoch` and `holder`, the replica that held the lease, `null` when none did), and `alert: true` when expired |
| `key.use` | A request to the admin API with the admin key (`outcome: "ok"`), written before the request is carried out; or requests refused for want of a valid admin key (`outcome: "refused"`), counted and written as one event per minute. | ok: `key: "admin"`, `action` (such as `tokens.create`, `machines.revoke`, `audit.status`), `outcome`. refused: `key: "admin"`, `outcome`, `code: "unauthorized"`, `count`, `addresses` (at most 10; the callers', also of requests the other replica passed on), `firstAt`, `lastAt` |
| `console.sign-in` | A user signed in to the console with single sign-on and got a session. | `user` (`subject`, `name`, `role`), `address` |
| `console.sign-in-refused` | A sign-in to the console was refused. After the ID token was checked, so with a user's account behind it, one event each: `reason` `no_role` (the roles claim gives none of `admin`, `operator`, `viewer`) or `claim_overage` (the provider sent a reference instead of the claim: Entra ID past 200 groups). Every other refusal has no verified user behind it and is counted, written as one event per reason per minute: a sign-in this browser did not start (`no_sign_in`), one that came back after 10 minutes (`expired`) or with a state that does not match (`state_mismatch`), the provider refusing it (`idp_error`), a code or ID token that did not pass the checks (`token_invalid`), the provider out of reach (`idp_unreachable`), and an address answered 429 after 10 such refusals in a minute (`rate_limited`). | `reason`; one by one: `user` (`subject`, `name`) and `address`; counted: `count`, `addresses` (at most 10), `errors` (the OAuth or library error codes seen, at most 10, never a message or a token) where there were any, `firstAt`, `lastAt` |
| `console.sign-out` | A user signed out of the console: the session was deleted. | `user` (`subject`, `name`, `role`), `address` |
| `console.refused` | A console request of a signed-in user was refused: for the user's role (`reason: "role"`) or for a missing or wrong CSRF token, or a request from another site (`reason: "csrf"`). | `user` (`subject`, `name`, `role`), `reason`, `need` (the role the page needs), `method`, `path`, `address` |

`machine` is `{ id, name, pool }`, and in the admin events also `status`, the status after the change. `alert: true`
marks the events the RPA: Operations workflow alerts on. No console event holds the client secret, a code, a token or
a session cookie.

A change and its event are written in one database transaction: an event exists exactly when its change was made, and
a change that was refused or failed (a machine in the wrong state, an unknown id, an enrollment with a used-up token)
leaves no event. `bot.run`, `machine.connect`, `machine.disconnect`, `machine.duplicate`, the refused `key.use`,
`console.sign-in-refused` and `console.refused` record no change of the database and are written on their own, by the
replica that saw them (also the ends of the connections a replica closes when it stops leading). A data channel whose
start cannot be written is not
opened: the worker is refused with `internal_error`, so no run goes through RPA Control without its record.

**Run metadata is declared, not verified.** In `bot.run`, `run` holds what the n8n worker declared in `X-RPA-Run`
(`workflowId`, `executionId`, `mode`, and when given `bot`, `version`, `hash`, `keyFingerprint`; see
[the protocol](rpa-control-protocol.md)) and `policyHash` what it declared in `X-RPA-Policy-Hash`, as they were sent.
Fields RPA Control does not know are not kept. `clientKey` is the key the worker authenticated with, which RPA Control
checked: it, not the run metadata, says who ran the bot. While a key is rotated it has two values, and `clientKey.value`
says which one a run used (the ids `control key list` shows; never the value itself). `address` is the worker's network address as RPA Control
counts it (with `RPA_CONTROL_TRUSTED_PROXIES`, the one the proxy reports).

An example, the two records of one run:

```json
{"v":1,"id":"5b0f…","time":"2026-12-02T09:14:03.120Z","source":"rpa-control","instance":"0d9e…","seq":41,"event":"bot.run","actor":"client-key:7c1a…","phase":"start","channel":"9f2c…","machine":{"id":"e4b2…","name":"PC-01","pool":"finance"},"clientKey":{"id":"7c1a…","name":"n8n-prod","value":"3e5d…"},"run":{"workflowId":"Kd8fQ2xLm0aB7cZp","executionId":"4711","mode":"run","bot":"Invoice export","version":3,"hash":"c0ff…"},"policyHash":"b1d4…","address":"10.0.4.17"}
{"v":1,"id":"a8e3…","time":"2026-12-02T09:14:41.877Z","source":"rpa-control","instance":"0d9e…","seq":42,"event":"bot.run","actor":"client-key:7c1a…","phase":"end","endedBy":"worker","durationMs":38757,"channel":"9f2c…","machine":{"id":"e4b2…","name":"PC-01","pool":"finance"},"clientKey":{"id":"7c1a…","name":"n8n-prod","value":"3e5d…"},"run":{"workflowId":"Kd8fQ2xLm0aB7cZp","executionId":"4711","mode":"run","bot":"Invoice export","version":3,"hash":"c0ff…"},"policyHash":"b1d4…","address":"10.0.4.17"}
```

The order of the fields in a delivered line is not fixed: read them by name.

## Delivery

With `RPA_CONTROL_AUDIT_URL` (or `RPA_CONTROL_AUDIT_URL_FILE`) and `RPA_CONTROL_AUDIT_HMAC_KEY_FILE` set, RPA Control
sends the outbox to that address:

- **Request.** `POST` over HTTPS (TLS 1.2 or later; the certificate must chain to a public CA or to one in
  `RPA_CONTROL_AUDIT_CA_FILE`), `Content-Type: application/x-ndjson`, one event per line, each line ending with a line
  feed. At most 100 events and 1 MiB per request. `X-RPA-Signature: sha256=<hex>` signs the body
  ([Checking the signature](#checking-the-signature)); `Authorization` carries the value of
  `RPA_CONTROL_AUDIT_AUTHORIZATION_FILE` when it is set (for example `Splunk <token>` for a Splunk HTTP Event
  Collector, which then needs its raw endpoint). No redirect is followed.
- **Accepted** means any `2xx` answer within 30 s. The answer's body is not read.
- **Retries.** Anything else (another status, no answer, a TLS error) is a failed attempt. The same events are sent
  again after a wait that starts at 1 s and doubles with each failure up to 5 minutes (each wait is between half and all
  of that). The events behind them wait too, so the receiver gets each instance's events in the order of `seq`.
- **Too large (`413`).** A receiver that answers `413 Payload Too Large` gets the same events again at once, in a batch
  of half as many events and half the bytes, halved again on each `413` down to one event. The smaller size is kept
  until RPA Control restarts; it is not grown back. One event that is still refused alone is too large by itself: it is
  retried with the backoff above and given up after 7 days, its own days only, while the batch size comes back. The
  events behind it wait that long at most, then are delivered as usual.
- **Given up after 7 days.** When delivery has failed for 7 days in a row (no request accepted since), the events that
  waited all that time are marked abandoned. They stay in the outbox for good (the database refuses to delete an event
  that was not delivered), are counted in `rpa_control_audit_outbox_abandoned`, and RPA Control logs it. The events
  behind them are tried next, each with its own 7 days. A receiver that refuses one batch for good (a `4xx` other than
  `413` that does not go away) holds back the rest until then: fix the receiver within the 7 days.

**What is promised:**

- **At least once.** An event is sent until it is accepted or given up. A request the receiver accepted but whose
  answer was lost is sent again: drop repeats by `id` (or by `source`, `instance` and `seq`).
- **In order, without a gap, per instance.** Within one `instance` the receiver gets `seq` 0, 1, 2, … in order. A
  `seq` missing between two that arrived is an event that was abandoned (look it up in the outbox) or not yet
  delivered. Events of different instances (another replica, a restart) are in no order to each other; sort by `time`.
- **No silent loss.** An event is deleted only after it was delivered: `RPA_CONTROL_AUDIT_RETENTION_DAYS` (default 30)
  days after its delivery. An event that was never delivered, abandoned ones included, is never deleted.

**What the database guards, and what it does not.** A trigger on the outbox refuses, whoever asks: changing an event;
deleting one that was not delivered, or was abandoned; deleting a delivered one less than a day old (the least
`RPA_CONTROL_AUDIT_RETENTION_DAYS` allows); marking an event delivered or abandoned at any time but the moment of the
change, or a second time, or both; clearing either mark; and emptying the table with `TRUNCATE`. RPA Control runs with a
database role that cannot remove or turn off that trigger. This stops a mistake, or a compromised RPA Control process,
from quietly dropping events or backdating them away. It does not stop the database's owner role or a superuser, who
can remove the trigger, and a compromised process can still mark an event delivered that was not (the receiver then
has a gap in `seq`). **The SIEM's copy is the record of truth**, and a gap in `seq` is worth an alert.

**Without an address**, events are stored and nothing is delivered, given up or deleted: the outbox is then the
record, and it grows by about one kilobyte per event (two per run). Read it with SQL as the database's owner or
runtime role, for example `SELECT event FROM audit_outbox WHERE created_at > now() - interval '1 day' ORDER BY seq`.
Events stored before an address is set are delivered once it is, oldest first.

**Watching it.** `control audit` (in the image: `entrypoint.sh control audit`; from another computer:
`npx n8n-nodes-rpa control audit`) shows where events go (the address's host only), how many wait and since when, how
many were abandoned, and the last delivery and the last delivery error (a status such as `HTTP 503`, or a code such as
`ECONNREFUSED` or `ETIMEDOUT`; never the address, the answer or a key). The metrics on the admin listener:
`rpa_control_audit_outbox_pending` (the backlog), `rpa_control_audit_outbox_lag_seconds` (the age of the oldest
undelivered event), `rpa_control_audit_outbox_abandoned`, and per replica `rpa_control_audit_delivered_total` and
`rpa_control_audit_delivery_failures_total`. Alert when the lag passes an hour: the 7 days start with the first
failure.

With two replicas, the one that leads delivers, and a delivery in progress is cut off when it stops leading, before
the other can lead and deliver (see [Two replicas](../../images/control/README.md#two-replicas)). A takeover is the
event `control.failover`.

## Checking the signature

`X-RPA-Signature` is `sha256=` followed by the HMAC-SHA256 of the request body, keyed with the text of
`RPA_CONTROL_AUDIT_HMAC_KEY_FILE` (its UTF-8 bytes, without spaces or line feeds at either end), in lowercase hex. Compute it over the
body's bytes exactly as received, before parsing or changing them, and compare in constant time. Refuse a body whose
signature does not match.

In Node.js:

```js
const { createHmac, timingSafeEqual } = require('node:crypto');

function verify(key, body, header) {
  const expected = Buffer.from(`sha256=${createHmac('sha256', key).update(body).digest('hex')}`);
  const given = Buffer.from(String(header ?? ''));
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

In Python:

```python
import hashlib, hmac

def verify(key: bytes, body: bytes, header: str) -> bool:
    expected = "sha256=" + hmac.new(key, body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, header or "")
```

Make the key once, into a file only RPA Control and the receiver can read: `openssl rand -hex 32 > audit_hmac_key`.
