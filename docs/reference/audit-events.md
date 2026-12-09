# RPA Control audit events

RPA Control records who ran which bot on which machine, and every change to machines, enrollment tokens, client keys
and the use of the admin key. Each record is an **audit event**, a JSON object. Events are kept in RPA Control's own
database (the audit outbox) and, when you configure an address, delivered to your SIEM over HTTPS as signed JSON lines.

This page is for the people who run the SIEM or answer an auditor: what each event means, its fields, how delivery
works and what it promises, and how to check that a delivery came from RPA Control. To set delivery up: with compose,
[the install page](../install/rpa-control.md#11-afterwards) (one setting in `.env`); with the Helm chart,
[Audit delivery](../install/rpa-control-kubernetes.md#audit-delivery); on Amazon ECS,
[the module's audit inputs](../install/rpa-control-kubernetes.md#amazon-ecs). The settings themselves:
[Audit delivery](../../images/control/README.md#audit-delivery) in the RPA Control README.

The RPA node in n8n sends its own events in the same format, with the same signature, to the same kind of receiver:
approvals, rejections, re-signings, imports, runs, the quick operations and what the instance policy refused; so do the
`keys` commands for each key they make or change in the policy. It sends them straight to the receiver, or through RPA
Control, which stores them and delivers them with its own. See [Events of the RPA node](#events-of-the-rpa-node).
Both may share one receiver address and one key file: they sign alike and read the key the same way, and `source` tells
their events apart once the signature is checked. With two keys, give each its own address, since the receiver checks
the signature before it parses the body.

## Event format

Every event has these fields, then the fields of its kind ([Events](#events)):

| Field | Value |
|---|---|
| `v` | The format's version: `1`. |
| `id` | A random UUID, the event's own. A repeat delivery carries the same `id`: drop the second one. |
| `time` | When it happened, RFC 3339 in UTC with milliseconds, from RPA Control's clock. |
| `source` | `rpa-control` from RPA Control, `rpa-queue` from RPA Queue. Both images write the same events and the same fields; RPA Queue writes none of the machine side's. Each counts `seq` on its own, so drop repeats per `source`. |
| `instance` | A random UUID that RPA Control makes each time its process starts. |
| `seq` | The event's number within its `instance`: 0, 1, 2, … without a gap, in the order the changes were committed. |
| `event` | The kind, from the table below. |
| `actor` | Who did it: `admin-key`, `token:<token id>`, `client-key:<client key id>`, `machine:<machine id>`, `replica:<replica>` (an RPA Control replica: its host name and process instance), `user:<subject>` (a user of the console, by the `sub` claim of the identity provider), `container-command` (`entrypoint.sh queue-key`, run inside the RPA Queue container), or `unknown` (a refused request). |

Names of machines, pools, queues and client keys, ids, a work queue item's reference, the run metadata a worker declares
and network addresses are in events. No event holds a work queue item's payload, result or error text.
**No event holds a secret**: no enrollment token, client key, admin key, password, HMAC key, hash of one of them, or a
value a bot types or reads. As a second guard, every string RPA Control puts into an event is checked for the shape of
its own secrets (`rpa_et_…`, `rpa_ck_…`, `rpa_ak_…`, `rpa_cs_…`, `rpa_ch_…`, `rpa_mt_…`, `rpa_ht_…`), bearer values and URL passwords, and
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
| `client-key.create` | An admin made a client key for n8n, or `queue-key` made a key for work queues inside the RPA Queue container (actor `container-command`). | `clientKey` (`id`, `name`, `pools`, `queues`, `audit: true` for an audit key, `readOnly: true` for a read-only key, `expiresAt`), `value` (`id`: its first value); from `queue-key` also `queuesMade` (the queues it made; the others existed) |
| `client-key.rotate` | An admin made the second value of a client key: both values are accepted until one is revoked or expires. | `clientKey` (`id`, `name`), `value` (`id`, `expiresAt`: the new value's, which is the key's own unless the rotation gave one), `oldValue` (`id`: the value it is to replace) |
| `client-key.revoke-value` | An admin ended one value of a client key: it is refused from then on, and the connections it opened were ended. The key goes on with its other value. | `clientKey` (`id`, `name`), `value` (`id`) |
| `client-key.revoke` | An admin revoked a client key, with all its values. | `clientKey` (`id`, `name`) |
| `control.failover` | An RPA Control replica took the lead: the replica that led gave the lease up (`reason: "released"`: a planned stop, or a replica's first start) or stopped renewing it for 10 s (`reason: "expired"`: it was lost, cut off, or lost the database and stopped leading; an alert, also when the same replica takes its lease back). Written in the transaction that takes the lease. | `reason`, `from` and `to` (each `epoch` and `holder`, the replica that held the lease, `null` when none did), and `alert: true` when expired |
| `key.use` | A request to the admin API with the admin key (`outcome: "ok"`), written before the request is carried out; or requests refused for want of a valid admin key (`outcome: "refused"`), counted and written as one event per minute. | ok: `key: "admin"`, `fingerprint` (which line of the admin key file was used, see below), `action` (such as `tokens.create`, `machines.revoke`, `audit.status`), `outcome`. refused: `key: "admin"`, `outcome`, `code: "unauthorized"`, `count`, `addresses` (at most 10; the callers', also of requests the other replica passed on), `firstAt`, `lastAt` |
| `console.sign-in` | A user signed in to the console with single sign-on and got a session. | `user` (`subject`, `name`, `role`), `address` |
| `console.sign-in-refused` | A sign-in to the console was refused. After the ID token was checked, so with a user's account behind it, one event each: `reason` `no_role` (the roles claim gives none of `admin`, `operator`, `viewer`) or `claim_overage` (the provider sent a reference instead of the claim: Entra ID past 200 groups). Every other refusal has no verified user behind it and is counted, written as one event per reason per minute: a sign-in this browser did not start (`no_sign_in`), one that came back after 10 minutes (`expired`) or with a state that does not match (`state_mismatch`), the provider refusing it (`idp_error`), a code or ID token that did not pass the checks (`token_invalid`), the provider out of reach (`idp_unreachable`), and an address answered 429 after 10 such refusals in a minute, or after 30 sign-ins it started in a minute that did not end in a sign-in (`rate_limited`). | `reason`; one by one: `user` (`subject`, `name`) and `address`; counted: `count`, `addresses` (at most 10), `errors` (the OAuth or library error codes seen, at most 10, never a message or a token) where there were any, `firstAt`, `lastAt` |
| `console.sign-out` | A user signed out of the console: the session was deleted. | `user` (`subject`, `name`, `role`), `address` |
| `console.refused` | A console request of a signed-in user was refused: for the user's role (`reason: "role"`) or for a missing or wrong CSRF token, or a request from another site (`reason: "csrf"`). | `user` (`subject`, `name`, `role`), `reason`, `need` (the role the page needs), `method`, `path`, `address` |
| `console.sessions-end` | An admin ended every console session of a person on the console's Sessions page: they are signed out at their next request. | `user` (`subject`, `name`, `role`: the admin), `via: "console"`, `target` (`subject`, `name`: the person), `count` (the sessions ended), `address` |
| `queue.item.failed` | A claimer completed a work queue item as failed: a business failure, or a system failure with no attempt left. | `queue`, `item` (`id`, `reference` when it has one), `status: "failed"`, `failureKind` (`business` or `system`), `attempt` |
| `queue.item.review` | A work queue item went to `review`, where a person decides: a system failure after a write may have gone out (`reason: "submitted"`), a defer that found the item deferred as often as its claimer allows (`maxDeferrals`), so nothing ran on its last try (`reason: "deferred"`), or its lock ran out with no result (`reason: "lock_expired"`, written by the replica that leads). An alert. | `queue`, `item`, `status: "review"`, `attempt`, `reason`, `failureKind: "system"` for `submitted`, `deferrals` for `deferred`, `alert: true` |
| `queue.item.resolve` | A work queue item left `review`: an admin decided it with the admin key (`reason: "admin"`) or on the console's Queues page (`reason: "console"`, the actor the person, with `user` and `via: "console"`), or the claimer whose lock ran out completed it after all (`reason: "late_complete"`, the actor its client key). A late complete that is a system failure after a write keeps the item in `review` and adds no event. An admin's cancel of an item that waits is one too (`reason: "cancel"`, with the admin key, `from` `new` or `deferred`, `to: "failed"`): the item fails with the failure kind `cancelled` and is never handed out. | `queue`, `item`, `from` (`review`; `new` or `deferred` for a cancel), `to` (`new`, `done` or `failed`), `attempt`, `reason`; through the console also `user` (`subject`, `name`, `role`) and `via` |
| `queue.peek` | A client key read the ready items of a work queue without claiming them (a manual test in the editor), or read one item with its payload (`GET /v1/items/<id>?payload=true`, or by its reference with `payload=true`). A read of one item without its payload writes none. | `queue`, `items` (the ids it returned); `watcher` for a read of the ready items (a read of one item has none) |
| `queue.feeds.limit` | The limit on runs at once of what work queues feed in RPA Queue (the browser service or one Windows pool) was set or changed. Its first limit is set with the first queue that feeds it, in the same transaction: through the admin API (`control queue create`), the console's Queues page, or `entrypoint.sh queue-key` (actor `container-command`), just before that queue's `queue.create`. An admin changes it with the admin key (`control feeds set`) or on the console's Queues page. A second queue for the same thing, and setting the same limit again, write none. A lower limit stops no run in progress. | `feeds` (`browser` or `pool:<name>`), `to`, and `from` for a change (absent for the first limit); through the console also `user` (`subject`, `name`, `role`) and `via` |
| `queue.create` | A work queue was made in RPA Queue, in the same transaction: through the admin API (`control queue create`, actor `admin-key`), the console's Queues page (the actor the person, with `user` and `via: "console"`), or `entrypoint.sh queue-key` (actor `container-command`, one event for each queue it made, before the key's `client-key.create`). A request that made no queue (a name that is taken, a refusal) writes none. | `queue` (its name), `feeds` (`browser` or `pool:<name>`); through the console also `user` (`subject`, `name`, `role`) and `via` |

`machine.approve`, `machine.release`, `machine.revoke`, `token.create`, `token.revoke`, `client-key.create`,
`client-key.rotate`, `client-key.revoke-value` and `client-key.revoke` are the same event whether the change came through the admin API (or the `control` command line,
which calls it) or through the console: with the admin key, `actor` is `admin-key`; through the console, `actor` is
`user:<subject>` and the event also has `user` (`subject`, `name`, `role`) and `via: "console"`. A key made with
`entrypoint.sh queue-key` inside the RPA Queue container has `actor: "container-command"`, with no `user`, and
`queuesMade` ([`queue-key`](../../images/control/README.md#a-key-for-work-queues-without-the-admin-key-queue-key)). The
admin API's own `queue create` writes its `key.use`, then `queue.feeds.limit` when the queue is the first that feeds a
thing, and `queue.create`. RPA Control has no work queues and makes no key that reaches one: it refuses them (`409` `queues_off`) and
writes no `client-key.create` for them; with the admin key, the `key.use` of the refused request is written first, as for
every use of the key.

**Which admin key.** While the admin key is changed, its file holds two keys, one per line
([Changing the admin key](../../images/control/README.md#changing-the-admin-key)). `fingerprint` in `key.use` says
which one a request used: the first 16 hex characters of the SHA-256 of the key's own SHA-256 (both lowercase hex). It
is neither the key nor its hash, and it is the same on every replica. Compute it for each line of the file, and remove
the old line once no `key.use` names its fingerprint any more:

```sh
printf '%s' "$(printf '%s' "$(sed -n 1p admin-key)" | sha256sum | cut -c1-64)" | sha256sum | cut -c1-16
```

(`sed -n 2p` for the second line; on macOS, `shasum -a 256` in place of `sha256sum`.)

`machine` is `{ id, name, pool }`, and in the admin events and `machine.enroll` also `status`, the status after the change. `alert: true`
marks the events to alert on in your audit receiver; the RPA: Operations workflow does not read audit events
([Templates](templates.md#rpa-operations)). No console event holds the client secret, a code, a token or
a session cookie.

A change and its event are written in one database transaction: an event exists exactly when its change was made, and
a change that was refused or failed (a machine in the wrong state, an unknown id, an enrollment with a used-up token)
leaves no event. `bot.run`, `machine.connect`, `machine.disconnect`, `machine.duplicate`, `queue.peek`, the refused
`key.use`, `console.sign-in-refused` and `console.refused` record no change of the database and are written on their own, by the
replica that saw them (also the ends of the connections a replica closes when it stops leading). A data channel whose
start cannot be written is not
opened: the worker is refused with `internal_error`, so no run goes through RPA Control without its record. The others
(the end of `bot.run`, `machine.connect`, `machine.disconnect`, `machine.duplicate`, `queue.peek`, the refused
`key.use`, `console.sign-in-refused`, `console.refused`) wait in RPA Control's memory while the database does not take them, at
most 10,000 (past that the oldest are dropped), and are lost if RPA Control stops before the database is back; the
event of a change is never among them, since it is written with the change.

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
  Collector, which then needs its raw endpoint). With the chart it is `control.audit.authorizationSecret` (a Secret
  and key, mounted as that file); with the ECS module, `audit_authorization_secret_arn` (a Secrets Manager secret,
  written to that file in the task). No redirect is followed.
- **To an n8n webhook from inside the same cluster.** The address must be HTTPS, so it is n8n's public address, and the
  connection leaves the cluster and comes back through n8n's load balancer. The NetworkPolicy's `audit.to` must hold
  the load balancer's addresses (chart: `control.networkPolicy.audit.to`, `queue.networkPolicy.audit.to`). The
  browser's traffic to the internet leaves the cluster from the same outgoing (NAT) address, so a load balancer
  allow-list that admits that address also admits the pages the browser has open: authenticate the webhook and check
  the signature ([Checking the signature](#checking-the-signature)), or give RPA Control, RPA Queue and n8n an
  outgoing address the browser's pods do not share. An application load balancer's
  addresses can change over time: when deliveries start failing with a connection error, compare `audit.to` with the
  addresses again. The outbox keeps the events meanwhile, for 7 days.
- **Accepted** means any `2xx` answer, its body included, within 30 s. The body is read and dropped.
- **Lanes.** Events go out in one lane per source: RPA Control's own events, and the events each audit key posted
  ([Through RPA Control](#through-rpa-control)). Everything below about order, retries and the 7 days holds within a
  lane, so one sender's refused event can never hold back another sender's events or RPA Control's own. RPA Control's
  lane goes first in every round. When the receiver does not answer (no answer, a TLS error, `408`, `429` or a `5xx`),
  the round ends after the lane that tried, and the other lanes try in their turn.
- **Retries.** Anything else (another status, no answer, a TLS error) is a failed attempt. The same events are sent
  again after a wait that starts at 1 s and doubles with each failure up to 5 minutes (each wait is between half and all
  of that). The events of the same lane behind them wait too, so the receiver gets each instance's events in the order
  of `seq`.
- **Too large (`413`).** A receiver that answers `413 Payload Too Large` gets the same events again at once, in a batch
  of half as many events and half the bytes, halved again on each `413` down to one event. A size the receiver accepts
  is kept for that lane until the lane has nothing waiting or RPA Control restarts; it is not grown back step by step.
  One event that is still refused alone is too large by itself: the lane's batches go back to the size they had before
  the halving, and that event is retried with the backoff above and given up after 7 days, its own days only. The
  events behind it wait that long at most, then are delivered as usual.
- **Given up after 7 days.** When a lane's delivery has failed for 7 days in a row (no request of it accepted since),
  the events of that lane that waited all that time are marked abandoned (RPA Control looks for them once a minute).
  They stay in the outbox for good (the database refuses to delete an event that was not delivered), are counted in
  `rpa_control_audit_outbox_abandoned`, and RPA Control logs it. The events
  behind them are tried next, each with its own 7 days. A receiver that refuses one batch for good (a `4xx` other than
  `413` that does not go away) holds back the rest of its lane until then: fix the receiver within the 7 days.

**What is promised:**

- **At least once.** An event is sent until it is accepted or given up. A request the receiver accepted but whose
  answer was lost is sent again: drop repeats by `id` (or by `source`, `instance` and `seq`, with `clientKey.id` for an
  event that has one: every audit key's events have `source` `rpa-node`, and its `id`, `instance` and `seq` come from
  the sender, so one key's events must never be taken for another key's repeats).
- **In order per source, not across sources.** One sender's refused event cannot hold back another's, so the order
  holds within a source (and within an audit key's events), not between them; sort by `time` across them.
- **In order, without a gap, per instance.** Within one `instance` the receiver gets `seq` 0, 1, 2, … in order. A
  `seq` missing between two that arrived is an event that was abandoned (look it up in the outbox) or not yet
  delivered. Events of different instances (another replica, a restart) are in no order to each other; sort by `time`.
- **No silent loss.** An event is deleted only after it was delivered: `RPA_CONTROL_AUDIT_RETENTION_DAYS` (default 30)
  days after its delivery. An event that was never delivered, abandoned ones included, is never deleted.

**What the database guards, and what it does not.** A trigger on the outbox refuses, whoever asks: changing an event;
deleting one that was not delivered, or was abandoned; deleting a delivered one less than a day old (the least
`RPA_CONTROL_AUDIT_RETENTION_DAYS` allows); marking an event delivered or abandoned at any time but the moment of the
change, or a second time, or both; clearing either mark; and emptying the table with `TRUNCATE`. With the Helm chart and the
ECS module, RPA Control runs with a database role that cannot remove or turn off that trigger. So that role cannot
change an event, backdate a mark, or delete an event that is not marked delivered or is less than a day old. The
trigger does not check that an event marked delivered reached the receiver: that mark is the delivering code's word,
and the runtime role can set it on an event that has no mark, which is then deleted with the delivered events once
the retention allows. The receiver never gets such an event and sees a gap in `seq` within its `instance`. The compose
stack runs the migration and the service as one role, which owns the table: there the guard stops mistakes only. It
does not stop the database's owner role or a superuser, who can remove the trigger. The function's comment in the
database (`\df+ audit_outbox_guard`) says the same. **The SIEM's copy is the record of truth**: a receiver should
alert on a gap in `seq` within an `instance`.

**Without an address**, events are stored and nothing is delivered, given up or deleted: the outbox is then the
record, and it grows by about one kilobyte per event (two per run). Read it with SQL as the database's owner or
runtime role, for example `SELECT event FROM audit_outbox WHERE created_at > now() - interval '1 day' ORDER BY seq`.
Events stored before an address is set are delivered once it is, oldest first. Nothing waits for delivery meanwhile,
so `rpa_control_audit_outbox_pending` and `rpa_control_audit_outbox_lag_seconds` are `0`, and an alert on the lag
stays quiet. `control audit` still counts the stored events as its backlog.

**Watching it.** `control audit` (in the image: `entrypoint.sh control audit`; from another computer:
`npx n8n-nodes-rpa control audit`) shows where events go (the address's host only), how many wait and since when (not
counting the `key.use` of that request itself, so an idle system shows none), how many were abandoned, and the last delivery and the last delivery error (a status such as `HTTP 503`, or a code such as
`ECONNREFUSED` or `ETIMEDOUT`; never the address, the answer or a key). The metrics on the admin listener:
`rpa_control_audit_outbox_pending` (the events waiting for delivery), `rpa_control_audit_outbox_lag_seconds` (the age
of the oldest of them; both are `0` without an address), `rpa_control_audit_outbox_abandoned`, and per replica
`rpa_control_audit_delivered_total` and `rpa_control_audit_delivery_failures_total`. Each count is read through an
index that holds only the events it counts, so a scrape costs the same however many delivered events the outbox
keeps. [Monitoring](monitoring.md#rpacontrolauditlag) alerts when the lag passes an hour: the 7 days start with the
first failure.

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

## Events of the RPA node

The RPA node in n8n records what Sign Steps approved, rejected and re-signed, what Import Steps imported, every run of
Run Steps (browser and desktop steps), every item of the operations that drive a browser without steps (Screenshot,
Get Page, PDF, Extract, Fill Form, Download), and what the instance policy refused, in the format above, so one SIEM
rule set reads both sources. Each n8n process sends them by one of two routes, which the instance policy chooses:

- **Straight to the receiver** (`hmacKeyFile`): each n8n process posts to an HTTPS receiver, signed the same way as RPA
  Control's deliveries. An event the receiver does not take within 60 s is dropped (counted).
- **Through RPA Control** (`clientKeyFile`): each n8n process posts to RPA Control with an audit key. RPA Control stores
  the events in its database and delivers them with its own events, signed with its key, retried for 7 days. See
  [Through RPA Control](#through-rpa-control).

Pick the route through RPA Control when you run RPA Control and its audit delivery already: the receiver needs no
second key or address, the events wait out a receiver outage in RPA Control's database rather than in n8n's memory,
and the n8n processes need to reach RPA Control only, not the SIEM. Pick the direct route without RPA Control, or to
keep the node's events off RPA Control's database. On both routes an event waits in the memory of the n8n process
until it is taken (by the receiver, or by RPA Control), and events still waiting when that process stops are lost.

The settings are in the [instance policy](instance-policy.md#audit-events), which workflow editors cannot change: no
node parameter, credential or expression turns an event off, and neither do **Continue On Fail** or an error branch,
since the node sends the event before its output exists. To turn them on:

1. Make a key and give the same key to the receiver: `openssl rand -hex 32 > rpa-audit-key`. Mount the file
   read-only into every n8n process that runs workflows (the main instance, each worker and each webhook processor),
   readable by the user n8n runs as and not writable by it.
2. Add the `audit` key to the instance policy, with the receiver's address, the key file's path and, if you want it,
   what is required:
   `"audit": { "url": "https://siem.example.com/rpa", "hmacKeyFile": "/run/secrets/rpa-audit-key", "required": "approvals" }`.
3. Approve or run a bot, and check that the receiver got its events and that their `X-RPA-Signature` checks
   ([Checking the signature](#checking-the-signature)).

**Fields.** Every event has `v`, `id`, `time`, `event` as above, and:

| Field | Value |
|---|---|
| `source` | `rpa-node`. |
| `instance` | A random UUID that each n8n process makes when it starts. |
| `seq` | The event's number within its `instance`: 0, 1, 2, … in the order the events were made. A gap is an event that was dropped (see `dropped`). |
| `actor` | `approver:<address>` for an approval, a rejection or a re-signing that was recorded (the approver Sign Steps checked against its allowlist), otherwise `workflow:<workflow id>`. |
| `workflowId`, `executionId` | The n8n workflow and execution. |
| `mode` | How the execution started, as n8n names it: `webhook`, `trigger`, `manual` (a test run in the editor), and so on. |
| `node` | The name of the RPA node in the workflow. |
| `policyHash` | The [policy hash](instance-policy.md#the-policy-hash) the node ran under. |
| `outcome` | `ok`, `refused` or `failed`. |
| `code` | Why, when the outcome is not `ok`: a code of [the errors reference](errors.md), or `config_error` (a configuration error), `sign_refused` (Sign Steps refused the item), `audit_not_accepted` (see `required` below). |
| `bot` | `name`, and when known `version`, `hash` (the steps' hash) and `keyFingerprint` (the key pair that signed an approval, or whose approval a run verified). |
| `dropped` | Only on the first event sent after events were dropped: how many. |
| `clientKey` | Only through RPA Control: `id` and `name` of the audit key that posted the event. |

| Event | When | Fields of its kind |
|---|---|---|
| `bot.approve` | Sign Steps signed an approval (`outcome: "ok"`), or refused to sign (`refused`). | `bot`; on a refusal `code` |
| `bot.reject` | Sign Steps recorded a rejection (`ok`), or refused to (`refused`). | `bot`; on a refusal `code` |
| `bot.rebind` | Sign Steps re-signed for this n8n an approval made on another n8n instance with the same key pair, one per version (`ok`; the same page), or refused to (`refused`). No new decision: the version keeps its approver. | `bot` (`keyFingerprint`: the key that signed now), `resignedBy` (who confirmed), `approvedBy` (the approver it carries over), `rebound` (`fromInstance`, `toInstance`, `keyFingerprint` of the key that verified the source approval); on a refusal `code` |
| `bot.import` | Import Steps imported steps (`ok`), or could not (`failed`, or `refused` for a configuration error); one per input item. | `bot` (the name given to the import), `drafts` (step lists found), `forApproval` (items sent on for approval); `tryOnly: true` for the agent entry's Try Only |
| `bot.run` | Run Steps started a run (`phase: "start"`, just before the browser or the desktop runner is reached) and the run ended (`phase: "end"`). | `phase`, `surface` (`browser` or `desktop`), `bot`; at the end `outcome` (`refused` for `script_untrusted`, `policy_violation`, `locked_out` and `busy`), `code`, `submitted` (whether a write left), `durationMs`, through RPA Control `machine`, `channel` and, for a failed run, `controlError` (RPA Control's own code), and for a failed desktop run that returned [failure evidence](errors.md#failure-evidence-of-a-desktop-run) `evidence` (`picture` or `text`: which it returned, never the evidence itself); with One Session for All Items `session` on both phases |
| `bot.refuse` | Run Steps refused an item before its run started (a configuration error, or `audit_not_accepted`). | `bot`, `code`; `about` (the id of the start event that was not accepted) |
| `operation.run` | Screenshot, Get Page, PDF, Extract, Fill Form or Download started an item (`ok`, just before the browser is reached), or did not because its event was not accepted (`refused`, code `audit_not_accepted`). One per item; an item refused before it starts (a configuration error, an address the node does not open) has none. | `operation`, `service` (the browser service's host and port, or `local` for a browser inside n8n), `site` (the page's scheme and host: never its path, query, the values typed or the elements' names); on a refusal `code` and `about` |
| `policy.refuse` | The instance policy refused a credential, in any operation, refused a first run (empty steps, all AI) under `ai: "off"`, refused a Run Steps item or a Fill and Submit Form item under `signing.required`, held back a desktop run's AI repair under `signing.required` (the item keeps its own failure), or refused an RPA Queue Trigger's RPA Queue address when it starts or before a poll (`operation` `rpaQueueTrigger`). | `operation`, `code` (`policy_violation`), `rule` (such as `services.browser`, `signing.required`, or `ai`), `bot` when known |

An example, an approval and the run of the version it approved:

```json
{"workflowId":"Kd8fQ2xLm0aB7cZp","executionId":"4702","mode":"webhook","node":"Sign the steps","policyHash":"b1d4…","actor":"approver:lead@example.com","outcome":"ok","bot":{"name":"Invoice export","version":3,"hash":"c0ff…","keyFingerprint":"5e0b…"},"v":1,"id":"0c7d…","time":"2026-12-02T08:51:10.004Z","source":"rpa-node","instance":"77a1…","seq":12,"event":"bot.approve"}
{"workflowId":"Pq2rS4tUv6wX8yZa","executionId":"4711","mode":"trigger","node":"Run the bot","policyHash":"b1d4…","actor":"workflow:Pq2rS4tUv6wX8yZa","phase":"start","outcome":"ok","surface":"desktop","bot":{"name":"Invoice export","version":3,"hash":"c0ff…","keyFingerprint":"5e0b…"},"v":1,"id":"9a41…","time":"2026-12-02T09:14:02.871Z","source":"rpa-node","instance":"3f6e…","seq":40,"event":"bot.run"}
```

**One Session for All Items.** A Run Steps node with this option runs every input item in one desktop session
([One Session for All Items](../guides/desktop-bot.md#one-session-for-all-items)). Each item still has its own
`bot.run` start and end, or its `bot.refuse`. Every item's start is sent before the session connects, and the ends
after it, one for each item, so an item the session did not reach ends `failed` with code `not_started`. Both events
of an item carry `session`: `id` (a random UUID of the session, the same on every item of it), `items` (how many
items the session has) and `item` (this item's number, from 1). That is all it holds: no value of an item. Through RPA
Control the items also share `channel`, and RPA Control's own `bot.run` pair for that channel is one for the whole
session.

**No event holds a secret**: no credential value, key, password, token, run variable, step value or signature. Names
that a workflow editor writes (a bot's name, a node's name) are cut to 256 characters, and an address in them loses its
user name, password, query and fragment.

**`required`.** The action waits up to 5 s for the receiver to accept its event. If it does not, the action does not
happen: the item is refused with a message that names the receiver's host and what to check, and a second event
(outcome `refused`, code `audit_not_accepted`, `about` the first) tells the receiver so, in case the first arrives late.

| `required` | What waits for its event | When it is not accepted |
|---|---|---|
| `approvals` | Sign Steps: each approval, each rejection, and each re-signing (`bot.approve`, `bot.reject`, `bot.rebind`). | The decision or the new signature is not output, so no workflow stores it. |
| `runs` | Run Steps: the start of each run and its end (`bot.run`). Screenshot, Get Page, PDF, Extract, Fill Form and Download: the start of each item (`operation.run`). | The run or the item does not start. The end of a run is waited for but never fails it: the run has happened. |
| `all` | Both rows above. | As above. |

Without `required`, sending an event never fails or slows an action: an event that cannot be delivered is counted in
`dropped`. The `keys` commands never wait on `required` ([below](#events-of-the-key-commands)). Through RPA Control, read "RPA Control
stores" for "the receiver accepts" ([Through RPA Control](#through-rpa-control)).

**The receiver's certificate.** The node checks it as every HTTPS request of the n8n process is checked: it must chain
to a CA the process trusts and name the address's host. A receiver whose certificate comes from a private CA is trusted
through n8n's own `NODE_EXTRA_CA_CERTS` (the path of a PEM file with that CA, set on every n8n process before it
starts), which the process usually needs already for other internal services. There is no setting that skips the check.

**Delivery.** `POST` over HTTPS to the address (TLS 1.2 or later, the certificate checked as above),
`Content-Type: application/x-ndjson`, one event per line, at
most 100 events and 1 MiB per request, signed with `X-RPA-Signature` as above. No `Authorization` header is sent: the
signature is what proves the sender, so a SIEM that wants a token of its own needs a collector in front of it. Any
`2xx` answer within 5 s accepts the request; the answer's body is not read, and no redirect is followed. Anything else
is a failed attempt, tried again after 1 s, then 2, 4, 8 and 16 s, until 60 s after the event was made; then the event
is dropped. An event that `required` waits for is tried at once, not after that wait (with the events before it). A `413` answer halves the batch and sends it again at once. At most 1,000 events wait; past that the oldest
are dropped. An event larger than 64 KiB is dropped instead of sent. Every drop is counted, and the count rides on the
next event sent as `dropped`, so a gap in `seq` is explained.

**In memory only.** Events wait in the memory of the n8n process that made them: events still waiting when that process
stops (a restart, a worker scaled down) are lost, on either route, unless `required` covers that action, which then did
not happen without its event accepted.

**What sends no event.** Sign Steps' Check Only, List Machines and List Review Items, which only read; the work queue
operations, since the work queue events (`queue.*`, see [Events](#events)) come from the service that holds the queue
alone, RPA Queue; an n8n process
whose policy is not valid (it runs nothing) or that has no policy (put the same policy on every process: a process
without it carries no `policyHash` on its Run Steps items). Changes a workflow editor makes in n8n itself are not events of the RPA node: a
workflow, a credential (such as an RPA Browser that points at another service), or a row of the `playwright_steps` or
`playwright_runs` Data Table edited by hand (such as an older approved version set back to `active`). n8n keeps its own
history of workflows and executions. What such a change leads to is recorded: an edited row whose signature no longer
fits is refused when it runs, an older version that runs names its version and hash in `bot.run`, and every operation
names the browser service it drives.

### Through RPA Control

The instance policy's `audit` key names RPA Control's address and an audit key instead of a receiver and an HMAC key.
RPA Control then delivers the node's events to the receiver of its own audit delivery, as it delivers its own events.
RPA Queue takes the node's events the same way, with an audit key made on RPA Queue: in the steps below, read RPA
Queue for RPA Control. To turn it on:

1. Set up RPA Control's [audit delivery](../../images/control/README.md#audit-delivery), if it is not set up yet.
2. Make an audit key: `control key create --audit` (in the RPA Control image, or `npx n8n-nodes-rpa control key create
   --audit`), or tick **Audit key** on the console's Client keys page. It is shown once, as `rpa_ck_…@<host>`. An audit
   key posts audit events and nothing else: it reaches no pool or queue, and RPA Control refuses it on every other
   request (`403`); a key for pools or queues is refused on audit events.
3. Save it as it is in a file, mounted read-only into every n8n process that runs workflows, readable by the user n8n
   runs as and not writable by it.
4. Add the `audit` key to the instance policy, with RPA Control's address (the one the key ends with), the key file's
   path and, if you want it, what is required:
   `"audit": { "url": "https://rpa.example.com", "clientKeyFile": "/run/secrets/rpa-audit-key", "required": "runs" }`.
   With `services.control` or `services.queue` in the policy, the address must be one they list, and a certificate
   fingerprint listed there must be in the chain RPA Control shows.
5. Run a bot, and check with `control audit` that the backlog goes down, then that the receiver got the events.

**What RPA Control stores.** Each event as the node sent it, with `source` set to `rpa-node` (the key decides it,
never the event) and `clientKey` (the `id` and `name` of the audit key that posted it) added, and every string in it
checked for secrets and written as `[redacted]` as in RPA Control's own events (see above). RPA Control stores an
event's `instance` and `seq` once per audit key, so a request sent again after a lost answer stores nothing twice. It
answers `200` only after the events are in its database: from then on they are RPA Control's to deliver, as its own are,
and the rules of [Delivery](#delivery) hold for them: kept until delivered (abandoned, never deleted, after 7 days of
failed delivery), deleted the retention days after their delivery, and with no audit address set kept in the outbox
and not delivered.

**At most 100,000 waiting per key.** While 100,000 events of one audit key wait for delivery there (the receiver is
down, or no audit address is set), RPA Control refuses that key's next request with `429` and `Retry-After: 60`, and
stores nothing of it, so one key cannot fill the database. That is about a day of one event a second. The node keeps
the events in memory and tries again; once the receiver takes events again, RPA Control takes more. `control audit`
shows the backlog, with or without an address.

**How the node sends them.** The same requests as on the direct route (JSON lines, at most 100 events and 1 MiB, the
waits between attempts), to `https://<RPA Control>/v1/audit` with `Authorization: Bearer` and the audit key, and no
`X-RPA-Signature`. The key goes only to the address it ends with: a policy whose `url` is another address is not valid.
Through RPA Control an event is not dropped after 60 s: it waits until RPA Control takes it (a restart, a change of the
replica that leads, a `429`). A `503` is the replica that does not lead: the node asks again on a new connection
within a fraction of a second, and after a minute of nothing but `503` every 30 to 45 seconds until another answer
comes. A request RPA Control refuses as malformed or too large (`400`, `413`) is sent again in
halves, and an event it refuses on its own is dropped. At most 1,000 events wait, and every drop is counted in
`dropped`, as on the direct route.

**`required` through RPA Control.** The action waits up to 5 s for RPA Control to store its event, and does not happen
when it does not: RPA Control does not answer, the audit key is revoked, or too many of the key's events wait (`429`).
The message names RPA Control's address and what to check.

### Events of the key commands

`npx n8n-nodes-rpa keys` (see [Signing and approval](security.md#signing-and-approval)) runs on an operator's shell, not in n8n. Each
command that changes something sends one event, in the same format and by the same route as the node (to the receiver,
signed the same way, or through RPA Control with the audit key), as the `audit` key of the instance policy it is given
says: `--policy-file`, or `RPA_POLICY_FILE` as n8n has it. There is nothing
else to set. It sends the event after the change is made, waits up to 5 s for it, and prints one line: `Audited: …`
with the event's `id`, or `Not audited: …` with the reason, also with `--json` (`data.audit`). It never refuses or
undoes a change for its event, whatever `required` says: a revoked key must not wait on a receiver, and whoever runs
these commands can write the policy anyway.

| Event | When | Fields of its kind |
|---|---|---|
| `key.rotate` | `keys rotate` made a key pair. | `key` (`id`, `fingerprint`), `policyFile`, `policyHash` |
| `key.trust` | `keys trust` added a key to `signing.trustedKeys`. | `key` (`fingerprint`), `policyFile`, `policyHash` (the file as written), `previousPolicyHash`, `trustedKeys` (how many now) |
| `key.retire` | `keys retire` took a key out of `signing.trustedKeys`. | as `key.trust` |
| `key.revoke` | `keys revoke` took a key out of `signing.trustedKeys` at once. | as `key.trust` |

Every event has `v`, `id`, `time`, `event`, `outcome` (`ok`) and: `source` `rpa-cli`; `instance` a random UUID per
command run, with `seq` from 0; `actor` `operator:<user>@<computer>` as the operating system names them. No event
holds a private key, the audit key or the policy's content. A command that changes nothing (the key is listed already,
or not listed) sends nothing.

**When a change is not audited**, the line says why: no policy was given (`keys rotate` without `--policy-file` or
`RPA_POLICY_FILE`), the policy has no `audit` key, the key file in `audit.hmacKeyFile` cannot be read where the command
runs (run it where n8n's files are, such as inside the n8n container), or the receiver did not accept the event within
5 s. Record such a change in the audit trail by hand. `previousPolicyHash` and `policyHash` let the receiver tie the
policy hash in the node's events to the change that made it.
