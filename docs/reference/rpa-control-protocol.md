# RPA Control protocol (`rpa-control/1`)

RPA Control is the service that knows your Windows machines. Machines dial out to it, n8n workers ask it for a machine,
and it joins the two. This page describes what goes over the wire between the three, exactly enough that the three
implementations (RPA Control, the n8n node's engine, and the RPA Supervisor on each Windows machine) can be checked
against each other. You need it to debug a connection, write a test double, or review the security of the design. You
do not need it to install or use RPA Control.

```
 n8n worker ── worker leg: GET /v1/connect (WebSocket) ──▶ RPA Control ◀── machine leg: GET /v1/machine (WebSocket) ── machine
                                                              ▲
                                       data channel: GET /v1/data/<channel> (WebSocket, opened by the machine)
```

A run goes like this:

1. A machine keeps one connection open to RPA Control, the **machine leg**. It proves who it is by signing a random
   value the service sends, then reports a **heartbeat** every 20 seconds.
2. A worker opens the **worker leg** with its client key and names a machine or a pool.
3. RPA Control picks a free machine and sends it `open` with a new channel id. The machine opens a **data channel**
   for that id, signed again.
4. RPA Control answers the worker's upgrade with `101` and the machine's name, and from then on passes every message
   between the worker and the machine unchanged. Inside, the worker speaks the desktop runner's own JSON-RPC protocol
   1, exactly as it does when it reaches a runner directly.

Everything runs over TLS. There is no second layer of encryption inside the connection: RPA Control is trusted in the
way n8n is.

## Conventions

**Control messages** are JSON objects sent as WebSocket text messages, one object per message, with a `type` field.
The same rules apply to every JSON body in this protocol (enrollment, errors, run metadata):

- At most **1 MiB** (1,048,576 bytes of UTF-8) per message. Anything a peer sends before it has authenticated is held
  to the same limit.
- The text is a JSON object (not an array or a string), nested at most **32** levels deep (the object itself is level
  1), and every string in it, names included, is valid UTF-16 (no unpaired surrogate, escaped or not).
- **Fields this version does not know are ignored**, so a newer peer can add fields. A **type** this version does not
  know is ignored too (the parsers report it as `unknown_type`, and the receiver drops the message).
- An optional field is either absent or valid. `null` is never a valid value.
- If a field name appears twice, the last one counts.
- Values are checked in the order the tables below list them, and a refusal names the first field that is wrong. All
  three implementations refuse the same input with the same code and field.
- Strings are compared exactly, with case. Header names are compared without case.

**Formats** used throughout:

| Name | Format |
|---|---|
| machine id | 1 to 64 of `A-Z a-z 0-9 _ -`. Given by RPA Control at enrollment. |
| name (machine, pool) | 1 to 63 of `A-Z a-z 0-9 . _ -`, starting with a letter or digit. |
| nonce | 32 random bytes as 64 lowercase hex digits. |
| channel id | 16 random bytes as 32 lowercase hex digits. |
| hash, fingerprint | SHA-256 as 64 lowercase hex digits. |
| secret | A type prefix, then 32 random bytes in base64url without padding (43 characters). See [Secrets](#secrets). |
| signature | ECDSA P-256 signature as `r` and `s`, 32 bytes each (64 bytes, the form Windows CNG produces), in base64url without padding (86 characters). |
| public key | P-256 public key as SubjectPublicKeyInfo DER with an uncompressed point (91 bytes), in base64url without padding (122 characters). The point must be on the curve, with both coordinates below the field prime. |
| version | `major.minor.patch`, optionally `-` and a pre-release label of up to 40 of `0-9 A-Z a-z . -`, for example `0.3.0-beta.1`. |

Base64url is always the one canonical spelling: no padding, no `+` or `/`, and unused bits at the end are zero.

## Errors

A refusal over HTTP (before or instead of a WebSocket upgrade) has a JSON body:

```json
{ "error": "no_free_machine", "message": "No machine of pool \"finance\" was free within 300 s." }
```

`error` is a code (`a-z`, `0-9`, `_`, starting with a letter, at most 64 characters). A client keeps a code it does
not know as it is. `message` is plain language, at most 2,000 characters, and never contains a secret or a value the
caller sent. A WebSocket connection that RPA Control ends for a reason closes with a close code and the error code as
the close reason.

| Code | HTTP | Close | When |
|---|---|---|---|
| `invalid_message` | 400 | 4400 | A message, request or body does not follow this protocol. |
| `unknown_type` | | | A parser's result only: a message of a type this version does not know (ignored). |
| `too_large` | 413 | 1009 | Over a size limit. |
| `unauthorized` | 401 | 4401 | A missing or wrong client key, or a machine signature that does not verify. |
| `forbidden` | 403 | | The client key does not reach that machine or pool. An unknown machine or pool gets the same answer. |
| `policy_invalid` | 403 | | The service requires the instance policy hash and the worker sent none. |
| `token_invalid` | 403 | | Enrollment: the token is unknown, expired or used up (one answer for all three). |
| `proof_invalid` | 400 | | Enrollment: a proof does not verify. |
| `name_taken` | 409 | | Enrollment: the name belongs to another machine. |
| `no_free_machine` | 409 | | No machine was free within the wait the worker asked for. |
| `lock_lost` | 409 | | Work queues: the item's lock token is no longer valid. |
| `machine_revoked` | 410 | 4410 | The machine was revoked. A connector that gets this stops. |
| `machine_pending` | | 4403 | The machine waits for an admin to approve it. |
| `machine_released` | | 4404 | An admin released the machine's name; the machine must enroll again. |
| `auth_timeout` | | 4408 | The machine did not authenticate within 10 seconds. |
| `machine_duplicate` | | 4409 | Another connection with the same machine id is already open (for example a cloned disk). |
| `too_many_connections` | 429 | | 64 connections from one address have not authenticated yet. |
| `not_leader` | 503 | 1012 | This replica does not lead. Sent with `Retry-After: 1`. |
| `internal_error` | 500 | 1011 | Something failed inside RPA Control. |

## Secrets

Every secret RPA Control issues is a type prefix followed by 32 random bytes in base64url without padding, 50
characters in all:

| Secret | Prefix | Used as |
|---|---|---|
| Enrollment token | `rpa_et_` | `token` in `POST /v1/enroll` |
| Client key | `rpa_ck_` | `Authorization: Bearer` on the worker leg and the work queue API |
| Admin key (break-glass) | `rpa_ak_` | `Authorization: Bearer` on the admin listener |
| Console session | `rpa_cs_` | The console's session cookie value |
| Channel secret | `rpa_ch_` | Agreed between worker and machine to resume a channel (reserved) |

A secret of one type is never accepted in the place of another: a client key offered as an enrollment token is
refused as malformed and never looked up. The prefix also lets secret scanners recognise a leaked secret.

RPA Control stores only the SHA-256 of the whole secret (prefix included) as 64 lowercase hex digits, and compares
hashes in constant time. A secret is shown once, when it is made.

## Signatures

A machine holds an ECDSA P-256 key. On Windows it lives in the machine key store and cannot be exported. The machine
signs the UTF-8 bytes of a short text with ECDSA over SHA-256. The text is the protocol name, a purpose, and the
purpose's fields, one per line, joined by a single line feed (`\n`) with no line feed at the end. No field can contain
a line feed, so a text made for one purpose can never read as a text for another, and a signature made for one
connection, channel or service cannot be replayed elsewhere.

| Purpose | Text | Signed when |
|---|---|---|
| `machine` | `rpa-control/1` `machine` *machine id* *nonce* | Answering the challenge on the machine leg |
| `data` | `rpa-control/1` `data` *machine id* *channel id* *nonce* | Opening a data channel (the nonce of the `open` or `resume`) |
| `enroll` | `rpa-control/1` `enroll` *name* *public key* *token hash* | Enrolling: made with the new key |
| `enroll-current-key` | `rpa-control/1` `enroll-current-key` *name* *public key* *token hash* | Enrolling a new key for a name: made with the key the name has now |

For example, the text a machine signs on the machine leg is:

```
rpa-control/1
machine
0b7e3f52-6c1d-4f7a-9a43-2d8c51e0f6b1
aa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2
```

The *token hash* is the SHA-256 of the enrollment token as RPA Control stores it, so the service can check the proof
against the token row it found, and the proof is bound to that one token.

## Machine leg

`GET /v1/machine`, upgraded to a WebSocket. The machine sends no credential with the upgrade; it authenticates inside.

1. RPA Control sends `challenge`.
2. The machine answers `auth` within **10 seconds** (else the connection closes with `auth_timeout`).
3. RPA Control looks up the machine id and checks the signature against the machine's registered public key. If either
   fails, it closes with `unauthorized`. Only when the signature verifies does it look at the machine's status: a
   `pending` machine closes with `machine_pending`, a `revoked` one with `machine_revoked`, a `released` one with
   `machine_released`, and a machine id that already has an open connection with `machine_duplicate` (the first
   connection stays). So nobody without the machine's key learns anything about it.
4. RPA Control sends `welcome`. The machine sends a heartbeat at once, then every **20 seconds**, and also as soon as
   it becomes busy or free or opens or closes a channel. RPA Control offers a machine for runs only after its first
   heartbeat, and counts it offline when no heartbeat came for **60 seconds**.

Messages from RPA Control to the machine:

| `type` | Fields | Meaning |
|---|---|---|
| `challenge` | `protocol`: `"rpa-control/1"`; `nonce` | Sign this. |
| `welcome` | `machine` (machine id), `name`, `pool` | You are authenticated. |
| `open` | `channel` (channel id), `nonce` | Open a data channel for this id within 10 seconds, signing this nonce. |
| `resume` | `channel`, `nonce` | Reopen the data channel of a run that lost its connection (resuming is described in a later revision). |
| `revoked` | none | The machine was revoked; the connection closes with `machine_revoked`. |

Messages from the machine to RPA Control:

| `type` | Fields | Meaning |
|---|---|---|
| `auth` | `machine` (machine id), `signature` (purpose `machine`) | The answer to the challenge. |
| `heartbeat` | `version`, `protocol`, `mode`, `session`, `busy`, `channel` (optional), `policyHash` | The machine's state. |

Heartbeat fields:

| Field | Value |
|---|---|
| `version` | The RPA Supervisor's version. |
| `protocol` | `"rpa-control/1"` |
| `mode` | How the bot user signs in: `unattended` (the supervisor signs the user in for each run), `autoSignIn` (Windows signs the user in at start), or `signedIn` (someone signs the user in). |
| `session` | The bot user's Windows session: `active`, `disconnected`, `signedOut` (none), or `other`. |
| `busy` | `true` while the runner holds a run. |
| `channel` | The data channel the machine holds, if any. |
| `policyHash` | SHA-256 of the machine's local runner policy file, so a change of the machine's policy is visible. |

Example:

```json
{"type":"heartbeat","version":"0.3.0","protocol":"rpa-control/1","mode":"unattended","session":"active","busy":true,"channel":"8ab10da91324e43d5eb22c2e78e3b918","policyHash":"57ccec5e5c18d08dc1f94b16a500d29307748a022709cf0291bc368b5f01178b"}
```

## Data channel

`GET /v1/data/<channel id>`, upgraded to a WebSocket, opened by the machine after an `open` (or `resume`) with:

```
Authorization: RPA-Signature <machine id> <signature>
```

The signature has purpose `data` over the machine id, the channel id and the nonce of that `open`. RPA Control accepts
it once, within 10 seconds of the `open`, from the machine it sent the `open` to; anything else gets `401`. The path
is exactly `/v1/data/` and the channel id, with nothing after it.

On the channel, RPA Control passes every message between the worker and the machine unchanged, text or binary, each
up to **72 MiB** (the size the engine accepts for one runner answer: a 50 MiB file in base64, plus room). It streams
them with backpressure and never holds a whole message in memory. A channel serves one run; when either side closes it,
the other side is closed too.

## Worker leg

`GET /v1/connect?<query>`, upgraded to a WebSocket.

**Query.** Exactly one of `machine=<name>`, `pool=<name>` or `resume=<channel id>` (reserved for resuming a channel),
and optionally `waitMs=<0 to 3600000>` (default 300000; a whole number without leading zeros). Values are sent as they
are: none of them contains a character that would need percent-encoding, and RPA Control does not decode them. A
parameter this version does not know is ignored; a known one given twice is refused.

**Headers.**

| Header | Value |
|---|---|
| `Authorization` | `Bearer rpa_ck_…`: the client key, exactly one space after `Bearer`. Checked first; anything wrong is `unauthorized`. |
| `X-RPA-Policy-Hash` | Optional: SHA-256 of the instance policy the worker read. With `RPA_CONTROL_REQUIRE_POLICY=1` a request without it is refused with `policy_invalid`. |
| `X-RPA-Run` | The run metadata: a JSON object, UTF-8, in base64url without padding, at most 4,096 characters. |

The run metadata is what RPA Control writes into the audit record of every channel, whatever the node's own settings:

| Field | Value |
|---|---|
| `workflowId` | The n8n workflow id (1 to 64 of `A-Z a-z 0-9 _ -`). |
| `executionId` | The n8n execution id (same format). |
| `mode` | `run`, `repair` (AI repair exploring), `proof` (a repair's proof run), `import` (a replay before approval) or `try` (a coding agent's try). |
| `bot` | Optional: the step set's name, 1 to 200 characters (UTF-16 code units), no control characters. |
| `version` | Optional: the step set's version, a whole number from 1 to 2,147,483,647. |
| `hash` | The step document's hash. |
| `keyFingerprint` | Optional: SHA-256 of the public key that signed the steps. A fingerprint, not a key id, because a key id is a label anyone can type. |

**Answer.** When RPA Control has a machine and the machine has opened the data channel, it answers `101 Switching
Protocols` with:

| Header | Value |
|---|---|
| `X-RPA-Machine` | The machine's name. |
| `X-RPA-Channel` | The channel id. |

**Choosing a machine.** For a pool, RPA Control keeps the waiting workers in order (first come, first served) and
picks an online machine whose heartbeat says it is not busy and that holds no channel; offline and pending machines
are skipped. If the runner refuses `run.begin` as busy anyway, the run tries the next machine. When no machine is free
within `waitMs`, the answer is `409` `no_free_machine`. A revoked machine asked for by name gets `410`
`machine_revoked`. A key gets `403` `forbidden` for a machine or pool outside its scope, and for one that does not
exist.

While it waits, RPA Control holds the upgrade request open without sending anything. A load balancer or proxy in
front of RPA Control must allow an idle request for at least the longest wait the workflows use (up to an hour).

## Enrollment

`POST /v1/enroll`, a JSON body:

| Field | Value |
|---|---|
| `token` | The enrollment token (`rpa_et_…`). |
| `name` | The machine's name. |
| `publicKey` | The machine's new public key. |
| `proof` | Signature with purpose `enroll`, made with the new key. |
| `currentKeyProof` | Optional: signature with purpose `enroll-current-key`, made with the key the name is enrolled with now, to move an enrolled name to a new key. |

In one transaction RPA Control checks the token's hash, expiry and remaining uses, uses one, and adds the machine.
A name that is already enrolled is refused with `name_taken` unless the request carries the name's current key (the
same `publicKey`, or a `currentKeyProof`), or an admin released the name and the token is for the same pool. The
answer is `200`:

| Field | Value |
|---|---|
| `machine` | The machine id. The machine keeps it with its connection settings. |
| `name` | The machine's name. |
| `pool` | The pool, which comes from the token. |
| `status` | `active`, or `pending` when an admin must approve new machines. |

## Work queues

**Claiming items.** `POST /v1/queues/<queue>/next` with `Authorization: Bearer rpa_ck_…` and a JSON body:

| Field | Value |
|---|---|
| `max` | How many items to claim at most, 1 to 50. |
| `waitMs` | How long to wait for an item, 0 to 25,000. |
| `lockSeconds` | How long each claimed item stays locked, 30 to 3,600. |
| `watcher` | A stable id of the claimer, for example the workflow id and the trigger node's id. |
| `limit` | "Items at Once": how many items this client key and `watcher` may have in progress together, 1 to 100. |
| `peek` | Optional: `true` returns items without claiming them (a manual test in the editor). |

RPA Control answers at once when items are ready; otherwise it holds the request for up to `waitMs` and then answers
`200 {"items": []}`. It counts the items of this client key and `watcher` that are `in_progress` and hands out at most
`limit` minus that count, so the caller keeps no count of its own. This is plain HTTP long polling: there is no queue
WebSocket.

Each claimed item has `id`, `payload`, `attempt`, `lockToken`, `lockedUntil` and `deadline`. A peeked item has no
`lockToken`. A claimed item whose execution never started comes back when its lock runs out, as for any worker that
was lost. The workflow completes the item, fails it, defers it or extends its lock, each time with the lock token; a
stale lock token is refused with `lock_lost`.

An item's status is one of `new`, `deferred` (its "not before" time is still ahead; RPA Control makes it `new` when
it is due), `in_progress`, `done`, `failed`, `review` (it failed after a write may have gone out, so a person decides)
and `abandoned` (its deadline passed). A failed item has a `failureKind`: `business` (a business rule refused it) or
`system` (something broke).

Sizes: an item's `payload` and its `result` at most 262,144 bytes each as JSON text, its `error` text at most 8,192
characters. Larger is refused with `413` `too_large`. A queue's name never changes after it is made.

## Audit intake

`POST /v1/audit` (reserved; described with the audit delivery). A sender gives each event an `instance`, a random UUID
it makes once each time its process starts, and a `seq`, a counter from 0 within that instance. RPA Control takes the
event's source from the authenticated client key, never from the body, and stores each `(source, instance, seq)` once:
a repeat is acknowledged and not stored again. No number is a high-water mark across instances. One event is at most
65,536 bytes.

## Availability

RPA Control can run as two replicas, of which one leads. Both answer `GET /healthz`. The replica that does not lead
answers every other request (the machine leg, the worker leg, data channels, enrollment, the work queue API, the
admin API) with `503`, `Retry-After: 1` and the error `not_leader`. A replica that stops leading closes its
connections with close code `1012`. Clients wait at least the `Retry-After` time plus a random extra and try again,
which brings them to the leader.

## Limits

| Limit | Value |
|---|---|
| Time to authenticate on the machine leg, and to open a data channel after `open` | 10 s |
| Connections from one address that have not authenticated yet | 64 |
| Control message, and anything before authentication | 1 MiB |
| Message on a data channel | 72 MiB |
| Heartbeat interval | 20 s |
| Offline after no heartbeat for | 60 s |
| Wait for a free machine | 300 s by default, at most 3,600 s |
| `Retry-After` from the replica that does not lead | 1 s |
| `X-RPA-Run` | 4,096 characters |
| JSON nesting | 32 levels |
| Queue item payload, result / error text | 262,144 bytes each / 8,192 characters |
| Audit event | 65,536 bytes |

## Versions

The protocol's name, `rpa-control/1`, is in the machine leg's challenge and in every heartbeat. Within version 1,
peers may add fields and message types, which older peers ignore; anything that changes the meaning of an existing
field, path or signed text makes a new version.

## For implementers

The three implementations are `images/control/protocol/` (RPA Control, Node.js, no dependencies),
`packages/engine/src/desktop/control-protocol.ts` (the engine) and
`desktop/runner/src/Rpa.Supervisor.Core/Control/ControlMessages.cs` (the RPA Supervisor). The shared cases are in
`images/control/protocol/fixtures/`: every message kind has a file of cases, each with an input and either the value a
parser must return or the code and field it must refuse with; `constants.json` holds the names, limits and codes of
this page. The keys in `signatures.json` were made for the fixtures only. Each implementation runs every file:

```
node --test images/control/test/protocol.test.js
pnpm --filter n8n-rpa-engine exec vitest run test/control-protocol.test.ts
dotnet test desktop/runner/test/Rpa.Supervisor.Core.Tests
```

A change to the protocol changes this page, the fixtures and all three implementations together. For tests,
`images/control/protocol/fake-machine.mjs` is a machine with a software key and an in-process runner, and
`packages/engine/test/fake-control.ts` is an RPA Control that serves the worker leg in front of fake runners.
